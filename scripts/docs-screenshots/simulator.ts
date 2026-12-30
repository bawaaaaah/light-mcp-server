/**
 * A simulated Art-Net node. It speaks the real protocol (the codecs of the output module): it answers ArtPoll with an
 * ArtPollReply and receives ArtDmx, so the server under test sees an ordinary node and the documentation needs no hardware.
 *
 * Like a real node's display, the readout is refreshed on a timer: `readout()` returns what the node showed at its last
 * refresh, not what it received last. A reader that wants a value must poll for it (`waitForChannels`), which is
 * what the scenario does instead of reading straight after a write.
 */
import { createSocket, type Socket } from "node:dgram";
import { OpCode, decodeDmx, encodePollReply, readOpCode } from "../../src/plugins/light/output/artnet.js";

export interface SimulatorOptions {
  /** Loopback address of the node (the server binds 127.0.0.1, the node needs its own address). */
  address: string;
  /** The Art-Net port the server under test uses (a free port: never 6454, which real consoles use). */
  port: number;
  /** Universe nibble the node outputs (port-address 0 is « universe 1 » of the show). */
  portAddress: number;
  shortName: string;
  longName: string;
  /** How often the readout is refreshed, in ms (the delay a reader has to wait out). */
  refreshMs: number;
}

export class ArtNetSimulator {
  private socket?: Socket;
  private timer?: NodeJS.Timeout;
  private latest = new Uint8Array(512);
  private shown = new Uint8Array(512);
  private received = 0;
  private polls = 0;

  constructor(private readonly options: SimulatorOptions) {}

  async start(): Promise<void> {
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    this.socket = socket;
    socket.on("message", (msg, rinfo) => {
      const op = readOpCode(msg);
      if (op === OpCode.Poll) {
        this.polls++;
        const reply = encodePollReply({ ip: this.options.address, shortName: this.options.shortName, longName: this.options.longName, swOut: [this.options.portAddress & 0x0f], goodOutput: [0x80] });
        socket.send(reply, rinfo.port, rinfo.address);
      } else if (op === OpCode.Dmx) {
        const dmx = decodeDmx(msg);
        if (dmx?.portAddress !== this.options.portAddress) return;
        this.received++;
        this.latest = new Uint8Array(512);
        this.latest.set(dmx.data.subarray(0, 512));
      }
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      // every address: a broadcast ArtPoll (127.255.255.255 here) only reaches a socket bound to the wildcard
      socket.bind(this.options.port, () => {
        socket.off("error", reject);
        resolve();
      });
    });
    this.timer = setInterval(() => { this.shown = this.latest.slice(); }, this.options.refreshMs);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    const socket = this.socket;
    this.socket = undefined;
    if (socket) await new Promise<void>((resolve) => { socket.close(() => resolve()); });
  }

  /** What the node's display showed at its last refresh: 512 values, channel 1 first. */
  readout(): Uint8Array { return this.shown.slice(); }

  stats(): { frames: number; polls: number } { return { frames: this.received, polls: this.polls }; }

  /**
   * Polls the readout until every wanted channel (1-based) holds its value, or fails once `timeoutMs` has passed.
   * Returns the values read, in the order asked.
   */
  async waitForChannels(wanted: Record<number, number>, timeoutMs = 4000): Promise<number[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const view = this.readout();
      const entries = Object.entries(wanted).map(([channel, value]) => [Number(channel), value] as const);
      if (entries.every(([channel, value]) => view[channel - 1] === value)) return entries.map(([channel]) => view[channel - 1]);
      if (Date.now() > deadline) {
        const seen = entries.map(([channel, value]) => `ch ${channel}: wanted ${value}, node shows ${view[channel - 1]}`).join("; ");
        throw new Error(`The simulated node did not show the expected values within ${timeoutMs} ms (${seen})`);
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }

  /** Polls until the readout satisfies `check`, and returns it. */
  async waitFor(check: (view: Uint8Array) => boolean, describe: string, timeoutMs = 4000): Promise<Uint8Array> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const view = this.readout();
      if (check(view)) return view;
      if (Date.now() > deadline) throw new Error(`The simulated node did not show ${describe} within ${timeoutMs} ms`);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
  }
}
