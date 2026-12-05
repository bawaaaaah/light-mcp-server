import { expect } from "chai";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext, type CommandContext, type CommandError } from "../../../src/plugins/light/commands/registry.js";
import type { AuditionPreview } from "../../../src/plugins/light/commands/library-edit-audition.js";
import type { QxfEditSource } from "../../../src/plugins/light/commands/library-edit-commands.js";
import { modelKey } from "../../../src/plugins/light/venue/overrides.js";
import { PatchedFixtureSchema } from "../../../src/plugins/light/venue/venue.js";
import type { QxfDraft } from "../../../src/plugins/light/venue/qxf-draft.js";

const xml = `<FixtureDefinition><Manufacturer>Fixture Maker</Manufacturer><Model>Wheel</Model><Type>Other</Type>
  <Channel Name="Dimmer" Preset="IntensityMasterDimmer"/>
  <Channel Name="Wheel"><Group>Gobo</Group>
    <Capability Min="0" Max="99" Preset="NoFunction">Open</Capability>
    <Capability Min="100" Max="199" Preset="GoboMacro">Star</Capability>
    <Capability Min="200" Max="255" Preset="ResetAll">Reset all</Capability>
  </Channel>
  <Mode Name="Full"><Channel Number="0">Dimmer</Channel><Channel Number="1">Wheel</Channel></Mode>
  <Mode Name="Short"><Channel Number="0">Wheel</Channel></Mode></FixtureDefinition>`;
