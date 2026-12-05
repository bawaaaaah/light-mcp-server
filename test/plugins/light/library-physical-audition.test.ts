import { expect } from "chai";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CommandRegistry, type CommandContext, type CommandError } from "../../../src/plugins/light/commands/registry.js";
import { registerShowCommands } from "../../../src/plugins/light/commands/show-commands.js";
import { registerLibraryCommands } from "../../../src/plugins/light/commands/library-commands.js";
import { AUDITION_RIGHTS, type PhysicalAuditionReview, type PhysicalAuditionSelection, type PhysicalAuditionStop } from "../../../src/plugins/light/commands/library-audition-commands.js";
import { DmxAudition } from "../../../src/plugins/light/engine/dmx-audition.js";
import { DmxEngine, type GuardedDelivery } from "../../../src/plugins/light/engine/dmx-engine.js";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { ShowRuntime } from "../../../src/plugins/light/show/runtime.js";
import { modelKey } from "../../../src/plugins/light/venue/overrides.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";
import { FakeClock } from "./ticker-clock.js";

const rgb = readFileSync(new URL("../../fixtures/par-rgb.qxf", import.meta.url), "utf8");
const failure = (result: Promise<unknown>) => result.then(() => expect.fail("expected refusal"), (error: CommandError) => error);
const source = { kind: "library", action: "edit", id: "venue/test.qxf" } as const;
const prefix = "library.edit.audition.";
const patch = { id: "light", name: "Light", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 5 };

