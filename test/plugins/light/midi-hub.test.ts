import { expect } from "chai";
import { MidiHub, type HubMessage } from "../../../src/plugins/light/midi/hub.js";
import { RtpMidiSession } from "../../../src/plugins/light/midi/rtp/session.js";

/** Fake native MIDI layer: ports can appear/disappear and inputs can be fed. */
function fakeNative() {
  const state = { inputs: ["IAC Bus 1", "USB Pad"], outputs: ["IAC Bus 1", "USB Pad", "LED Out"], sent: [] as { port: string; bytes: number[] }[] };
  const handlers = new Map<string, (d: number, m: number[]) => void>();
  class Input {
    private h?: (d: number, m: number[]) => void;
    getPortCount() {
      return state.inputs.length;
    }
    getPortName(i: number) {
      return state.inputs[i]!;
    }
    openPort(i: number) {
      handlers.set(state.inputs[i]!, (d, m) => this.h?.(d, m));
    }
    closePort() {}
    ignoreTypes() {}
    on(_e: "message", fn: (d: number, m: number[]) => void) {
      this.h = fn;
    }
  }
  class Output {
    private name = "";
    getPortCount() {
      return state.outputs.length;
    }
    getPortName(i: number) {
      return state.outputs[i]!;
    }
    openPort(i: number) {
      this.name = state.outputs[i]!;
    }
    closePort() {}
    sendMessage(bytes: number[]) {
      state.sent.push({ port: this.name, bytes });
    }
  }
  return { native: { Input, Output }, state, feed: (port: string, bytes: number[]) => handlers.get(port)?.(0, bytes) };
}