const patch = PatchedFixtureSchema.parse({ id: "spot", name: "Spot", manufacturer: "Fixture Maker", model: "Wheel", mode: "Full", universe: 1, address: 11 });
const source: QxfEditSource = { kind: "library", action: "copy", id: "shared/wheel.qxf" };
const call = "library.edit.audition.preview";
type Opened = { draft: QxfDraft; version: string };
const failure = (work: Promise<unknown>) => work.then(() => expect.fail("expected a refusal"), (err: CommandError) => err);
describe("local DMX simulation from the QXF editor", () => {
  let root: string;
  let plugin: LightPlugin;
  let bus: EventBus;
  let opened: Opened;
  const ctx = systemContext("ui");
  const args = () => ({ source, ...opened, mode: "mode-0", slot: "slot-1", range: "cap-1" });
  const run = (overrides: Record<string, unknown> = {}, caller: CommandContext = ctx) =>
    plugin.commands.invoke(call, { ...args(), ...overrides }, caller) as Promise<AuditionPreview>;
  const open = (s: QxfEditSource) => plugin.commands.invoke("library.edit.open", { source: s }, ctx) as Promise<Opened>;
  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "light-audition-"));
    mkdirSync(path.join(root, "fixtures"));
    writeFileSync(path.join(root, "fixtures", "wheel.qxf"), xml);
    bus = new EventBus();
    plugin = new LightPlugin({ eventBus: bus, dataRoot: root, midiNative: null });
    plugin.venue.fixtures.put(patch);
    opened = await open(source);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("returns the patched slot under static rules without touching output, console, reset memory or the frame loop", async () => {
    const { engine, runtime } = plugin;
    runtime.rules.put(runtime.rules.validate({ id: "wheel-limit", target: { channel: "Wheel" }, max: 120, locked: true }));
    engine.output.get(1).fill(18);
    engine.frames = 5;
    engine.park(1, 12, 87);
    engine.setBlackout(true);
    const bytes = engine.output.buffers.map(b => b.slice());
    const clamps = structuredClone(runtime.lastClamps);
    const touched: string[] = [];
    bus.subscribe(e => touched.push(e.type));
    engine.requestFrame = () => { throw new Error("unexpected frame request"); };
    engine.render = () => { throw new Error("unexpected render"); };
    plugin.router.sendFrame = () => { throw new Error("unexpected hardware send"); };
    const plan = await run({ fixture: patch.id });
    expect(plan).to.include({ limits: "static-only", mode: "Full", channel: "Wheel", range: "Star", offset: 1, min: 100, max: 199, value: 150 });
    expect(plan.fixtures).to.deep.equal([{ id: "spot", name: "Spot" }]);
    expect(plan.target).to.deep.equal({ status: "matched", fixture: "spot", name: "Spot", mode: "Full", universe: 1, address: 12, observed: 18, parked: 87, blackout: true, staticValue: 120, clamps: [{ rule: "wheel-limit", from: 150, to: 120 }] });
    runtime.rules.delete("wheel-limit");
    touched.length = 0;
    const reset = await run({ fixture: patch.id, range: "cap-2", value: 230 });
    expect(reset.target).to.include({ staticValue: 0 });
    expect(reset.target).to.have.deep.property("clamps", [{ rule: "protection-reset", from: 230, to: 0 }]);
    expect(engine.output.buffers).to.deep.equal(bytes);
    expect(engine.parked(1)).to.deep.equal({ 12: 87 });
    expect(engine.frames).to.equal(5);
    expect(engine.isBlackout()).to.equal(true);
    expect(runtime.lastClamps).to.deep.equal(clamps);
    expect(touched).to.deep.equal([]);
  });

  it("reports only the rules which changed the requested byte, in application order", async () => {
    const { rules } = plugin.runtime;
    const put = (id: string, bounds: { min?: number; max?: number; values?: number[] }) =>
      rules.put(rules.validate({ id, target: { channel: "Wheel" }, ...bounds }));
    put("upper", { max: 120 });
    put("lower", { min: 0 });
    const target = async (value: number) => (await run({ fixture: patch.id, value })).target;
    expect(await target(155)).to.have.deep.property("clamps", [{ rule: "upper", from: 155, to: 120 }]);
    expect(await target(110)).to.have.deep.property("clamps", []);
    put("upper", { max: 100 });
    put("preset", { values: [120] });
    expect(await target(155)).to.have.deep.property("clamps", [{ rule: "preset", from: 155, to: 120 }, { rule: "upper", from: 120, to: 100 }]);
  });

  it("tolerates an unrelated historical overlap while rejecting ambiguous selections and changed fine bindings", async () => {
    const legacy = xml.replace('<Mode Name="Full">', '<Channel Name="Aux"><Capability Min="0" Max="32">A</Capability><Capability Min="32" Max="255">B</Capability></Channel><Mode Name="Full">')
      .replace('<Channel Number="1">Wheel</Channel>', '<Channel Number="1" ActsOn="0">Wheel</Channel>');
    writeFileSync(path.join(root, "fixtures", "wheel.qxf"), legacy);
    opened = await open(source);
    expect((await run({ fixture: patch.id })).target).to.include({ status: "matched", address: 12 });
    const draft = structuredClone(opened.draft);
    draft.channels[1]!.capabilities[1]!.min = 99;
    expect((await failure(run({ draft }))).message).to.match(/chevauchement|overlapping/i);
    const mode = opened.draft.modes[0]!;
    mode.channels.push({ ...mode.channels[0]!, id: mode.channels[1]!.id });
    expect((await failure(run({}))).message).to.match(/doublon|duplicate/i);
    mode.channels.pop();
    opened.draft.channels[1]!.byte = 1;
    const coarse = await run({ slot: mode.channels[0]!.id, range: undefined, fixture: patch.id });
    expect(coarse.target).to.include({ status: "unavailable", reason: "slot" });
    mode.channels[1]!.actsOn = "gone";
    expect((await failure(run({}))).message).to.match(/liaison|binding/i);
  });

  it("refreshes cached analysis when the loaded definition identity changes at the same source version", async () => {
    expect((await run({ fixture: patch.id })).target.status).to.equal("matched");
    plugin.venue.refreshDefinitions(true);
    expect((await run({ fixture: patch.id })).target.status).to.equal("matched");
    expect((await failure(run({ fixture: patch.id }, { ...ctx, can: right => right === "show:write" }))).code).to.equal("forbidden");
  });

  it("follows the effective alias and patch on each request, including absent, shared and out-of-output slots", async () => {
    const from = { manufacturer: "Fixture Maker", model: "Legacy" };
    plugin.venue.aliases.put({ id: modelKey(from.manufacturer, from.model), from, to: { manufacturer: patch.manufacturer, model: patch.model }, modes: { Old: "Full" } });
    plugin.venue.fixtures.put({ ...patch, ...from, mode: "Old", address: 41 });
    expect((await run({ fixture: patch.id })).target).to.include({ status: "matched", address: 42, mode: "Full" }).and.not.to.have.property("observed");
    plugin.venue.fixtures.put({ ...patch, address: 81 });
    expect((await run({ fixture: patch.id })).target).to.include({ address: 82 });
    plugin.venue.fixtures.put({ ...patch, id: "twin", address: 81 });
    expect((await run({ fixture: patch.id })).target).to.include({ status: "unavailable", reason: "shared" });
    plugin.venue.absent = new Set(["twin"]);
    expect((await run({ fixture: "twin" })).target).to.include({ reason: "absent" });
    plugin.venue.fixtures.put({ ...patch, address: 512 });
    expect((await run({ fixture: patch.id })).target).to.include({ reason: "output" });
    plugin.venue.fixtures.put({ ...patch, mode: "Short" });
    expect((await run({ fixture: patch.id })).target).to.include({ reason: "mode" });
    expect((await run({ fixture: "gone" })).target).to.include({ reason: "missing" });
  });

  it("simulates changed ranges, moved slots and unpatched drafts by their own IDs and limits", async () => {
    const cap = opened.draft.channels[1]!.capabilities[1]!;
    cap.min = 130;
    expect((await run({ fixture: patch.id })).target).to.include({ status: "matched", staticValue: 165 });
    opened.draft.modes[0]!.channels.reverse();
    const moved = await run({ fixture: patch.id });
    expect(moved).to.include({ offset: 0, value: 165 });
    expect(moved.target).to.include({ status: "unavailable", reason: "slot" });
    for (const s of [{ kind: "empty" }, { kind: "import", base64: Buffer.from(xml).toString("base64") }] as const) {
      const { version } = await open(s);
      const relative = await run({ source: s, version, range: undefined, value: 0 });
      expect(relative).to.include({ min: 0, max: 255, value: 0 });
      expect(relative.fixtures).to.deep.equal([]);
      expect(relative.target).to.deep.equal({ status: "unselected" });
    }
    expect((await failure(run({ value: 125 }))).code).to.equal("invalid");
    expect((await failure(run({ range: "unknown" }))).code).to.equal("invalid");
    expect((await failure(run({ slot: "unknown" }))).code).to.equal("invalid");
  });

  it("requires the winning file and its current revision, without adopting disk edits during preview", async () => {
    const own = path.join(root, "venues", "default", "fixture-definitions");
    mkdirSync(own, { recursive: true });
    writeFileSync(path.join(own, "wheel.qxf"), xml);
    plugin.venue.refreshDefinitions(true);
    expect((await run({ fixture: patch.id })).target).to.include({ status: "unavailable", reason: "definition" });
    const owned = { ...source, id: "venue/wheel.qxf" };
    const current = await open(owned);
    expect((await run({ source: owned, ...current, fixture: patch.id })).target).to.include({ status: "matched" });
    const before = plugin.venue.resolve(patch.id);
    const file = path.join(own, "wheel.qxf");
    const changed = xml.replace('Name="Full"', 'Name="Changed"');
    writeFileSync(file, changed);
    expect((await failure(run({ source: owned, ...current, fixture: patch.id }))).detail).to.deep.equal({ stale: true });
    expect(plugin.venue.resolve(patch.id)).to.equal(before);
    expect(readFileSync(file, "utf8")).to.equal(changed);
  });

  it("uses editor access for draft simulation and the output read right to inspect a fixture", async () => {
    const editor = { ...ctx, can: (r: string) => r === "show:write" };
    expect((await run({}, editor)).target).to.deep.equal({ status: "unselected" });
    expect((await failure(run({ fixture: patch.id }, editor))).code).to.equal("forbidden");
    expect((await failure(run({}, { ...ctx, can: r => r === "dashboards:view" }))).code).to.equal("forbidden");
    expect((await failure(run({}, systemContext("osc")))).code).to.equal("forbidden");
  });
});
