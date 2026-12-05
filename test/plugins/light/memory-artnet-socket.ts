import type { AddressInfo } from "node:net";
import { decodeDmx } from "../../../src/plugins/light/output/artnet.js";
import type { ArtNetDatagramSocket } from "../../../src/plugins/light/output/artnet-audition.js";

export class MemorySocket implements ArtNetDatagramSocket {
  readonly writes: { host: string; port: number; packet: Buffer; finish: (err?: Error, n?: number) => void }[] = [];
  submitted?: () => void;
  address(): AddressInfo { return { address: "127.0.0.1", family: "IPv4", port: 22222 }; }
  send(packet: Buffer, port: number, host: string, done: (err: Error | null, bytes: number) => void): void {
    this.writes.push({ host, port, packet, finish: (err, n = packet.length) => done(err ?? null, n) });
    this.submitted?.();
  }
  canSendCurrent(): boolean { return true; }
  sendCurrent(packet: Buffer, port: number, host: string, current: () => boolean, done: (err: Error | null, bytes: number) => void): boolean {
    if (!current()) return false;
    this.send(packet, port, host, done);
    return true;
  }
  values(): number[] { return this.writes.map(w => decodeDmx(w.packet)!.data[0]!); }
}
