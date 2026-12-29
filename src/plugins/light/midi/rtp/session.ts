/**
 * Minimal AppleMIDI (RTP-MIDI) session endpoint over UDP, in pure Node: no system daemon, so it
 * works the same on macOS, Linux, Raspberry Pi and Docker.
 *
 * - Listens on a control port and control+1 (data); accepts invitations (responder role).
 * - Can invite a remote session (initiator role) and runs the CK clock-sync exchange.
 * - Emits "midi" with each complete MIDI message received; send() transmits messages.
 *
 * Bonjour (announcing the session, finding the others) is the hub's (core/mdns.ts). Out of scope:
 * recovery journal, receiver feedback (RS) handling.
 */
import { createSocket, type Socket } from "node:dgram";
import { EventEmitter } from "node:events";
import { randomInt } from "node:crypto";
import { bindUdp } from "../../udp-bind.js";
import { PROTOCOL_VERSION, decodeControl, decodeRtpMidi, encodeControl, encodeRtpMidi, isControlPacket, rtpMidiBatches } from "./applemidi.js";

export interface Peer {
  name: string;
  address: string;
  controlPort: number;
  dataPort: number;
  ssrc: number;
}

export interface RtpSessionOptions {
  name: string;
  port: number; // control port; data port is port + 1
  host?: string;
  /** How often a peer is checked, and one this session invited is asked for its clock (10 s). */
  syncIntervalMs?: number;
  /** A peer this session invited, silent for this long, is gone (30 s: three clock exchanges missed). */
  syncTimeoutMs?: number;
  /** A peer that invited this session, silent for this long, is gone (90 s: its clock exchanges may be a minute apart). */
  silenceTimeoutMs?: number;
}

export type RtpTiming = Pick<RtpSessionOptions, "syncIntervalMs" | "syncTimeoutMs" | "silenceTimeoutMs">;

/** AppleMIDI timestamps are in 100 µs units. */
const now100us = (): bigint => BigInt(Math.round(performance.now() * 10));

export class RtpMidiSession extends EventEmitter {
  readonly ssrc = randomInt(1, 0xffffffff);
  private control!: Socket;
  private data!: Socket;
  private peers = new Map<number, Peer>();
  /** Per peer: when it was last heard, and whether this session invited it (then this one runs the clock exchanges). */
  private readonly life = new Map<number, { heard: number; invited: boolean }>();
  private syncTimer: NodeJS.Timeout | undefined;
  private sequence = randomInt(0, 0xffff);
  private lastError: string | undefined;
  private pendingInvites = new Map<number, { resolve: (p: Peer) => void; reject: (e: Error) => void; stage: "control" | "data"; address: string; port: number }>();

  constructor(private readonly options: RtpSessionOptions) {
    super();
  }

  async start(): Promise<number> {
    const host = this.options.host ?? "0.0.0.0";
    // A kernel-assigned control port can have an occupied neighbour. Keep it
    // bound while claiming the data port, and try a fresh pair on collision.
    for (let attempt = 1; ; attempt++) {
      this.control = createSocket("udp4");
      this.data = createSocket("udp4");
      this.control.on("message", (msg, rinfo) => this.onControl(msg, rinfo.address, rinfo.port, "control"));
      this.data.on("message", (msg, rinfo) => this.onData(msg, rinfo.address, rinfo.port));
      try {
        // rejects when the port is taken (on a Mac, the system's network MIDI session holds 5004)
        await bindUdp(this.control, this.options.port, host);
        this.watchErrors(this.control); // once bound: a taken port is the caller's to say
        const port = this.control.address().port;
        if (port === 65535 && this.options.port === 0 && attempt < 10) {
          this.control.close();
          this.data.close();
          continue;
        }
        await bindUdp(this.data, port + 1, host);
        this.watchErrors(this.data);
        this.syncTimer = setInterval(() => this.checkPeers(), this.options.syncIntervalMs ?? 10_000);
        this.syncTimer.unref();
        return port;
      } catch (err) {
        this.control.close();
        this.data.close();
        if (this.options.port !== 0 || attempt === 10 || (err as NodeJS.ErrnoException).code !== "EADDRINUSE") throw err;
      }
    }
  }

