import { expect } from "chai";
import { createSocket, type Socket } from "node:dgram";
import { decodeControl, decodeRtpMidi, encodeControl, encodeRtpMidi, rtpMidiBatches } from "../../../src/plugins/light/midi/rtp/applemidi.js";
import { RtpMidiSession } from "../../../src/plugins/light/midi/rtp/session.js";

describe("AppleMIDI codec", () => {
  it("round-trips an invitation", () => {
    const buf = encodeControl({ command: "IN", version: 2, token: 0xdeadbeef, ssrc: 42, name: "Régie" });
    expect(buf.subarray(0, 4).toString("hex")).to.equal("ffff494e");
    expect(decodeControl(buf)).to.deep.equal({ command: "IN", version: 2, token: 0xdeadbeef, ssrc: 42, name: "Régie" });
  });

  it("round-trips a clock sync", () => {
    const p = { command: "CK" as const, ssrc: 7, count: 1, timestamps: [1n, 2n, 0n] as [bigint, bigint, bigint] };
    expect(decodeControl(encodeControl(p))).to.deep.equal(p);
  });

  it("round-trips an RTP-MIDI command list, short and long headers", () => {
    const short = { sequence: 1, timestamp: 100, ssrc: 9, messages: [[0x90, 36, 100], [0x80, 36, 0]] };
    expect(decodeRtpMidi(encodeRtpMidi(short))).to.deep.equal(short);
    const many = Array.from({ length: 10 }, (_, i) => [0xb0, i, i * 10]);
    const long = { sequence: 2, timestamp: 200, ssrc: 9, messages: many };
    expect(decodeRtpMidi(encodeRtpMidi(long))).to.deep.equal(long);
  });

  it("packetizes 1025 feedback CCs below the UDP budget and decodes every command in order", () => {
    const messages = Array.from({ length: 1025 }, (_, index) => [0xb0 | (index >> 7), index % 128, (index * 5) % 128]);
    const header = { sequence: 1, timestamp: 10, ssrc: 9 };
    expect(() => encodeRtpMidi({ ...header, messages })).to.throw(RangeError);
    const packets = Array.from(rtpMidiBatches(messages), (batch, index) => encodeRtpMidi({
      ...header, sequence: (0xfffe + index) & 0xffff, messages: batch,
    }));
    expect(packets).to.have.length(4);
    const decoded = packets.map((packet) => {
      expect(packet.length).to.be.at.most(1200);
      const decodedPacket = decodeRtpMidi(packet);
      expect(decodedPacket).not.to.be.null;
      return decodedPacket!;
    });
    expect(decoded.map((packet) => packet.sequence)).to.deep.equal([0xfffe, 0xffff, 0, 1]);
    expect(decoded.flatMap((packet) => packet.messages)).to.deep.equal(messages);
  });

  it("decodes running status and a program change", () => {
    // header: Z=0, len=7 → 0x90 36 100, delta 0, (running) 38 90, delta 0, 0xC0 5
    const payload = Buffer.from([0x08, 0x90, 36, 100, 0x00, 38, 90, 0x00, 0xc0]);
    const rtp = Buffer.concat([Buffer.from([0x80, 0x61, 0, 1, 0, 0, 0, 0, 0, 0, 0, 5]), payload, Buffer.from([5])]);
    rtp[12] = 0x09; // length 9
    expect(decodeRtpMidi(rtp)!.messages).to.deep.equal([
      [0x90, 36, 100],
      [0x90, 38, 90],
      [0xc0, 5],
    ]);
  });
});

describe("RTP-MIDI session (loopback)", () => {
  it("invites, syncs clocks and carries MIDI both ways", async () => {
    const a = new RtpMidiSession({ name: "A", port: 0, host: "127.0.0.1" });
    const b = new RtpMidiSession({ name: "B", port: 0, host: "127.0.0.1" });
    await a.start();
    const portB = await b.start(); // the control port the system really gave
    try {
      const synced = new Promise((res) => a.once("clockSync", res));
      const peer = await a.invite("127.0.0.1", portB);
      expect(peer.name).to.equal("B");
      await synced;
      const gotB = new Promise<number[]>((res) => b.once("midi", res));
      a.send([[0x90, 36, 100]]);
      expect(await gotB).to.deep.equal([0x90, 36, 100]);
      const gotA = new Promise<number[]>((res) => a.once("midi", res));
      b.send([[0xb0, 7, 64]]);
      expect(await gotA).to.deep.equal([0xb0, 7, 64]);
    } finally {
      await a.stop();
      await b.stop();
    }
  });

  it("says BY before closing when it stops, and frees its port once stopped", async () => {
    const a = new RtpMidiSession({ name: "A", port: 0, host: "127.0.0.1" });
    const b = new RtpMidiSession({ name: "B", port: 0, host: "127.0.0.1" });
    const portA = await a.start();
    await b.start();
    const again = new RtpMidiSession({ name: "A", port: portA, host: "127.0.0.1" });
    try {
      await b.invite("127.0.0.1", portA);
      let left: string | undefined;
      b.once("peerLeft", (p: { name: string }) => (left = p.name));
      await a.stop();
      await again.start(); // a session restarted at once takes its own port again
      await new Promise((res) => setTimeout(res, 100));
      expect(left).to.equal("A");
    } finally {
      await b.stop();
      await again.stop();
    }
  });

  it("rejects when its port is taken instead of waiting forever", async () => {
    const squatter = createSocket("udp4");
    await new Promise<void>((res) => squatter.bind(0, "127.0.0.1", res));
    const taken = squatter.address().port; // a free port the system gave, now held by the squatter
    const session = new RtpMidiSession({ name: "A", port: taken, host: "127.0.0.1" });
    try {
      let error: Error | undefined;
      await session.start().catch((err: Error) => (error = err));
      expect(error?.message).to.match(/EADDRINUSE/);
    } finally {
      squatter.close();
    }
  });
});

describe("RTP-MIDI session: socket errors", () => {
  type Sockets = { control: Socket; data: Socket };

  it("survives an error on either socket instead of stopping the process", async () => {
    const session = new RtpMidiSession({ name: "A", port: 0, host: "127.0.0.1" });
    await session.start();
    const { control, data } = session as unknown as Sockets;
    const warn = console.warn;
    const said: unknown[][] = [];
    console.warn = (...args: unknown[]) => void said.push(args);
    try {
      expect(() => control.emit("error", new Error("control down"))).not.to.throw();
      expect(() => data.emit("error", new Error("data down"))).not.to.throw();
      expect(said.map((a) => a.join(" ")).join()).to.contain("control down").and.contain("data down");
    } finally {
      console.warn = warn;
      await session.stop();
    }
  });
});