describe("explicit physical audition commands with an in-memory route", () => {
  let root: string;
  let library: string;
  let file: string;
  let clock: FakeClock;
  let engine: DmxEngine;
  let trial: DmxAudition;
  let runtime: ShowRuntime;
  let venue: Venue;
  let reg: CommandRegistry;
  let route: string | undefined;
  let acceptReturn: boolean;
  let ctx: CommandContext;
  let other: CommandContext;
  let trusted: Map<CommandContext, string>;
  let rights: Set<string>;
  let authorizationRevision: number;
  let args: PhysicalAuditionSelection;
  let deliveries: { phase: GuardedDelivery["phase"]; value: number }[];
  const run = <T>(name: string, data: unknown, caller = ctx) => reg.invoke(name, data, caller) as Promise<T>;
  const prepare = () => run<PhysicalAuditionReview>(prefix + "prepare", args);
  const start = (token: string, caller = ctx) => run<{ id: string; durationMs: number }>(prefix + "start", { ...args, token, confirm: true }, caller);
  const stop = (id: string, caller = ctx) => run<PhysicalAuditionStop>(prefix + "stop", { id }, caller);
  async function open() {
    const { version } = await run<{ version: string }>("library.edit.open", { source });
    args = { source, version, mode: "mode-0", slot: "slot-0", fixture: patch.id, value: 200 };
  }

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "light-trial-"));
    library = path.join(root, "venues/default/fixture-definitions");
    file = path.join(library, "test.qxf");
    mkdirSync(library, { recursive: true });
    writeFileSync(file, rgb);
    clock = new FakeClock();
    venue = new Venue(new FolderStore(path.join(root, "venues/default")), [library, path.join(root, "fixtures")]);
    runtime = new ShowRuntime(new FolderStore(path.join(root, "shows/demo")), venue,
      { state: () => ({ now: clock.now(), beats: 0, bpm: 120 }) }, () => clock.now());
    venue.fixtures.put(patch);
    trial = new DmxAudition(clock, () => engine.requestFrame());
    engine = new DmxEngine(1, { clock, rateHz: 20 }, trial);
    engine.setRenderer((buffers, inject) => runtime.render(buffers, inject));
    engine.setGuard(buffers => runtime.guard(buffers));
    deliveries = [];
    route = "route-generation-1";
    acceptReturn = true;
    engine.setOutputSink({ send() {}, sendGuarded(bytes, _, delivery) {
      if (delivery.route !== route || !delivery.current() || (delivery.phase === "restore" && !acceptReturn)) return undefined;
      deliveries.push({ phase: delivery.phase, value: bytes[patch.address - 1]! });
      return delivery;
    } });
    rights = new Set(AUDITION_RIGHTS);
    authorizationRevision = 0;
    ctx = { origin: "ui", role: "same-role", who: "same-name", can: right => rights.has(right) };
    other = { ...ctx };
    trusted = new Map([[ctx, "session-A"], [other, "session-B"]]);
    reg = new CommandRegistry();
    registerLibraryCommands(reg, { runtime, engine, dataRoot: root, venue: () => "default" },
      { trial, engine, routeFor: () => route, sessionFor: (caller, required) => {
        const id = trusted.get(caller);
        return id && required.every(right => rights.has(right)) ? { id, authorizationRevision } : undefined;
      } });
    engine.start();
    clock.advance(0);
    await open();
  });
  afterEach(async () => {
    acceptReturn = true;
    const stopped = engine.stop();
    clock.advance(1000);
    await stopped;
    rmSync(root, { force: true, recursive: true });
  });

  it("requires opt-in wiring, explicit consent and the authenticated session; returns a guarded ordinary frame", async () => {
    const ordinary = new CommandRegistry();
    registerLibraryCommands(ordinary, { runtime, engine, dataRoot: root, venue: () => "default" });
    expect((await failure(ordinary.invoke(prefix + "prepare", args, ctx))).code).to.equal("unknown");
    const events: unknown[] = [];
    reg.onCommand(e => events.push(e));
    const zero = await prepare();
    expect(zero).to.include({ name: "Light", mode: patch.mode, channel: "Red", offset: 0, address: 5, value: 200, requested: 200, durationMs: 1000 });
    expect(deliveries).to.be.empty;
    expect(events).to.be.empty;
    expect((await failure(start(zero.token, other))).code).to.equal("failed");
    expect((await failure(run(prefix + "start", { ...args, token: zero.token, confirm: false }))).code).to.equal("invalid");
    const session = await start(zero.token);
    clock.advance(50);
    expect(deliveries.at(-1)).to.deep.equal({ phase: "audition", value: 200 });
    expect(await stop(session.id, other)).to.deep.equal({ stopped: false, restoration: "not-active" });
    expect(await stop(session.id)).to.deep.equal({ stopped: true, restoration: "restored" });
    expect(deliveries.at(-1)).to.deep.equal({ phase: "restore", value: 0 });
    expect(JSON.stringify(events)).not.to.include(zero.token).and.not.to.include(session.id).and.not.to.include("session-A");
    expect(await stop(session.id)).to.deep.equal({ stopped: false, restoration: "not-active" });
    expect((await failure(start(zero.token))).code).to.equal("failed");
  });

  it("reports an unacknowledged return after its bounded wait", async () => {
    const { id } = await start((await prepare()).token);
    clock.advance(50);
    acceptReturn = false;
    const result = stop(id);
    clock.advance(300);
    expect(await result).to.deep.equal({ stopped: true, restoration: "restoration-failed" });
    expect(trial.current()).to.equal(undefined);
  });

  it("requires a saved edit and server-selected address, and expires abandoned confirmations", async () => {
    expect((await failure(run(prefix + "prepare", { ...args, source: { ...source, action: "copy" } }))).code).to.equal("invalid");
    expect((await failure(run(prefix + "prepare", { ...args, address: 8 }))).code).to.equal("invalid");
    const review = await prepare();
    clock.advance(review.validForMs);
    expect((await failure(start(review.token))).code).to.equal("failed");
    expect(deliveries).to.be.empty;
  });

  it("doses with the grand master and fixture DCA, then the ordinary and locked rules; does not outlive one second", async () => {
    runtime.saveSettings({ grandMaster: 0.5 });
    runtime.groups.put({ id: "dca", name: "DCA", members: { fixtures: [patch.id] }, master: { level: 0.4 } });
    runtime.rules.put({ id: "red-limit", max: 35, target: { channel: "Red" }, locked: true });
    const plan = await prepare();
    expect(plan.value).to.equal(40);
    await start(plan.token);
    clock.advance(950);
    expect(deliveries.at(-1)).to.deep.equal({ phase: "audition", value: 35 });
    clock.advance(100);
    expect(deliveries.at(-1)).to.deep.equal({ phase: "restore", value: 0 });
    expect(engine.parked(1)).to.be.empty;
    expect(runtime.faders.list()).to.be.empty;
    expect(runtime.lastClamps).to.be.empty;
  });

  it("rechecks source bytes, slot, fixture, routes and all grants before start and revocation before later frames", async () => {
    let plan = await prepare();
    writeFileSync(file, rgb + "\n<!-- changed -->");
    expect((await failure(start(plan.token))).code).to.equal("failed");
    writeFileSync(file, rgb);
    await open();
    plan = await prepare();
    expect((await failure(run(prefix + "start", { ...args, slot: "slot-1", token: plan.token, confirm: true }))).code).to.equal("failed");
    plan = await prepare();
    route = "route-generation-2";
    expect((await failure(start(plan.token))).code).to.equal("failed");
    plan = await prepare();
    venue.fixtures.put({ ...patch, address: 20 });
    expect((await failure(start(plan.token))).code).to.equal("failed");
    venue.fixtures.put(patch);
    for (const right of AUDITION_RIGHTS) {
      const p = await prepare();
      changeGrant(right, false);
      expect((await failure(start(p.token))).code).to.equal("forbidden");
      expect((await failure(prepare())).code).to.equal("forbidden");
      changeGrant(right, true);
    }
    expect((await failure(run(prefix + "prepare", args, { ...ctx, origin: "osc" }))).code).to.equal("forbidden");
    plan = await prepare();
    await start(plan.token);
    clock.advance(50);
    trusted.delete(ctx);
    clock.advance(100);
    expect(deliveries.at(-1)?.phase).to.equal("restore");
  });

  function changeGrant(right: string, grant: boolean): void {
    if (rights.has(right) === grant) return;
    if (grant) rights.add(right);
    else rights.delete(right);
    authorizationRevision++;
  }

  it("requires fresh consent after revocation and regrant to the same session between prepare and start", async () => {
    const review = await prepare();
    changeGrant("commands:dmx", false);
    changeGrant("commands:dmx", true);
    expect((await failure(start(review.token))).code).to.equal("failed");
    expect(deliveries).to.be.empty;
    expect(await start((await prepare()).token)).to.have.property("id");
  });

  it("restores without emitting a further candidate after revocation and regrant between frame checks", async () => {
    await start((await prepare()).token);
    clock.advance(50);
    expect(deliveries.at(-1)?.phase).to.equal("audition");
    const sent = deliveries.length;
    changeGrant("show:write", false);
    changeGrant("show:write", true);
    clock.advance(100);
    expect(deliveries.slice(sent)).to.deep.equal([{ phase: "restore", value: 0 }]);
    expect(trial.current()).to.equal(undefined);
  });

  it("invalidates a master change restored between commands and revokes an active pulse when the dose changes", async () => {
    registerShowCommands(reg, engine, runtime);
    rights.add("commands:level");
    const plan = await prepare();
    await run("grandmaster.set", { level: 0.5 });
    await run("grandmaster.set", { level: 1 });
    expect((await failure(start(plan.token))).code).to.equal("failed");
    await start((await prepare()).token);
    clock.advance(50);
    runtime.saveSettings({ grandMaster: 0.5 });
    clock.advance(100);
    expect(deliveries.at(-1)).to.deep.equal({ phase: "restore", value: 0 });
  });

  it("rejects the colour and raw owners of an idle-looking channel, including an outgoing look", async () => {
    venue.canvases.put({ id: "lights", name: "Lights", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: patch.id, head: 0 }] }] });
    runtime.looks.put({ id: "blue", name: "Blue", canvas: "lights", technique: { kind: "plat", color: "#0000ff" } });
    runtime.go("blue");
    expect((await failure(prepare())).detail).to.deep.equal({ reason: "control" });
    runtime.stop("blue");
    runtime.looks.put({ id: "raw", name: "Raw", canvas: "lights", technique: { kind: "aucune" }, timing: { exitFade: 2 },
      channels: { targets: [{ fixture: patch.id, offset: 1 }], steps: [[120]] } });
    runtime.go("raw");
    expect((await failure(prepare())).detail).to.deep.equal({ reason: "control" });
    runtime.stop("raw");
    expect((await failure(prepare())).detail).to.deep.equal({ reason: "control" });
    clock.advance(2500);
    expect((await prepare()).address).to.equal(5);
  });

  it("refuses unavailable routes, blackout, parks, collisions, ambiguous footprints, held faders and timed rules", async () => {
    const reason = async () => (await failure(prepare())).detail;
    route = undefined;
    expect(await reason()).to.deep.equal({ reason: "output" });
    route = "live";
    engine.setBlackout(true);
    expect(await reason()).to.deep.equal({ reason: "blackout" });
    engine.setBlackout(false);
    engine.park(1, 6, 14);
    expect(await reason()).to.deep.equal({ reason: "park" });
    engine.release();
    venue.absent = new Set([patch.id]);
    expect(await reason()).to.deep.equal({ reason: "absent" });
    venue.absent = new Set();
    venue.fixtures.put({ ...patch, id: "second" });
    expect(await reason()).to.deep.equal({ reason: "shared" });
    venue.fixtures.put({ ...patch, id: "second", model: "Unknown", address: 1 });
    expect(await reason()).to.deep.equal({ reason: "collision" });
    venue.absent = new Set(["second"]);
    runtime.faders.put({ id: "manual", name: "Manual", channels: [{ fixture: patch.id, offset: 1 }] });
    expect(await reason()).to.deep.equal({ reason: "control" });
    runtime.faders.delete("manual");
    for (const constraint of [{ hold: { above: 128, seconds: 1 } }, { steadySeconds: 0.5 }, { min: 230 }, { values: [0, 255] }, { appliesTo: { roles: [ctx.role] }, max: 200 }]) {
      runtime.rules.put({ id: "timed", target: { channel: "Red" }, ...constraint });
      expect(await reason()).to.deep.equal({ reason: "rule" });
      runtime.rules.delete("timed");
    }
  });

  it("refuses a native capability alias on another channel of the selected mode, including ambiguous mode names", async () => {
    const aliasSource = (mode: string) => rgb.replace('<Channel Name="Green" Preset="IntensityGreen"/>',
      '<Channel Name="Reset"><Group>Maintenance</Group></Channel><Channel Name="Green" Preset="IntensityGreen">' +
      '<Capability Min="0" Max="255">Green<Alias ' + mode + ' Channel="Red" With="Reset"/></Capability></Channel>')
      .replace("</FixtureDefinition>", '<Mode Name="Other"><Channel Number="0">Green</Channel></Mode></FixtureDefinition>');
    writeFileSync(file, aliasSource('Mode="Other"'));
    venue.refreshDefinitions(true);
    await open();
    expect((await prepare()).channel).to.equal("Red");
    for (const mode of ['Mode="3&#32;Channel"', "", 'Mode="Unknown"']) {
      writeFileSync(file, aliasSource(mode));
      venue.refreshDefinitions(true);
      await open();
      expect((await failure(prepare())).detail).to.deep.equal({ reason: "channel" });
    }
    expect(deliveries).to.be.empty;
  });

  it("refuses a strobe model, mode or native strobe preset even with ordinary RGB slots", async () => {
    for (const [model, mode, extra] of [
      ["Strobe RGB", patch.mode, ""], [patch.model, "Stroboscope RGB", ""],
      [patch.model, patch.mode, '<Channel Name="FX" Preset="ShutterStrobeSlowFast"/>'],
      [patch.model, patch.mode, '<Channel Name="FX"><Capability Min="0" Max="255" Preset="PulseInSlowToFast">Green</Capability></Channel>'],
      [patch.model, patch.mode, '<Channel Name="FX"><Capability Min="0" Max="255" Preset="StrobeFreqRange">Open</Capability></Channel>'],
    ] as const) {
      writeFileSync(file, rgb.replace(patch.model, model).replace(patch.mode, mode).replace("</FixtureDefinition>", extra + "</FixtureDefinition>"));
      venue.refreshDefinitions(true);
      venue.fixtures.put({ ...patch, model, mode });
      await open();
      expect((await failure(prepare())).detail).to.deep.equal({ reason: "channel" });
    }
    expect(deliveries).to.be.empty;
  });

  it("refuses a patched Fog LED even when its installed alias resolves to an ordinary Par RGB", async () => {
    const from = { manufacturer: patch.manufacturer, model: "Fog LED" };
    venue.aliases.put({ id: modelKey(from.manufacturer, from.model), from, to: { manufacturer: patch.manufacturer, model: patch.model }, modes: {} });
    venue.fixtures.put({ ...patch, ...from });
    const fixture = venue.resolve(patch.id);
    expect("error" in fixture ? fixture.error : fixture.def.model).to.equal("Par RGB");
    expect((await failure(prepare())).detail).to.deep.equal({ reason: "channel" });
    expect(deliveries).to.be.empty;
  });

  it("refuses mixed functions and machines anywhere in the mode, even when a safe colour is selected", async () => {
    for (const ch of ['<Channel Name="Blue" Preset="PositionPan"/>', '<Channel Name="Blue"><Group>Shutter</Group></Channel>',
      '<Channel Name="Blue" Preset="IntensityBlue"><Group>Shutter</Group></Channel>', '<Channel Name="Blue" Preset="IntensityRed"/>',
      '<Channel Name="Blue"><Group>Maintenance</Group></Channel>', '<Channel Name="Blue" Preset="IntensityBlue"><Capability Min="0" Max="255">Reset</Capability></Channel>']) {
      writeFileSync(file, rgb.replace('<Channel Name="Blue" Preset="IntensityBlue"/>', ch));
      venue.refreshDefinitions(true);
      await open();
      expect((await failure(prepare())).detail).to.deep.equal({ reason: "channel" });
    }
    writeFileSync(file, rgb.replace("Par RGB", "Fog LED"));
    venue.refreshDefinitions(true);
    venue.fixtures.put({ ...patch, model: "Fog LED" });
    await open();
    expect((await failure(prepare())).detail).to.deep.equal({ reason: "channel" });
    expect(deliveries).to.be.empty;
  });
});