  /**
   * A socket error nobody listens to would stop the process (a send to a peer the network lost, say): said instead,
   * once while it repeats. Not re-emitted as the session's « error », which would stop it just the same.
   */
  private watchErrors(socket: Socket): void {
    socket.on("error", (err) => {
      if (err.message === this.lastError) return;
      this.lastError = err.message;
      console.warn("RTP-MIDI socket error:", err.message);
    });
  }

  /**
   * A machine asleep, crashed or unplugged says no BY: a peer silent too long is let go, as if it had said it. Those this
   * session invited are asked for their clock, which any live one answers.
   */
  private checkPeers(): void {
    const now = performance.now();
    for (const peer of [...this.peers.values()]) {
      const life = this.life.get(peer.ssrc);
      if (!life) continue;
      const limit = life.invited ? (this.options.syncTimeoutMs ?? 30_000) : (this.options.silenceTimeoutMs ?? 90_000);
      if (now - life.heard > limit) this.bye(peer.ssrc);
      else if (life.invited) this.data.send(encodeControl({ command: "CK", ssrc: this.ssrc, count: 0, timestamps: [now100us(), 0n, 0n] }), peer.dataPort, peer.address);
    }
  }

  private heard(ssrc: number): void {
    const life = this.life.get(ssrc);
    if (life) life.heard = performance.now();
  }

  /** A machine that restarted comes back under another SSRC: its former entry goes. */
  private dropStale(address: string, controlPort: number, ssrc: number): void {
    for (const peer of [...this.peers.values()]) {
      if (peer.ssrc === ssrc || peer.address !== address || peer.controlPort !== controlPort) continue;
      this.peers.delete(peer.ssrc);
      this.life.delete(peer.ssrc);
      this.emit("peerLeft", peer);
    }
  }

  /**
   * Ends every peer's session (BY) and closes. The socket closes only once each BY has left (closing right after `send`
   * loses it): resolved then, the ports free again.
   */
  async stop(): Promise<void> {
    if (this.syncTimer) clearInterval(this.syncTimer);
    const { control, data } = this;
    // nothing is heard any more while the BY leave: an invitation must not bring a peer back
    control.removeAllListeners("message");
    data.removeAllListeners("message");
    const by = encodeControl({ command: "BY", version: PROTOCOL_VERSION, token: 0, ssrc: this.ssrc, name: "" });
    const said = [...this.peers.values()].map(
      (peer) => new Promise<void>((sent) => control.send(by, peer.controlPort, peer.address, () => sent())),
    );
    this.peers.clear();
    this.life.clear();
    data.close();
    await Promise.all(said);
    await new Promise<void>((closed) => control.close(closed));
  }

  listPeers(): Peer[] {
    return [...this.peers.values()];
  }

  /** Ends the session with one peer (BY), as stop() does with all of them. */
  bye(ssrc: number): void {
    const peer = this.peers.get(ssrc);
    if (!peer) return;
    this.control.send(encodeControl({ command: "BY", version: PROTOCOL_VERSION, token: 0, ssrc: this.ssrc, name: "" }), peer.controlPort, peer.address);
    this.peers.delete(ssrc);
    this.life.delete(ssrc);
    this.emit("peerLeft", peer);
  }

