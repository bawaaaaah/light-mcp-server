import { expect } from "chai";
import { createSocket, type Socket } from "node:dgram";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext, type CommandContext } from "../../../src/plugins/light/commands/registry.js";
import { encodeLinkAlive, LinkListener } from "../../../src/plugins/light/link/link.js";
import { MidiHub } from "../../../src/plugins/light/midi/hub.js";
import { RtpMidiSession } from "../../../src/plugins/light/midi/rtp/session.js";

/** A server with the synthetic show: no network output, no native MIDI, no RTP, OSC nor OS2L. */
async function make() {
  const dataRoot = join(mkdtempSync(join(tmpdir(), "midi-inputs-")), "data");
  mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
  copyFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), join(dataRoot, "fixtures", "bar4.qxf"));
  const cfg = { discovery: false, output: { routes: [], bindAddress: "127.0.0.1", artnetPort: 16454 }, osc: { enabled: false }, os2l: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
  const plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
  const run = (name: string, args: unknown = {}, ctx: Partial<CommandContext> = {}) => plugin.commands.invoke(name, args, { ...systemContext(), ...ctx }) as Promise<unknown>;
  const status = () => run("midi.status") as Promise<Status>;
  await run("import.qxw", { xml: readFileSync(new URL("../../fixtures/synthetic.qxw", import.meta.url), "utf8"), apply: true });
  return { plugin, run, status };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settle = () => sleep(20);

/** The private parts the tests look at. */
interface Internals {
  runtime: { flashes: Set<string>; groups: { get: (id: string) => { master: { level: number; mute: boolean } } } };
  engine: { isBlackout: () => boolean };
}
const internals = (plugin: LightPlugin) => plugin as unknown as Internals;
interface Status {
  profileConfig: { clockInput?: string; rtp: { connect: string[] } };
}

const flashMapping = { id: "fl", input: { type: "note", channel: 1, number: 12 }, mode: "momentary", on: { command: "group.flash", args: { id: "master", on: true } }, off: { command: "group.flash", args: { id: "master", on: false } } };
const flashes = (plugin: LightPlugin) => [...internals(plugin).runtime.flashes];
const master = (plugin: LightPlugin) => internals(plugin).runtime.groups.get("master").master;

describe("MIDI pickup (soft takeover)", () => {
  const fader = { id: "f", input: { type: "cc", channel: 1, number: 20 }, mode: "trigger", on: { command: "group.level", args: { id: "master" } }, levelArg: "level", pickup: true, feedback: "none" };

  async function setup() {
    const server = await make();
    await server.run("midi.mapping.put", { mapping: fader });
    await server.run("group.level", { id: "master", level: 0.5 });
    await settle();
    const cc = async (v: number) => {
      await server.run("midi.in", { bytes: [0xb0, 20, v] });
      await settle();
    };
    return { ...server, cc };
  }

  it("keeps the catch when its own command comes back rounded", async () => {
    const { plugin, cc } = await setup();
    await cc(64);
    await cc(65);
    await cc(90);
    expect(master(plugin).level).to.equal(0.709);
  });

  it("keeps the catch across a batch whose commands come back late", async () => {
    const { plugin, run, cc } = await setup();
    await cc(64);
    await run("midi.in", { messages: [{ bytes: [0xb0, 20, 90] }, { bytes: [0xb0, 20, 110] }] });
    await settle();
    await cc(127);
    expect(master(plugin).level).to.equal(1);
  });

  it("catches when the control crosses the value, without a message near it", async () => {
    const { plugin, cc } = await setup();
    await cc(25);
    expect(master(plugin).level).to.equal(0.5);
    await cc(100);
    expect(master(plugin).level).to.equal(0.787);
  });

  it("does not take an input plugged back elsewhere for a crossing", async () => {
    const { plugin, run } = await setup();
    const pad = async (v: number) => {
      plugin.hub.dispatch("local", "USB Pad", [0xb0, 20, v]);
      await settle();
    };
    await pad(64);
    await pad(115);
    await run("group.level", { id: "master", level: 0.5 });
    await settle();
    plugin.hub.closeInput("USB Pad", "local");
    await settle();
    await pad(10);
    expect(master(plugin).level).to.equal(0.5);
  });

  it("still loses the catch when the level is changed elsewhere", async () => {
    const { plugin, run, cc } = await setup();
    await cc(64);
    await run("group.level", { id: "master", level: 0.1 });
    await settle();
    await cc(65);
    expect(master(plugin).level).to.equal(0.1);
  });
});

describe("latch mappings changed elsewhere", () => {
  const latch = (id: string, number: number, command: string, on: object, off: object) => ({ id, input: { type: "note", channel: 1, number }, mode: "latch", on: { command, args: on }, off: { command, args: off } });

  for (const [title, mapping, command, args, read] of [
    ["blackout", latch("bo", 10, "blackout", { on: true }, { on: false }), "blackout", { on: true }, (p: LightPlugin) => internals(p).engine.isBlackout()],
    ["group mute", latch("mu", 11, "group.mute", { id: "master", mute: true }, { id: "master", mute: false }), "group.mute", { id: "master", mute: true }, (p: LightPlugin) => master(p).mute],
    ["group flash", latch("lf", 13, "group.flash", { id: "master", on: true }, { id: "master", on: false }), "group.flash", { id: "master", on: true }, (p: LightPlugin) => flashes(p).length > 0],
  ] as const) {
    it(`lights the LED and releases at the next press: ${title}`, async () => {
      const { plugin, run } = await make();
      await run("midi.mapping.put", { mapping });
      const sent: number[][] = [];
      plugin.hub.sendFeedback = (m) => void sent.push(...m);
      await run(command, args);
      await settle();
      expect(sent).to.deep.include([0x90, mapping.input.number, 127]);
      await run("midi.in", { bytes: [0x90, mapping.input.number, 127] });
      await settle();
      expect(read(plugin)).to.equal(false);
    });
  }
});

describe("a held momentary pad whose input disappears", () => {
  async function held(port: string, client?: string) {
    const server = await make();
    await server.run("midi.mapping.put", { mapping: flashMapping });
    server.plugin.hub.dispatch("web", port, [0x90, 12, 127], client);
    await settle();
    expect(flashes(server.plugin)).to.deep.equal(["master"]);
    return server;
  }

  it("is released when the browser's connection closes", async () => {
    const { plugin } = await held("Web MIDI · Pad", "c1");
    plugin.liveConnectionClosed("c1");
    await settle();
    expect(flashes(plugin)).to.deep.equal([]);
  });

  it("is released when a controller or an RTP peer goes, even when wheels are kept", async () => {
    for (const [port, source] of [["USB Pad", "local"], ["RTP · Studio", "rtp"]] as const) {
      const { plugin, run } = await held(port);
      await run("midi.portloss.set", { local: "keep", rtp: "keep" });
      plugin.hub.closeInput(port, source);
      await settle();
      expect(flashes(plugin), port).to.deep.equal([]);
    }
  });

  it("releases a momentary CC too, and leaves another input's pad alone", async () => {
    const { plugin, run } = await make();
    await run("midi.mapping.put", { mapping: { ...flashMapping, input: { type: "cc", channel: 1, number: 30 } } });
    plugin.hub.dispatch("local", "USB Pad", [0xb0, 30, 127]);
    await settle();
    plugin.hub.closeInput("Other", "local");
    await settle();
    expect(flashes(plugin)).to.deep.equal(["master"]);
    plugin.hub.closeInput("USB Pad", "local");
    await settle();
    expect(flashes(plugin)).to.deep.equal([]);
  });

  it("drops a flash held from a screen whose connection closes", async () => {
    const { plugin } = await make();
    await plugin.commands.invoke("group.flash", { id: "master", on: true }, { ...systemContext("ui"), connection: "tab" });
    plugin.liveConnectionClosed("other");
    await settle();
    expect(flashes(plugin)).to.deep.equal(["master"]);
    plugin.liveConnectionClosed("tab");
    await settle();
    expect(flashes(plugin)).to.deep.equal([]);
  });

  it("Panic drops the flashes", async () => {
    const { plugin, run } = await make();
    await run("group.flash", { id: "master", on: true });
    await run("panic");
    expect(flashes(plugin)).to.deep.equal([]);
  });
});

describe("MIDI clock from two inputs", () => {
  async function setup() {
    const server = await make();
    await server.run("tempo.set", { source: "midi" });
    const running = () => server.plugin.tempo.state().running;
    return { ...server, running };
  }

  it("follows the first active source: another's Stop does not stop it", async () => {
    const { plugin, running } = await setup();
    plugin.hub.dispatch("local", "DAW", [0xfa]);
    plugin.hub.dispatch("local", "DAW", [0xf8]);
    plugin.hub.dispatch("local", "Drum box", [0xfc]);
    expect(running()).to.equal(true);
  });

  it("follows only the input the profile names", async () => {
    const { plugin, run, running, status } = await setup();
    await run("midi.profile.save", { name: "x", profile: { inputs: [], clockInput: "drum", rtp: { enabled: false } } });
    expect((await status()).profileConfig.clockInput).to.equal("drum");
    plugin.hub.dispatch("local", "DAW", [0xfa]);
    plugin.hub.dispatch("local", "DAW", [0xf8]);
    expect(running()).to.equal(false);
    expect(plugin.tempo.midiReceiving()).to.equal(false);
    plugin.hub.dispatch("local", "Drum box", [0xfa]);
    plugin.hub.dispatch("local", "Drum box", [0xf8]);
    expect(running()).to.equal(true);
  });

  it("hands the lead over only once the leader is silent", async () => {
    const { ClockSource } = await import("../../../src/plugins/light/timing/clock-source.js");
    let now = 0;
    const source = new ClockSource(() => now);
    expect(source.accepts("clock", "A")).to.equal(true);
    for (now = 0; now < 2000; now += 20) {
      expect(source.accepts("clock", "A")).to.equal(true);
      expect(source.accepts("clock", "B")).to.equal(false);
      expect(source.accepts("clock", "A", "browser-2")).to.equal(false); // the same port name, another browser
    }
    now += 600;
    expect(source.accepts("start", "B")).to.equal(true);
    expect(source.accepts("clock", "A")).to.equal(false);
  });
});

describe("Link announcements", () => {
  it("never pings a measurement port 0", async () => {
    const listener = new LinkListener(() => undefined);
    const pinger = createSocket("udp4");
    await new Promise<void>((r) => pinger.bind(0, "127.0.0.1", r));
    Object.assign(listener, { pinger }); // as after start(), without joining the multicast group
    try {
      const packet = encodeLinkAlive({ node: "0102030405060708", session: "1111111111111111", bpm: 120, endpoint: { address: "127.0.0.1", port: 0 } });
      expect(() => listener.handle(packet)).not.to.throw();
      expect(listener.peers.state(Date.now()).bpm).to.equal(120);
    } finally {
      pinger.close();
    }
  });
});

describe("RTP-MIDI peers that vanish without BY", () => {
  // wide enough for a busy event loop not to drop a live peer
  const timing = { syncIntervalMs: 50, syncTimeoutMs: 600, silenceTimeoutMs: 600 };
  /** The machine sleeps, crashes or loses its cable: sockets closed, no BY. */
  const vanish = (s: RtpMidiSession) => {
    const inside = s as unknown as { control: Socket; data: Socket; syncTimer: NodeJS.Timeout };
    inside.control.close();
    inside.data.close();
    clearInterval(inside.syncTimer);
  };

  async function joined() {
    const hub = new MidiHub({ inputs: [], rtp: { enabled: true, port: 0, name: "test", advertise: false } }, { native: null, rtpTiming: timing });
    await hub.start();
    const remote = new RtpMidiSession({ name: "remote", port: 0, host: "127.0.0.1" });
    const port = await remote.start();
    await hub.rtpConnect({ address: "127.0.0.1", port });
    const closed: string[] = [];
    hub.on("inputClosed", (name: string) => closed.push(name));
    return { hub, remote, port, closed };
  }

  it("keeps an idle peer that answers, drops one that is gone, and rejoins it when kept", async function () {
    this.timeout(10_000); // it waits for real silences: about two seconds
    const { hub, remote, port, closed } = await joined();
    let back: RtpMidiSession | undefined;
    try {
      await sleep(900);
      expect(hub.status().rtp.peers).to.have.length(1);
      vanish(remote);
      await sleep(900);
      expect(hub.status().rtp.peers).to.deep.equal([]);
      expect(closed).to.deep.equal(["RTP · remote"]);
      back = new RtpMidiSession({ name: "remote", port, host: "127.0.0.1" });
      await back.start();
      hub.rtpSessions = () => [{ name: "remote", host: "h", address: "127.0.0.1", port, connected: false, kept: true, self: false, local: true }];
      (hub as unknown as { joinKept: () => void }).joinKept();
      await sleep(200);
      expect(hub.status().rtp.peers).to.have.length(1);
    } finally {
      await hub.stop();
      await back?.stop();
    }
  });

  it("drops a peer that invited it and fell silent", async () => {
    const a = new RtpMidiSession({ name: "A", port: 0, host: "127.0.0.1", ...timing });
    const port = await a.start();
    const b = new RtpMidiSession({ name: "B", port: 0, host: "127.0.0.1" });
    await b.start();
    try {
      await b.invite("127.0.0.1", port);
      await sleep(30);
      expect(a.listPeers()).to.have.length(1);
      vanish(b);
      await sleep(900);
      expect(a.listPeers()).to.deep.equal([]);
    } finally {
      await a.stop();
    }
  });

  it("replaces the stale entry of a peer that restarted at the same address", async () => {
    const { hub, remote, port, closed } = await joined();
    vanish(remote);
    const back = new RtpMidiSession({ name: "remote", port, host: "127.0.0.1" });
    await back.start();
    try {
      await hub.rtpConnect({ address: "127.0.0.1", port });
      expect(hub.status().rtp.peers).to.have.length(1);
      closed.length = 0;
      await sleep(900);
      expect(closed, "the live input is not said closed later").to.deep.equal([]);
    } finally {
      await hub.stop();
      await back.stop();
    }
  });
});

describe("midi.rtp.disconnect by address", () => {
  it("removes it for a session that already timed out, listed nowhere any more", async () => {
    const { plugin, run, status } = await make();
    await run("midi.profile.save", { name: "x", profile: { inputs: [], rtp: { enabled: false, connect: ["Studio"] } } });
    await plugin.hub.setConfig({ inputs: [], rtp: { enabled: true, port: 0, name: "test", advertise: false } });
    const remote = new RtpMidiSession({ name: "Studio", port: 0, host: "127.0.0.1" });
    const port = await remote.start();
    try {
      await plugin.hub.rtpConnect({ address: "127.0.0.1", port });
      remote.bye(remote.listPeers()[0]!.ssrc); // the peer leaves the list, as a timed out one does
      await sleep(50);
      expect(plugin.hub.status().rtp.peers).to.deep.equal([]);
      await run("midi.rtp.disconnect", { name: "127.0.0.1" });
      expect((await status()).profileConfig.rtp.connect).to.deep.equal([]);
    } finally {
      await plugin.hub.stop();
      await remote.stop();
    }
  });

  it("removes the kept name, so the session is not rejoined", async () => {
    const { plugin, run, status } = await make();
    await run("midi.profile.save", { name: "x", profile: { inputs: [], rtp: { enabled: false, connect: ["Studio", "Elsewhere"] } } });
    plugin.hub.rtpSessions = () => [{ name: "Studio", host: "h", address: "127.0.0.1", port: 5004, connected: true, kept: true, self: false, local: true }];
    await run("midi.rtp.disconnect", { name: "127.0.0.1" });
    expect((await status()).profileConfig.rtp.connect).to.deep.equal(["Elsewhere"]);
  });
});