describe("MIDI hub", () => {
  it("opens watched inputs only and normalises their messages", () => {
    const f = fakeNative();
    const hub = new MidiHub({ inputs: ["iac"], rtp: { enabled: false, port: 0, name: "t" } }, { native: f.native });
    const got: HubMessage[] = [];
    hub.on("message", (m: HubMessage) => got.push(m));
    hub.scan();
    f.feed("IAC Bus 1", [0x90, 36, 100]);
    f.feed("USB Pad", [0x90, 37, 100]);
    expect(got.map((m) => [m.port, m.msg.type])).to.deep.equal([["IAC Bus 1", "noteon"]]);
    expect(hub.status().inputs.find((i) => i.name === "IAC Bus 1")!.lastMessageAt).to.be.a("number");
  });

  it("reads the port names every second without a native object left behind", () => {
    let made = 0;
    let freed = 0;
    class Probe {
      constructor() {
        made++;
      }
      getPortCount() {
        return 1;
      }
      getPortName() {
        return "IAC Bus 1";
      }
      openPort() {}
      closePort() {}
      destroy() {
        freed++;
      }
      ignoreTypes() {}
      on() {}
      sendMessage() {}
    }
    // the binding's own listing (a native object freed at once): no probe made here
    const listed = new MidiHub({ inputs: [], rtp: { enabled: false, port: 0, name: "t" } }, { native: { Input: Object.assign(class extends Probe {}, { getPortNames: () => ["IAC Bus 1"] }), Output: Object.assign(class extends Probe {}, { getPortNames: () => [] }) } });
    for (let i = 0; i < 5; i++) listed.scan();
    expect(made).to.equal(0);
    expect(listed.status().inputs.map((p) => p.name)).to.deep.equal(["IAC Bus 1"]);
    // without it: a probe per listing, freed at once
    const probed = new MidiHub({ inputs: [], rtp: { enabled: false, port: 0, name: "t" } }, { native: { Input: Probe, Output: Probe } });
    for (let i = 0; i < 5; i++) probed.scan();
    expect([made, freed]).to.deep.equal([10, 10]);
  });

  it("detects hot-plugged ports and opens a watched one automatically", () => {
    const f = fakeNative();
    const hub = new MidiHub({ inputs: ["launchpad"], rtp: { enabled: false, port: 0, name: "t" } }, { native: f.native });
    const events: unknown[] = [];
    hub.on("ports", (e: unknown) => events.push(e));
    hub.scan();
    f.state.inputs.push("Launchpad X");
    hub.scan();
    expect(events.at(-1)).to.deep.equal({ appeared: ["Launchpad X"] });
    expect(hub.status().inputs.find((i) => i.name === "Launchpad X")!.open).to.equal(true);
  });

  it("says an input is closed: gone at a scan, no longer watched at a new config", async () => {
    const f = fakeNative();
    const hub = new MidiHub({ inputs: ["iac", "usb"], rtp: { enabled: false, port: 0, name: "t" } }, { native: f.native });
    const closed: [string, string][] = [];
    hub.on("inputClosed", (port: string, source: string) => closed.push([port, source]));
    hub.scan();
    f.state.inputs = f.state.inputs.filter((n) => n !== "USB Pad"); // unplugged
    hub.scan();
    expect(closed).to.deep.equal([["USB Pad", "local"]]);
    await hub.setConfig({ inputs: [], rtp: { enabled: false, port: 0, name: "t" } }); // IAC no longer watched
    expect(closed).to.deep.equal([
      ["USB Pad", "local"],
      ["IAC Bus 1", "local"],
    ]);
    hub.closeInput("Web MIDI · Pad", "web"); // what a browser says
    expect(closed.at(-1)).to.deep.equal(["Web MIDI · Pad", "web"]);
  });

  it("refuses a feedback port that is also a watched input", () => {
    const f = fakeNative();
    const hub = new MidiHub({ inputs: ["iac"], feedbackOutput: "iac", rtp: { enabled: false, port: 0, name: "t" } }, { native: f.native });
    const warnings: string[] = [];
    hub.on("warning", (w: string) => warnings.push(w));
    hub.scan();
    hub.sendFeedback([[0x90, 36, 127]]);
    expect(warnings[0]).to.match(/boucle/);
    expect(f.state.sent).to.deep.equal([]);
  });

  it("sends feedback to a distinct output", () => {
    const f = fakeNative();
    const hub = new MidiHub({ inputs: ["usb"], feedbackOutput: "led", rtp: { enabled: false, port: 0, name: "t" } }, { native: f.native });
    hub.scan();
    hub.sendFeedback([[0x90, 36, 127]]);
    expect(f.state.sent).to.deep.equal([{ port: "LED Out", bytes: [0x90, 36, 127] }]);
  });

  it("changes the feedback generation when a destination is disconnected, reopened or reconfigured", async () => {
    const f = fakeNative();
    const config = { inputs: ["usb"], feedbackOutput: "led", rtp: { enabled: false, port: 0, name: "t" } };
    const hub = new MidiHub(config, { native: f.native });
    hub.scan();
    const first = hub.feedbackGeneration;
    expect(first).to.be.a("number");
    hub.scan();
    expect(hub.feedbackGeneration).to.equal(first);
    f.state.outputs.pop();
    hub.scan();
    expect(hub.feedbackGeneration).to.equal(undefined);
    f.state.outputs.push("LED Out");
    hub.scan();
    const reopened = hub.feedbackGeneration;
    expect(reopened).to.be.a("number").and.not.equal(first);
    await hub.setConfig(config);
    expect(hub.feedbackGeneration).to.be.a("number").and.not.equal(reopened);
  });

  it("sends the MIDI clock to its own output, never to a watched input", () => {
    const f = fakeNative();
    const hub = new MidiHub({ inputs: ["iac"], feedbackOutput: "LED", clockOutput: "USB Pad", rtp: { enabled: false, port: 0, name: "t" } }, { native: f.native });
    hub.scan();
    hub.sendClock([0xf8]);
    hub.sendFeedback([[0x90, 36, 127]]);
    expect(f.state.sent).to.deep.equal([
      { port: "USB Pad", bytes: [0xf8] },
      { port: "LED Out", bytes: [0x90, 36, 127] },
    ]);
    expect(hub.status().clock).to.equal("USB Pad");
    // the interface unplugged: the driver throws, the hub drops the port and the server keeps going
    const unplugged: string[] = [];
    hub.on("warning", (w: string) => unplugged.push(w));
    (hub as unknown as { clockPort: { out: { sendMessage: () => void } } }).clockPort.out.sendMessage = () => {
      throw new Error("port closed");
    };
    expect(() => hub.sendClock([0xf8])).to.not.throw();
    expect(hub.status().clock).to.equal(undefined);
    expect(unplugged[0]).to.match(/horloge MIDI : port closed/);
    const warnings: string[] = [];
    const looped = new MidiHub({ inputs: ["iac"], clockOutput: "IAC", rtp: { enabled: false, port: 0, name: "t" } }, { native: f.native });
    looped.on("warning", (w: string) => warnings.push(w));
    looped.scan();
    expect(looped.status().clock).to.equal(undefined); // the tempo would follow its own clock
    expect(warnings[0]).to.match(/horloge MIDI refusé/);
  });

  it("works without local MIDI and receives RTP-MIDI", async () => {
    const hub = new MidiHub({ inputs: [], rtp: { enabled: true, port: 0, name: "hub", advertise: false } }, { native: null });
    expect(hub.localAvailable).to.equal(false);
    const remote = new RtpMidiSession({ name: "Régie", port: 0, host: "127.0.0.1" });
    let remoteStarted = false;
    try {
      await hub.start();
      await remote.start();
      remoteStarted = true;
      await remote.invite("127.0.0.1", hub.status().rtp.port);
      const got = new Promise<HubMessage>((res) => hub.once("message", res));
      remote.send([[0xb0, 7, 64]]);
      const m = await got;
      expect(m.source).to.equal("rtp");
      expect(m.port).to.equal("RTP · Régie");
      expect(m.msg).to.deep.equal({ type: "cc", channel: 1, controller: 7, value: 64 });
    } finally {
      await hub.stop();
      if (remoteStarted) await remote.stop();
    }
  });

  it("says its RTP peers closed when a new profile replaces the session, but not when the server stops", async () => {
    const config = { inputs: [], rtp: { enabled: true, port: 0, name: "hub", advertise: false } };
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
      expect(ok()).to.equal(true);
    };
    const hub = new MidiHub(config, { native: null });
    const remote = new RtpMidiSession({ name: "Régie", port: 0, host: "127.0.0.1" });
    const closed: [string, string][] = [];
    hub.on("inputClosed", (port: string, source: string) => closed.push([port, source]));
    let remoteStarted = false;
    try {
      await hub.start();
      await remote.start();
      remoteStarted = true;
      await remote.invite("127.0.0.1", hub.status().rtp.port);
      await until(() => hub.status().rtp.peers.length === 1);
      await hub.setConfig({ ...config, rtp: { ...config.rtp, name: "new hub" } }); // another session: its peers go
      expect(closed).to.deep.equal([["RTP · Régie", "rtp"]]);
      await remote.invite("127.0.0.1", hub.status().rtp.port);
      await until(() => hub.status().rtp.peers.length === 1);
      await hub.stop(); // the server stopping: nothing said, the show stops as it stands
      expect(closed).to.have.length(1);
    } finally {
      await hub.stop();
      if (remoteStarted) await remote.stop();
    }
  });

  it("takes the next free port when its own is held, and says which", async () => {
    // On a Mac, the system's own network MIDI session usually holds 5004.
    // a pair low enough that its fallback pairs (+2 .. +8) are valid ports: the system may hand out any port
    let squatter = new RtpMidiSession({ name: "occupied", port: 0 });
    let wanted = await squatter.start();
    while (wanted > 60000) {
      await squatter.stop();
      squatter = new RtpMidiSession({ name: "occupied", port: 0 });
      wanted = await squatter.start();
    }
    const hub = new MidiHub({ inputs: [], rtp: { enabled: true, port: wanted, name: "hub", advertise: false } }, { native: null });
    try {
      await hub.start();
      const status = hub.status().rtp;
      expect(status).to.deep.include({ wanted, error: undefined });
      expect([2, 4, 6, 8]).to.include(status.port - wanted);
    } finally {
      await hub.stop();
      await squatter.stop();
    }
  });

  it("does not try fixed ports when a system port was asked for and the session failed", async () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- put back as it was
    const real = RtpMidiSession.prototype.start;
    const ports: number[] = [];
    RtpMidiSession.prototype.start = async function (this: RtpMidiSession) {
      ports.push((this as unknown as { options: { port: number } }).options.port);
      throw Object.assign(new Error("address already in use"), { code: "EADDRINUSE" });
    };
    const hub = new MidiHub({ inputs: [], rtp: { enabled: true, port: 0, name: "hub", advertise: false } }, { native: null });
    try {
      await hub.start();
      expect(ports).to.deep.equal([0]); // not 0, 2, 4...
      expect(hub.status().rtp.error).to.match(/address already in use/);
    } finally {
      RtpMidiSession.prototype.start = real;
      await hub.stop();
    }
  });

  it("joins a session by address, leaves it, and joins again by itself one it keeps", async () => {
    const hub = new MidiHub({ inputs: [], rtp: { enabled: true, port: 0, name: "hub", advertise: false, connect: ["Régie"] } }, { native: null });
    const remoteSession = () => new RtpMidiSession({ name: "Régie", port: 0, host: "127.0.0.1" });
    const remote = remoteSession();
    const concurrentRemote = remoteSession();
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
      expect(ok()).to.equal(true);
    };
    let remoteStarted = false;
    let concurrentRemoteStarted = false;
    try {
      await hub.start();
      const port = await remote.start();
      remoteStarted = true;
      // A second test process must be able to start the same fixture while it is in use.
      const concurrentPort = await concurrentRemote.start();
      concurrentRemoteStarted = true;
      expect(concurrentPort).not.to.equal(port);
      expect(port).to.be.greaterThan(0);
      expect(port).not.to.equal(hub.status().rtp.port);
      expect(await hub.rtpConnect({ address: "127.0.0.1", port })).to.deep.equal({ name: "Régie", address: "127.0.0.1", port });
      await until(() => remote.listPeers().length === 1);
      expect(hub.status().rtp.peers).to.deep.equal(["Régie (127.0.0.1)"]);
      const closed: [string, string][] = [];
      hub.on("inputClosed", (name: string, source: string) => closed.push([name, source]));
      expect(hub.rtpDisconnect("Régie")).to.equal(true);
      await until(() => remote.listPeers().length === 0);
      expect(closed).to.deep.equal([["RTP · Régie", "rtp"]]); // its wheels forgotten (peerLeft)
      // found on the network (Bonjour stands in here), kept: joined again within seconds
      (hub as unknown as { browser: object }).browser = { ask: () => undefined, list: () => [{ name: "Régie", host: "regie", port, addresses: ["127.0.0.1"] }], stop: async () => undefined };
      expect(hub.rtpSessions()).to.deep.equal([{ name: "Régie", host: "regie", address: "127.0.0.1", port, connected: false, kept: true, self: false, local: false }]);
      (hub as unknown as { joinKept: () => void }).joinKept();
      await until(() => hub.rtpSessions()[0]!.connected);
      await hub.rtpConnect({ name: "Nulle part" }).then(
        () => expect.fail("not on the network"),
        (e: Error) => expect(e.message).to.match(/introuvable/),
      );
    } finally {
      await hub.stop();
      if (remoteStarted) await remote.stop();
      if (concurrentRemoteStarted) await concurrentRemote.stop();
    }
  });
});