  /** Invites a remote session (control port). Resolves once both ports accepted and CK ran. */
  invite(address: string, controlPort: number, timeoutMs = 3000): Promise<Peer> {
    const token = randomInt(1, 0xffffffff);
    return new Promise<Peer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingInvites.delete(token);
        reject(new Error(`no answer from ${address}:${controlPort}`));
      }, timeoutMs);
      this.pendingInvites.set(token, {
        resolve: (p) => {
          clearTimeout(timer);
          resolve(p);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
        stage: "control",
        address,
        port: controlPort,
      });
      this.control.send(encodeControl({ command: "IN", version: PROTOCOL_VERSION, token, ssrc: this.ssrc, name: this.options.name }), controlPort, address);
    });
  }

  send(messages: number[][]): void {
    if (this.peers.size === 0 || messages.length === 0) return;
    const timestamp = Number(now100us() & 0xffffffffn);
    for (const batch of rtpMidiBatches(messages)) {
      this.sequence = (this.sequence + 1) & 0xffff;
      const packet = encodeRtpMidi({ sequence: this.sequence, timestamp, ssrc: this.ssrc, messages: batch });
      for (const peer of this.peers.values()) this.data.send(packet, peer.dataPort, peer.address);
    }
  }

  private onControl(msg: Buffer, address: string, port: number, via: "control" | "data"): void {
    const p = decodeControl(msg);
    if (!p) return;
    const sock = via === "control" ? this.control : this.data;
    switch (p.command) {
      case "IN": {
        // Responder: accept on the port the invitation came to.
        sock.send(encodeControl({ command: "OK", version: PROTOCOL_VERSION, token: p.token, ssrc: this.ssrc, name: this.options.name }), port, address);
        if (via === "control") this.dropStale(address, port, p.ssrc);
        const existing = this.peers.get(p.ssrc);
        this.life.set(p.ssrc, { heard: performance.now(), invited: this.life.get(p.ssrc)?.invited ?? false });
        const peer: Peer = existing ?? { name: p.name, address, controlPort: port, dataPort: port + 1, ssrc: p.ssrc };
        if (via === "control") peer.controlPort = port;
        else peer.dataPort = port;
        this.peers.set(p.ssrc, peer);
        if (via === "data") this.emit("peer", peer);
        return;
      }
      case "OK": {
        const pending = this.pendingInvites.get(p.token);
        if (!pending) return;
        if (pending.stage === "control") {
          pending.stage = "data";
          this.data.send(encodeControl({ command: "IN", version: PROTOCOL_VERSION, token: p.token, ssrc: this.ssrc, name: this.options.name }), pending.port + 1, pending.address);
          return;
        }
        this.pendingInvites.delete(p.token);
        const peer: Peer = { name: p.name, address: pending.address, controlPort: pending.port, dataPort: pending.port + 1, ssrc: p.ssrc };
        this.dropStale(peer.address, peer.controlPort, p.ssrc);
        this.peers.set(p.ssrc, peer);
        this.life.set(p.ssrc, { heard: performance.now(), invited: true });
        this.data.send(encodeControl({ command: "CK", ssrc: this.ssrc, count: 0, timestamps: [now100us(), 0n, 0n] }), peer.dataPort, peer.address);
        pending.resolve(peer);
        this.emit("peer", peer);
        return;
      }
      case "NO": {
        const pending = this.pendingInvites.get(p.token);
        this.pendingInvites.delete(p.token);
        pending?.reject(new Error(`invitation refused by ${address}`));
        return;
      }
      case "BY": {
        const peer = this.peers.get(p.ssrc);
        this.peers.delete(p.ssrc);
        this.life.delete(p.ssrc);
        if (peer) this.emit("peerLeft", peer);
        return;
      }
      case "CK": {
        this.heard(p.ssrc);
        const [t1, t2] = p.timestamps;
        if (p.count === 0) {
          this.data.send(encodeControl({ command: "CK", ssrc: this.ssrc, count: 1, timestamps: [t1, now100us(), 0n] }), port, address);
        } else if (p.count === 1) {
          const t3 = now100us();
          this.data.send(encodeControl({ command: "CK", ssrc: this.ssrc, count: 2, timestamps: [t1, t2, t3] }), port, address);
          this.emit("clockSync", { latencyMs: Number(t3 - t1) / 20 });
        }
        return;
      }
      default:
        return;
    }
  }

  private onData(msg: Buffer, address: string, port: number): void {
    if (isControlPacket(msg)) {
      this.onControl(msg, address, port, "data");
      return;
    }
    const packet = decodeRtpMidi(msg);
    if (!packet || !this.peers.has(packet.ssrc)) return;
    this.heard(packet.ssrc);
    for (const m of packet.messages) this.emit("midi", m, packet.ssrc);
  }
}
