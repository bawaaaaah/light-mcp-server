import { expect } from "chai";
import { chmodSync, statSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { modelKey } from "../../../src/plugins/light/venue/overrides.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import type { CommandContext, CommandError } from "../../../src/plugins/light/commands/registry.js";
import type { PhysicalMode, ResolvedPhysicalMode, UnconfirmedMode } from "../../../src/plugins/light/venue/physical-mode.js";

const patch = { id: "lamp", name: "Lamp", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 10 };
const operator: CommandContext = { origin: "ui", can: () => true };
const xml = readFileSync(new URL("../../fixtures/par-rgb.qxf", import.meta.url), "utf8");
const refused = (p: Promise<unknown>) => p.then(() => expect.fail("expected a refusal"), (err: CommandError) => err);

describe("physical mode observed by an operator", () => {
  let dataRoot: string;
  let defPath: string;
  let plugin: LightPlugin;
  const build = () => new LightPlugin({ eventBus: new EventBus(), dataRoot, midiNative: null, serial: null });
  const run = <T>(name: string, args: unknown = {}, ctx = operator) => plugin.commands.invoke(name, args, ctx) as Promise<T>;
  const status = async (id = patch.id) => (await run<{id: string; physicalMode: PhysicalMode}[]>("venue.fixture.list")).find(f => f.id === id)!.physicalMode;
  const resolvable = async (id?: string): Promise<ResolvedPhysicalMode> => {
    const result = await status(id);
    if (result.status === "unavailable") throw new Error("expected a resolved mode");
    return result;
  };
  const confirm = (signature: string, id = patch.id, ctx = operator) => run<{physicalMode: PhysicalMode}>("venue.fixture.mode.confirm", { id, signature }, ctx);
  const notes = async () => (await run<{info: {unconfirmedModes: UnconfirmedMode[]}}>("venue.patch.check")).info.unconfirmedModes;

  beforeEach(() => {
    dataRoot = mkdtempSync(path.join(os.tmpdir(), "light-physical-mode-"));
    const dir = path.join(dataRoot, "fixtures");
    mkdirSync(dir);
    defPath = path.join(dir, "fixture.qxf");
    writeFileSync(defPath, xml);
    plugin = build();
    // Existing venue files have no observation, including venues created before this feature.
    plugin.venue.fixtures.put(patch);
  });
  afterEach(() => rmSync(dataRoot, { recursive: true, force: true }));

  it("reports one actionable information note and records only an explicit matching observation", async () => {
    const viewed = await resolvable();
    expect(viewed).to.include({ status: "unconfirmed", manufacturer: "Test", model: patch.model, mode: patch.mode, channels: 3, nextFreeAddress: 13 });
    expect((await notes())[0]).to.include({ id: patch.id, signature: viewed.signature });
    const lint = await run<{ok: boolean; issues: {level: string; message: string}[]}>("show.lint");
    expect(lint.ok).to.equal(true);
    const note = (await notes())[0]!;
    expect(lint.issues.some(i => i.level === "info" && i.message === note.message)).to.equal(true);
    expect((await refused(confirm(viewed.signature, patch.id, { ...operator, can: () => false }))).code).to.equal("forbidden");
    expect((await refused(confirm(viewed.signature, patch.id, { ...operator, origin: "osc" }))).code).to.equal("forbidden");
    const frames = plugin.engine.frames;
    expect((await confirm(viewed.signature)).physicalMode).to.deep.equal({ ...viewed, status: "confirmed" });
    expect(await notes()).to.be.empty;
    expect(plugin.engine.frames).to.equal(frames);
    expect(plugin.engine.parked(1)).to.deep.equal({});
    plugin = build();
    expect((await status()).status).to.equal("confirmed");
  });

  it("refuses a stale disk patch and preserves opaque fields and the exact backup after reloading", async () => {
    const { signature } = await resolvable();
    const relative = "fixtures/" + patch.id + ".json";
    const file = path.join(plugin.venue.store.root, relative);
    const external = JSON.stringify({ ...patch, address: 44, future: { value: "exact" } }).replace('"exact"', "9007199254740993");
    writeFileSync(file, external);
    const history = plugin.venue.store.history(relative);
    expect((await refused(confirm(signature))).detail).to.deep.equal({ reason: "stale" });
    expect(readFileSync(file, "utf8")).to.equal(external);
    expect(plugin.venue.store.history(relative)).to.deep.equal(history);
    plugin = build();
    expect(await resolvable()).to.include({ signature, nextFreeAddress: 47 });
    await confirm(signature);
    const saved = readFileSync(file, "utf8");
    expect(saved).to.include("9007199254740993");
    expect(JSON.parse(saved)).to.include({ address: 44, physicalModeSignature: signature });
    const latest = plugin.venue.store.history(relative)[0]!;
    expect(plugin.venue.store.readHistoryBytes(latest.stamp, relative)?.toString()).to.equal(external);
    writeFileSync(file, external);
    // An idempotent request also detects that another editor removed the observation.
    expect((await refused(confirm(signature))).detail).to.deep.equal({ reason: "stale" });
  });

  it("checks the raw fixture bytes again after saving history", async () => {
    const { signature } = await resolvable();
    const relative = "fixtures/" + patch.id + ".json";
    const file = path.join(plugin.venue.store.root, relative);
    const store = plugin.venue.store;
    const history = store.history(relative);
    const backup = store.backup.bind(store);
    const external = JSON.stringify({ ...patch, noteFromAnotherEditor: true });
    store.backup = (...args) => {
      const result = backup(...args);
      writeFileSync(file, external);
      return result;
    };
    expect((await refused(confirm(signature))).detail).to.deep.equal({ reason: "stale" });
    expect(readFileSync(file, "utf8")).to.equal(external);
    expect(store.history(relative)).to.deep.equal(history);
    expect((await status()).status).to.equal("unconfirmed");
  });

  it("leaves a concurrent permission change in place and refuses a malformed disk patch", async function () {
    if (process.platform === "win32") this.skip();
    const { signature } = await resolvable();
    const relative = "fixtures/" + patch.id + ".json";
    const store = plugin.venue.store;
    const file = path.join(store.root, relative);
    const original = readFileSync(file);
    chmodSync(file, 0o640);
    const backup = store.backup.bind(store);
    store.backup = (...args) => {
      const stamp = backup(...args);
      chmodSync(file, 0o600);
      return stamp;
    };
    expect((await refused(confirm(signature))).detail).to.deep.equal({ reason: "stale" });
    expect(statSync(file).mode & 0o777).to.equal(0o600);
    expect(readFileSync(file)).to.deep.equal(original);
    expect(store.history(relative)).to.be.empty;
    writeFileSync(file, "{broken");
    expect((await refused(confirm(signature))).detail).to.deep.equal({ reason: "stale" });
    expect(readFileSync(file, "utf8")).to.equal("{broken");
  });

  it("keeps the last safe DMX byte in the guard when recording an observation", async () => {
    const maintenance = '<Channel Name="Red"><Group Byte="0">Maintenance</Group><Capability Min="0" Max="199">No function</Capability><Capability Min="200" Max="255">Reset</Capability></Channel>';
    writeFileSync(defPath, xml.replace('<Channel Name="Red" Preset="IntensityRed"/>', maintenance));
    plugin.venue.refreshDefinitions(true);
    const buffer = new Uint8Array(512);
    const slot = patch.address - 1;
    buffer[slot] = 77;
    plugin.runtime.guard([buffer]);
    buffer[slot] = 240;
    plugin.runtime.guard([buffer]);
    expect(buffer[slot]).to.equal(77);
    await confirm((await resolvable()).signature);
    buffer[slot] = 240;
    plugin.runtime.guard([buffer]);
    expect(buffer[slot]).to.equal(77);
  });

  it("preserves the observation across a move and fixture label change; a duplicate or ordinary put cannot create one", async () => {
    const { signature } = await resolvable();
    await confirm(signature);
    await run("venue.fixture.put", { fixture: { ...patch, name: "Renamed", address: 96 } });
    expect(await status()).to.include({ status: "confirmed", signature, nextFreeAddress: 99 });
    await run("venue.fixture.put", { fixture: { ...patch, id: "new", physicalModeSignature: signature } });
    const other = await resolvable("new");
    expect(other.status).to.equal("unconfirmed");
    await run("venue.fixture.put", { fixture: { ...patch, id: "new", physicalModeSignature: other.signature } });
    expect((await status("new")).status).to.equal("unconfirmed");
    expect((await refused(confirm(signature, "new"))).detail).to.deep.equal({ reason: "stale" });
  });

  it("preserves equivalent aliases and requires a new observation after changing modes and back", async () => {
    writeFileSync(defPath, xml.replace("</FixtureDefinition>", '<Mode Name="Alternate"><Channel Number="0">Red</Channel></Mode></FixtureDefinition>'));
    plugin.venue.refreshDefinitions(true);
    const { signature } = await resolvable();
    await confirm(signature, patch.id, { ...operator, origin: "cli" });
    const from = { manufacturer: "Legacy", model: "Par" };
    plugin.venue.aliases.put({ id: modelKey(from.manufacturer, from.model), from, to: { manufacturer: patch.manufacturer, model: patch.model }, modes: { Old: patch.mode } });
    await run("venue.fixture.put", { fixture: { ...patch, ...from, mode: "Old" } });
    expect(await status()).to.include({ status: "confirmed", signature, model: patch.model, mode: patch.mode });
    await run("venue.fixture.mode", { id: patch.id, mode: "Alternate" });
    expect(await status()).to.include({ status: "unconfirmed", mode: "Alternate" });
    await run("venue.fixture.mode", { id: patch.id, mode: patch.mode });
    expect(await status()).to.include({ status: "unconfirmed", signature });
    expect((await confirm(signature, patch.id, { ...operator, origin: "mcp" })).physicalMode.status).to.equal("confirmed");
    const another = { ...patch, model: "Other model" };
    writeFileSync(path.join(path.dirname(defPath), "other.qxf"), xml.replace("<Model>Par RGB", "<Model>Other model"));
    plugin.venue.refreshDefinitions(true);
    await run("venue.fixture.put", { fixture: another });
    expect(await status()).to.include({ status: "unconfirmed", model: another.model });
    await run("venue.fixture.put", { fixture: patch });
    expect((await status()).status).to.equal("unconfirmed");
  });

  it("previews patch edits accurately and retains the observation if a later put aborts the proposal", async () => {
    const { signature } = await resolvable();
    await confirm(signature);
    const same = await run<{changes: unknown[]}>("show.diff", { collection: "fixtures", object: patch });
    expect(same.changes).to.deep.equal([]);
    const change = (fixture: typeof patch) => ({ command: "venue.fixture.put", args: { fixture } });
    const plan = await run<{valid: boolean; id: string}>("show.propose", { changes: [
      change({ ...patch, mode: "Other" }), change({ ...patch, id: "bad", universe: 100 }),
    ] });
    expect(plan.valid).to.equal(true);
    expect((await refused(run("show.apply", { id: plan.id }))).code).to.equal("failed");
    expect(await status()).to.include({ status: "confirmed", signature, mode: patch.mode });
    expect(plugin.venue.fixtures.get("bad")).to.equal(undefined);
  });

  it("shares observations between shows on one venue and distinguishes a detached copy with the same fixture id", async () => {
    const observed = await resolvable();
    await confirm(observed.signature);
    const other = await run<{id: string}>("show.create", { name: "Other", venue: "current", open: true });
    expect(await status()).to.include({ status: "confirmed", signature: observed.signature });
    expect(await run("show.venue.detach", { show: other.id })).to.include({ detached: true });
    expect((await status()).status).to.equal("unconfirmed");
    expect((await refused(confirm(observed.signature))).detail).to.deep.equal({ reason: "stale" });
    await run("show.open", { id: "default" });
    expect((await status()).status).to.equal("confirmed");
  });

  it("compares the effective QXF and rejects an earlier signature even when the new layout has the same footprint", async () => {
    const { signature } = await resolvable();
    await confirm(signature);
    const reversed = xml.replace('Number="0">Red', 'Number="0">Blue').replace('Number="2">Blue', 'Number="2">Red');
    writeFileSync(defPath, reversed);
    plugin.venue.refreshDefinitions(true);
    expect(await status()).to.include({ status: "unconfirmed", channels: 3 });
    expect((await refused(confirm(signature))).detail).to.deep.equal({ reason: "stale" });
    const updated = await resolvable();
    await confirm(updated.signature);
    writeFileSync(defPath, reversed.replace("<Model>Par RGB", "<Model>Other"));
    plugin.venue.refreshDefinitions(true);
    expect(await status()).to.deep.equal({ status: "unavailable" });
    expect((await refused(confirm(updated.signature))).detail).to.deep.equal({ reason: "unavailable" });
  });

  it("reserves absent footprints, reports genuine gaps and omits absent and unresolved fixtures from the advisory", async () => {
    plugin.venue.fixtures.put({ ...patch, id: "away", address: 13 });
    plugin.venue.fixtures.put({ ...patch, id: "later", address: 17 });
    await run("venue.fixture.presence", { fixtures: ["away"], present: false });
    expect(await status()).to.include({ nextFreeAddress: 16 });
    expect((await notes()).map(n => n.id)).not.to.include("away");
    expect((await refused(confirm((await resolvable("away")).signature, "away"))).detail).to.deep.equal({ reason: "absent" });
    plugin.venue.fixtures.put({ ...patch, id: "unknown", model: "Missing", address: 15 });
    expect(await status()).to.include({ nextFreeAddress: null });
    expect((await notes()).map(n => n.id)).not.to.include("unknown");
    plugin.venue.fixtures.put({ ...patch, id: "edge", address: 510 });
    expect(await status("edge")).to.include({ nextFreeAddress: null });
  });
});
