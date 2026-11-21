import { expect } from "chai";
import express from "express";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as settle } from "node:timers/promises";
import { AuthService } from "../../../src/core/auth.js";
import { ConfigStore } from "../../../src/core/config-store.js";
import { PasskeyService } from "../../../src/core/passkeys.js";
import { InstallationMachine } from "../../../src/plugins/light/data/install-machine.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { replayThroughServer } from "../../../src/core/ws-rest.js";
import { LightConfigSchema, LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import type { PhysicalAuditionReview, PhysicalAuditionSelection } from "../../../src/plugins/light/commands/library-audition-commands.js";
import { decodeDmx } from "../../../src/plugins/light/output/artnet.js";
import { OutputRouter } from "../../../src/plugins/light/output/output-router.js";
import { MemorySocket } from "./memory-artnet-socket.js";
import { FakeClock } from "./ticker-clock.js";

const fixture = { id: "light", name: "Light", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 5 };
const source = { kind: "library", action: "edit", id: "venue/test.qxf" } as const;
const sourceBytes = readFileSync(new URL("../../fixtures/par-rgb.qxf", import.meta.url));
const prefix = "library.edit.audition.";
const local = { address: "127.0.0.1", netmask: "255.255.255.0" };
const staleConfig = (p: Promise<unknown>) => p.then(() => expect.fail("expected a stale configuration"), (error: Error) => {
  expect(error).to.have.property("status", 409);
  expect(error.message).to.match(/a changé|configuration changed/i);
});
const rejected = (p: Promise<unknown>) => p.then(() => expect.fail("expected rejection"), error => expect(error).to.be.instanceOf(Error));

class CountingAuth extends AuthService {
  normalChecks = 0;
  override can(credential: string | undefined, right: string): boolean {
    this.normalChecks++;
    return super.can(credential, right);
  }
}

describe("fixture audition through the installed plugin and memory Art-Net socket", () => {
  let root: string;
  let auth: CountingAuth;
  let token: string;
  let plugin: LightPlugin;
  let memory: MemorySocket;
  let clock: FakeClock;
  let selection: PhysicalAuditionSelection;
  let events: string[];
  let linked: boolean;
  let store: ConfigStore;
  let lastSave: Promise<void> | undefined;
  const host = "127.0.0.2";
  const nextHost = "127.0.0.3";
  const routes = (target: string) => [{ universe: 1, artnet: { portAddress: 3, send: "nodes" as const, targets: [target] } }];
  const invoke = <T>(name: string, body: unknown, credential = token) => plugin.invoke(name, body, "ui", credential) as Promise<T>;
  const prepare = () => invoke<PhysicalAuditionReview>(prefix + "prepare", selection);
  const start = (review: PhysicalAuditionReview) => invoke<{id: string}>(prefix + "start", { ...selection, token: review.token, confirm: true });
  const pulse = async () => { const active = await start(await prepare()); clock.advance(5); await settle(); return active; };
  const values = () => memory.writes.map(w => decodeDmx(w.packet)!.data[fixture.address - 1]);

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "light-audition-plugin-"));
    const dir = path.join(root, "venues/default/fixture-definitions");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "test.qxf"), sourceBytes);
    clock = new FakeClock();
    memory = new MemorySocket();
    memory.submitted = () => memory.writes.at(-1)!.finish();
    auth = new CountingAuth("master");
    const user = await auth.addUser({ name: "Operator", role: "regisseur" });
    token = auth.openSession(user.id).token;
    const cfg = LightConfigSchema.parse({ universes: 1, output: { routes: routes(host), bindAddress: local.address } });
    linked = true;
    const router = new OutputRouter(cfg.output, undefined, () => clock.now(), () => linked ? [local] : [], () => memory);
    const bus = new EventBus();
    events = [];
    bus.subscribe(event => { if (event.type === "command") events.push(JSON.stringify(event)); });
    store = new ConfigStore({ filePath: path.join(root, "config.json") });
    await store.load();
    const scoped = store.scoped("light");
    await scoped.set(cfg);
    lastSave = undefined;
    plugin = new LightPlugin({ auth, dataRoot: root, eventBus: bus, midiNative: null, serial: null,
      config: { get: () => scoped.get(), set: value => lastSave = scoped.set(value) },
      outputRouter: router, tickerClock: clock, now: () => clock.now() });
    plugin.venue.fixtures.put(fixture);
    plugin.engine.start();
    clock.advance(0);
    const { version } = await invoke<{version: string}>("library.edit.open", { source });
    selection = { source, version, mode: "mode-0", slot: "slot-0", fixture: fixture.id, value: 77 };
  });
  afterEach(async () => {
    const stopped = plugin.engine.stop();
    clock.advance(1000);
    await stopped;
    rmSync(root, { recursive: true, force: true });
  });

  it("emits the selected byte once confirmed and expires to the ordinary show using only passive checks at each tick", async () => {
    const review = await prepare();
    expect(values()).to.deep.equal([0]);
    await start(review);
    const checks = auth.normalChecks;
    clock.advance(5);
    await settle();
    expect(values()).to.deep.equal([0, 77]);
    clock.advance(1000);
    await settle();
    expect(values().at(-1)).to.equal(0);
    expect(auth.normalChecks).to.equal(checks);
    expect(events.join(" ")).not.to.include(token).and.not.to.include(review.token);
  });

  it("rejects the master over plain HTTP semantics or a claimed connection and cancels when its trusted WS closes", async () => {
    await rejected(invoke(prefix + "prepare", selection, "master"));
    await rejected(plugin.invoke(prefix + "prepare", selection, "ui", "master", "claimed"));
    const app = express();
    app.use(express.json());
    plugin.registerHttpRoutes(app);
    const server = createServer(app);
    const connection = new AbortController();
    const call = (name: string, body: unknown) => replayThroughServer(server, { method: "POST", path: "/commands/" + prefix + name, body,
      credential: "master", connectionId: "from-hub", remoteAddress: undefined, headers: {}, signal: connection.signal });
    const prepared = await call("prepare", selection);
    expect(prepared.status).to.equal(200);
    const review = (prepared.body as {result: PhysicalAuditionReview}).result;
    expect((await call("start", { ...selection, token: review.token, confirm: true })).status).to.equal(200);
    clock.advance(5);
    await settle();
    expect(values().at(-1)).to.equal(77);
    connection.abort();
    clock.advance(40);
    await settle();
    expect(values().at(-1)).to.equal(0);
  });

  it("invalidates direct patch, absence, park, colour and live dose changes even when undone before the next frame", async () => {
    for (const change of [
      () => { plugin.venue.fixtures.put({ ...fixture, address: 8 }); plugin.venue.fixtures.put(fixture); },
      () => { plugin.runtime.saveSettings({ absentFixtures: [fixture.id] }); plugin.runtime.saveSettings({ absentFixtures: [] }); },
      () => { plugin.venue.refreshDefinitions(true); },
      () => { plugin.engine.park(1, 6, 3); plugin.engine.release(1, [6]); },
      () => { plugin.runtime.setColour([fixture.id], "#ff0000", 0); plugin.runtime.clearColours(); },
      () => { plugin.runtime.saveSettings({ grandMaster: 0.25 }); plugin.runtime.saveSettings({ grandMaster: 1 }); },
    ]) {
      const consent = await prepare();
      change();
      await rejected(start(consent));
    }
    await pulse();
    plugin.runtime.saveSettings({ absentFixtures: [fixture.id] });
    plugin.runtime.saveSettings({ absentFixtures: [] });
    clock.advance(50);
    await settle();
    expect(values().at(-1)).to.equal(0);
  });

  for (const entry of ["plugin", "installation", "command"] as const) {
    it("restores the original destination before applying a route through " + entry, async () => {
      await pulse();
      memory.submitted = undefined;
      const cfg = plugin.getInstallationConfig();
      const next = { ...cfg, output: { ...cfg.output, routes: routes(nextHost) } };
      const updating = entry === "installation" ? plugin.applyInstallationConfig(next) :
        entry === "plugin" ? plugin.setConfig(next) : invoke("output.route", routes(nextHost)[0]);
      await settle();
      expect(memory.writes.at(-1)!.host).to.equal(host);
      expect(values().at(-1)).to.equal(0);
      expect(plugin.getInstallationConfig().output.routes).to.deep.equal(routes(host));
      memory.writes.at(-1)!.finish();
      await updating;
      clock.advance(50);
      expect(memory.writes.at(-1)!.host).to.equal(nextHost);
    });
  }

  it("preserves the show opened while a whole-config reroute awaits its return", async () => {
    await pulse();
    memory.submitted = undefined;
    const cfg = plugin.getInstallationConfig();
    const updating = plugin.setConfig({ ...cfg, output: { ...cfg.output, routes: routes(nextHost) } });
    const outcome = staleConfig(updating);
    await plugin.openShow("other");
    memory.submitted = () => memory.writes.at(-1)!.finish();
    memory.writes.at(-1)!.finish();
    clock.advance(50);
    await settle();
    await outcome;
    expect(plugin.getInstallationConfig().show).to.equal("other");
    expect(plugin.show.root).to.equal(path.join(root, "shows/other"));
    expect(plugin.router.getConfig().routes).to.deep.equal(routes(host));
    expect(LightConfigSchema.parse(store.getPluginConfig("light")).show).to.equal("other");
  });

  it("keeps independent config writes and pending restart settings when an installation route goes stale", async () => {
    const machine = new InstallationMachine({ config: store, auth, passkeys: new PasskeyService(store, undefined), pluginId: "light",
      lightConfig: () => plugin.getInstallationConfig(), applyLightConfig: cfg => plugin.applyInstallationConfig(cfg) });
    for (const change of ["discovery", "universes"] as const) {
      await pulse();
      memory.submitted = undefined;
      const cfg = plugin.getInstallationConfig();
      const plan = machine.prepare(new Map([["settings/output.json", Buffer.from(JSON.stringify({ ...cfg.output, routes: routes(nextHost) }))]]), []);
      const apply = staleConfig(plan.apply());
      if (change === "discovery") await plugin.setConfig({ ...cfg, discovery: false });
      else await plugin.applyInstallationConfig({ ...cfg, universes: cfg.universes + 1 });
      memory.writes.at(-1)!.finish();
      await apply;
      await plan.rollback();
      expect(plugin.getInstallationConfig().discovery).to.equal(false);
      expect(plugin.getInstallationConfig().universes).to.equal(change === "discovery" ? 1 : 2);
      expect(plugin.router.getConfig().routes).to.deep.equal(routes(host));
      memory.submitted = () => memory.writes.at(-1)!.finish();
      clock.advance(50);
      await settle();
    }
  });

  for (const entry of ["plugin", "installation"] as const) {
    it("boots in standby on the old route after a compound emergency change through " + entry + " times out", async () => {
      await pulse();
      const cfg = plugin.getInstallationConfig();
      const next = { ...cfg, output: { ...cfg.output, standby: true, routes: routes(nextHost) } };
      const apply = entry === "plugin" ? plugin.setConfig(next) : plugin.applyInstallationConfig(next);
      const result = apply.then(() => "applied", () => "failed");
      expect(plugin.router.isStandby()).to.equal(true);
      expect(values().slice(-3)).to.deep.equal([0, 0, 0]);
      // The scoped config queues its emergency write before the route barrier.
      await lastSave;
      await settle();
      clock.advance(250);
      expect(await result).to.equal("failed");
      const disk = new ConfigStore({ filePath: path.join(root, "config.json") });
      await disk.load();
      const rebooted = new LightPlugin({ eventBus: new EventBus(), config: disk.scoped("light"), dataRoot: root, midiNative: null, serial: null });
      expect(rebooted.router.isStandby()).to.equal(true);
      expect(rebooted.router.getConfig().routes).to.deep.equal(routes(host));
    });
  }

  it("applies a combined standby and route change immediately after the neutral release when no trial needs returning", async () => {
    const cfg = plugin.getInstallationConfig();
    const next = { ...cfg, output: { ...cfg.output, standby: true, routes: routes(nextHost) } };
    await plugin.setConfig(next);
    expect(plugin.router.isStandby()).to.equal(true);
    expect(plugin.router.getConfig().routes).to.deep.equal(routes(nextHost));
    expect(memory.writes.every(w => w.host === host)).to.equal(true);
    expect(LightConfigSchema.parse(store.getPluginConfig("light")).output).to.deep.equal(next.output);
  });

  it("keeps a fading show in control and restores its current level on blackout or explicit stop", async () => {
    plugin.venue.canvases.put({ id: "lights", name: "Lights", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: fixture.id, head: 0 }] }] });
    plugin.runtime.looks.put({ id: "raw", name: "Raw", canvas: "lights", technique: { kind: "aucune" }, timing: { exitFade: 2 },
      channels: { targets: [{ fixture: fixture.id, offset: 0 }], steps: [[120]] } });
    await pulse();
    plugin.runtime.go("raw");
    clock.advance(50);
    await settle();
    expect(values().at(-1)).to.equal(120);
    plugin.runtime.stop("raw");
    await rejected(prepare());
    clock.advance(2500);
    await settle();
    const next = await pulse();
    const stopped = await invoke(prefix + "stop", { id: next.id });
    expect(stopped).to.deep.equal({ stopped: true, restoration: "restored" });
    expect(values().at(-1)).to.equal(0);
    await pulse();
    await invoke("blackout", { on: true });
    clock.advance(20);
    await settle();
    expect(values().at(-1)).to.equal(0);
  });

  it("keeps standby silent until explicit resume restores the ordinary universe to its original destination", async () => {
    await pulse();
    await invoke("output.standby", { on: true });
    plugin.engine.park(1, 7, 30);
    const stoppedAt = memory.writes.length;
    clock.advance(300);
    await settle();
    expect(memory.writes).to.have.length(stoppedAt);
    memory.submitted = undefined;
    const resuming = invoke("output.standby", { on: false });
    await settle();
    expect(plugin.router.isStandby()).to.equal(true);
    const restored = memory.writes.at(-1)!;
    expect(restored.host).to.equal(host);
    expect(decodeDmx(restored.packet)!.data[6]).to.equal(30);
    expect(values().at(-1)).to.equal(0);
    restored.finish();
    await resuming;
    expect(plugin.router.isStandby()).to.equal(false);
  });

  it("releases an unconfirmed return, stays muted and permits a new explicit resume", async () => {
    await pulse();
    await invoke("output.standby", { on: true });
    plugin.engine.park(1, 7, 40);
    memory.submitted = undefined;
    const pending = rejected(invoke("output.standby", { on: false }));
    await settle();
    const delayed = memory.writes.at(-1)!;
    clock.advance(250);
    await pending;
    expect(plugin.router.isStandby()).to.equal(true);
    expect(decodeDmx(memory.writes.at(-1)!.packet)!.data.every(n => n === 0)).to.equal(true);
    delayed.finish();
    await settle();
    memory.submitted = () => memory.writes.at(-1)!.finish();
    await invoke("output.standby", { on: false });
    expect(plugin.router.isStandby()).to.equal(false);
  });

  it("never tries an unverified destination when asked to resume", async () => {
    await pulse();
    await invoke("output.standby", { on: true });
    linked = false;
    const count = memory.writes.length;
    const resuming = rejected(invoke("output.standby", { on: false }));
    clock.advance(250);
    await resuming;
    expect(memory.writes).to.have.length(count);
    expect(plugin.router.isStandby()).to.equal(true);
  });

  it("refuses an installation route change on missing receipts and lets emergency standby take effect immediately", async () => {
    await pulse();
    memory.submitted = undefined;
    const cfg = plugin.getInstallationConfig();
    const next = { ...cfg, output: { ...cfg.output, routes: routes(nextHost) } };
    const updating = rejected(plugin.applyInstallationConfig(next));
    await settle();
    const before = memory.writes.length;
    await invoke("output.standby", { on: true });
    expect(values().slice(before)).to.deep.equal([0, 0, 0]);
    clock.advance(250);
    await updating;
    expect(plugin.getInstallationConfig().output).to.include({ standby: true });
    expect(plugin.getInstallationConfig().output.routes).to.deep.equal(routes(host));
  });
});
