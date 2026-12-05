import { expect } from "chai";
import { createSocket, type Socket } from "node:dgram";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AuthService } from "../../../src/core/auth.js";
import { ConfigStore } from "../../../src/core/config-store.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { bootstrap } from "../../../src/index.js";
import { LightConfigSchema, LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext } from "../../../src/plugins/light/commands/registry.js";
import { FakeSerial } from "../../fakes/serial.js";

/** A documentation address (RFC 5737): no machine has it, the bind fails and nothing can be sent. */
const FOREIGN = "192.0.2.1";
const LOOPBACK = "127.0.0.1";
const USB = "/dev/cu.usbserial-TEST1";

interface Status {
  standby: boolean;
  unavailable?: { bindAddress: string; error: string };
  stats: { framesSent: number; packetsSent: number; discovery: string; discoveryError?: string };
  destinations: unknown[];
  usb: { devices: unknown[] };
  network: { running: { bindAddress?: string }; saved: { bindAddress?: string; onBindFailure: string }; restartRequired: boolean; addresses: string[] };
}

describe("an output that cannot bind at start", () => {
  let root: string;
  let listener: Socket;
  let received: number;
  let serial: FakeSerial;
  let plugins: LightPlugin[];
  let warn: typeof console.warn;

  const outputConfig = (extra: Record<string, unknown> = {}) => ({
    bindAddress: FOREIGN, artnetPort: listener.address().port,
    routes: [{ universe: 1, artnet: { portAddress: 0, send: "nodes", targets: [LOOPBACK] }, usb: { path: USB, kind: "pro" } }],
    ...extra,
  });
  const configData = (output: Record<string, unknown>) => ({
    universes: 1, discovery: false, osc: { enabled: false }, os2l: { enabled: false },
    midi: { active: "local", profiles: { local: { inputs: [], rtp: { enabled: false } } } }, output,
  });

  /** The plugin on a config file of its own, with the guarded output of a real server (an account service). */
  async function open(output?: Record<string, unknown>) {
    const store = new ConfigStore({ filePath: path.join(root, "config.json") });
    await store.load();
    const scoped = store.scoped("light");
    if (output) await scoped.set(LightConfigSchema.parse(configData(output)));
    const plugin = new LightPlugin({ auth: new AuthService("master"), dataRoot: path.join(root, "data"), eventBus: new EventBus(), midiNative: null, serial, config: scoped });
    plugins.push(plugin);
    const run = <T = unknown>(name: string, args: unknown = {}) => plugin.commands.invoke(name, args, systemContext("cli")) as Promise<T>;
    return { plugin, run, status: () => run<Status>("output.status"), saved: () => LightConfigSchema.parse(scoped.get()) };
  }

  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "light-unbound-"));
    mkdirSync(path.join(root, "data", "fixtures"), { recursive: true });
    writeFileSync(path.join(root, "data", "fixtures", "par.qxf"), readFileSync(new URL("../../fixtures/par-rgb.qxf", import.meta.url)));
    listener = createSocket("udp4");
    received = 0;
    listener.on("message", () => received++);
    await new Promise<void>((resolve) => listener.bind(0, LOOPBACK, resolve));
    serial = new FakeSerial();
    plugins = [];
    warn = console.warn;
    console.warn = () => undefined;
  });
  afterEach(async () => {
    for (const plugin of plugins) await plugin.stop();
    console.warn = warn;
    listener.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("starts by default with the output cut, and says why", async () => {
    const { plugin, status } = await open(outputConfig());
    await plugin.start();
    const s = await status();
    expect(s.unavailable?.bindAddress).to.equal(FOREIGN);
    expect(s.unavailable?.error).to.contain("EADDRNOTAVAIL");
    expect(s.stats.discovery).to.equal("off");
    expect(s.stats.discoveryError).to.equal(undefined);
    expect(s.destinations).to.deep.equal([]);
    expect(plugin.state().outputUnavailable).to.equal(true);
    const health = await plugin.getHealth();
    expect(health.status).to.equal("DEGRADED");
    expect(health.errorMessage).to.contain(FOREIGN);
  });

  it("emits nothing through frames, standby, take-over, new routes, the audition and the stop", async () => {
    const { plugin, run, status } = await open(outputConfig());
    await plugin.start();
    await run("venue.fixture.put", { fixture: { id: "par", name: "Par", manufacturer: "Test", model: "Par RGB", mode: "3 Channel", universe: 1, address: 1 } });
    // a command that claims to reach a fixture is refused, whatever the standby says
    await plugin.commands.invoke("venue.fixture.identify", { id: "par" }, systemContext("ui")).then(() => expect.fail("identified on a cut output"), (e: Error) => expect(e.message).to.match(/Sortie coupée|Output cut/));
    await run("dmx.set", { universe: 1, channel: 1, value: 200 });
    expect(await plugin.engine.waitForNextFrame()).to.equal(true);
    await run("output.standby", { on: true });
    const taken = await run<{ standby: boolean; unavailable?: unknown }>("output.standby", { on: false });
    expect(taken.unavailable, "a take-over must not read as a live output").to.not.equal(undefined);
    await run("output.route", { universe: 1, artnet: { portAddress: 2, send: "nodes", targets: [LOOPBACK] }, sacn: { universe: 1, unicast: [LOOPBACK] } });
    await run("blackout", { on: true });
    await run("blackout", { on: false });
    await run("nodes.discover");
    await plugin.engine.waitForNextFrame();
    await run("output.standby", { on: true });
    await run("output.standby", { on: false });
    await delay(50);
    // the audition's guarded output offers no route, so it can start nothing
    const guarded = (plugin as unknown as { guardedOutput: { routeFor(universe: number): string | undefined } }).guardedOutput;
    expect(guarded.routeFor(1)).to.equal(undefined);
    const s = await status();
    expect(s.stats.framesSent).to.equal(0);
    expect(s.stats.packetsSent).to.equal(0);
    expect(s.usb.devices).to.deep.equal([]);
    await plugin.stop();
    await delay(50);
    expect(received).to.equal(0);
    expect(serial.calls).to.deep.equal([]);
  });

  it("stops the start with the error when the machine asks for it", async () => {
    const { plugin } = await open(outputConfig({ onBindFailure: "stop" }));
    const error = await plugin.start().then(() => expect.fail("expected the start to fail"), (e: Error) => e);
    expect(error.message).to.contain(FOREIGN).and.to.contain("EADDRNOTAVAIL");
    await plugin.stop();
    expect(received).to.equal(0);
    expect(serial.calls).to.deep.equal([]);
  });

  it("keeps the web server reachable by default, and does not open it with the stop policy", async () => {
    const configPath = path.join(root, "server.json");
    const write = (output: Record<string, unknown>) => writeFileSync(configPath, JSON.stringify({ version: 1, server: { authToken: "test-token" }, plugins: { light: configData(output) } }));
    const boot = () => bootstrap({ configPath, port: 0, host: LOOPBACK, log: () => undefined, light: { dataRoot: path.join(root, "data"), midiNative: null, serial } });
    write(outputConfig({ onBindFailure: "stop" }));
    await boot().then(async (started) => (await started.stop(), expect.fail("expected the start to fail")), (e: Error) => expect(e.message).to.contain(FOREIGN));
    write(outputConfig());
    const running = await boot();
    try {
      const { port } = running.gateway!.address!;
      const health = await fetch(`http://${LOOPBACK}:${port}/health`);
      expect(health.status).to.equal(200);
      expect(((await health.json()) as { status: string }).status).to.equal("DEGRADED");
    } finally {
      await running.stop();
    }
    expect(received).to.equal(0);
  });

  it("saves a corrected address for the next start without touching the running output", async () => {
    const first = await open(outputConfig());
    await first.plugin.start();
    const { resetRoutingIdentity, safetyRevision } = first.plugin.router;
    expect((await first.status()).network).to.deep.include({ restartRequired: false });
    await first.run("output.network", { onBindFailure: "stop" });
    expect(first.saved().output.onBindFailure).to.equal("stop");
    await first.run("output.network", { onBindFailure: "muted", bindAddress: LOOPBACK });
    expect(first.plugin.router.resetRoutingIdentity).to.equal(resetRoutingIdentity);
    expect(first.plugin.router.safetyRevision).to.equal(safetyRevision);
    expect(first.plugin.router.getConfig().bindAddress).to.equal(FOREIGN);
    const s = await first.status();
    expect(s.network.running.bindAddress).to.equal(FOREIGN);
    expect(s.network.saved).to.deep.equal({ bindAddress: LOOPBACK, onBindFailure: "muted" });
    expect(s.network.restartRequired).to.equal(true);
    expect(s.unavailable, "no rebinding while running").to.not.equal(undefined);
    // later live changes keep the address saved for the restart
    await first.run("output.standby", { on: true });
    await first.run("output.route", { universe: 1, usb: null });
    expect(first.saved().output.bindAddress).to.equal(LOOPBACK);
    expect(first.saved().output.standby).to.equal(true);
    await first.plugin.stop();
    const next = await open();
    await next.plugin.start();
    const restarted = await next.status();
    expect(restarted.unavailable).to.equal(undefined);
    expect(restarted.network.restartRequired).to.equal(false);
    expect(next.plugin.state().outputUnavailable).to.equal(false);
  });

  it("clears the address to mean every interface, refuses what is not an IPv4 address, and drops a change undone", async () => {
    const { plugin, run, status, saved } = await open(outputConfig());
    await plugin.start();
    for (const bad of ["not-an-address", "::1", ""]) await run("output.network", { bindAddress: bad }).then(() => expect.fail(`accepted ${bad}`), () => undefined);
    await run("output.network", { bindAddress: null });
    expect(saved().output.bindAddress).to.equal(undefined);
    expect((await status()).network.restartRequired).to.equal(true);
    await run("output.network", { bindAddress: FOREIGN });
    expect(saved().output.bindAddress).to.equal(FOREIGN);
    expect((await status()).network.restartRequired).to.equal(false);
  });
});
