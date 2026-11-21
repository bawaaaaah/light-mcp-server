import { randomUUID } from "node:crypto";
import { lookup } from "node:dns";
import type { Socket, SocketOptions } from "node:dgram";
import { isIPv4, type AddressInfo } from "node:net";
import type { ArtNetDatagramSocket } from "./artnet-audition.js";

type Lookup = NonNullable<SocketOptions["lookup"]>;
type SendCallback = (err: Error | null, bytes: number) => void;

/** The same bound socket serves ordinary traffic and protected submissions. Node normally
 * resolves even numeric IPs on a later tick. For a protected datagram its public lookup hook
 * checks the permit and enters Node's UDP send continuation in the same stack. */
export class ArtNetSocketOutput implements ArtNetDatagramSocket {
  readonly socket: Socket;
  private readonly suffix = "." + randomUUID() + ".invalid";
  private sequence = 0;
  private ordinaryPending = 0;
  private active?: { name: string; host: string; current: () => boolean; entered: boolean; handedOff: boolean };

  constructor(create: (resolve: Lookup) => Socket, ordinaryLookup: Lookup = lookup) {
    this.socket = create((name, options, done) => {
      if (!name.endsWith(this.suffix)) { ordinaryLookup(name, options, done); return; }
      const permit = this.active;
      if (!permit || permit.name !== name || permit.entered) {
        done(new Error("Expired Art-Net submission"), "", 4);
        return;
      }
      permit.entered = true;
      if (!permit.current() || this.ordinaryPending) {
        done(new Error("Expired Art-Net submission"), "", 4);
        return;
      }
      permit.handedOff = true;
      done(null, permit.host, 4);
    });
  }

  address(): AddressInfo { return this.socket.address(); }
  canSendCurrent(): boolean { return this.ordinaryPending === 0; }

  send(packet: Buffer, port: number, host: string, done: SendCallback): void {
    this.ordinaryPending++;
    try {
      this.socket.send(packet, port, host, (err, bytes) => {
        this.ordinaryPending--;
        done(err, bytes);
      });
    } catch (err) {
      this.ordinaryPending--;
      throw err;
    }
  }

  sendCurrent(packet: Buffer, port: number, host: string, current: () => boolean, done: SendCallback): boolean {
    if (!this.canSendCurrent() || this.active || !isIPv4(host)) return false;
    const name = ++this.sequence + this.suffix;
    const permit = { name, host, current, entered: false, handedOff: false };
    this.active = permit;
    try {
      // A deferred lookup can only see an expired, unique name. It never falls through to DNS.
      this.socket.send(packet, port, name, done);
      return permit.handedOff;
    } finally {
      this.active = undefined;
    }
  }
}
