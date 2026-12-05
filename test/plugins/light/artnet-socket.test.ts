import { expect } from "chai";
import { Socket, type SocketOptions } from "node:dgram";
import type { AddressInfo } from "node:net";
import { ArtNetSocketOutput } from "../../../src/plugins/light/output/artnet-socket.js";
import { OutputRouter } from "../../../src/plugins/light/output/output-router.js";

type Lookup = NonNullable<SocketOptions["lookup"]>;
const host = "127.0.0.2";
const port = 6454;
const local = { address: "127.0.0.1", netmask: "255.255.255.0" };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

/** Exercise this Node version's actual Socket.prototype.send, replacing only its native state with
 * memory. No native Socket is constructed, bound or opened. Unknown state layouts fail the test. */
function memoryDgram() {
  const packets: { byte: number; ip: string; atGuard: boolean }[] = [];
  const ordinary: string[] = [];
  let allowed = true;
  let defer = false;
  let beforeLookup: (() => void) | undefined;
  const output = new ArtNetSocketOutput(lookup => {
    const handle = {
      getsockname(address: AddressInfo) { Object.assign(address, { family: "IPv4", address: local.address, port }); return 0; },
      lookup(name: string, cb: Parameters<Lookup>[2]) {
        beforeLookup?.();
        if (defer) process.nextTick(() => lookup(name, { family: 4 }, cb));
        else lookup(name, { family: 4 }, cb);
      },
      send(_req: unknown, list: readonly Buffer[], _len: number, _port: number, ip: string) {
        packets.push({ byte: list[0]!.at(-1)!, ip, atGuard: allowed });
        return list[0]!.length + 1;
      },
    };
    const state = { bindState: 2, connectState: 0, handle };
    const socket: unknown = Object.create(Socket.prototype);
    if (!(socket instanceof Socket)) throw new Error("Unexpected dgram prototype");
    return new Proxy(socket, { get(target, key, receiver): unknown {
      if (typeof key === "symbol" && key.description === "state symbol") return state;
      const property: unknown = Reflect.get(target, key, receiver);
      return property;
    } });
  }, (name, _options, done) => {
    ordinary.push(name);
    process.nextTick(done, null, host, 4);
  });
  const router = new OutputRouter({ bindAddress: local.address, routes: [
    { universe: 1, artnet: { send: "nodes", portAddress: 1, targets: [host] } },
    { universe: 2, artnet: { send: "nodes", portAddress: 2, targets: [host] } },
  ] }, undefined, () => 0, () => [local], () => output);
  const sink = router.auditionOutput({ cancelAndRestore: async () => "restored" });
  return { output, router, sink, packets, ordinary, current: () => allowed, revoke: () => { allowed = false; },
    defer: () => { defer = true; }, beforeLookup: (fn: () => void) => { beforeLookup = fn; } };
}
const data = (byte: number) => new Uint8Array(512).fill(byte);

describe("Art-Net local submission on Node's dgram send with a memory handle", () => {
  it("enters the native send while current and rejects the later receipt after same-turn revocation", async () => {
    const r = memoryDgram();
    const expected = { universe: 1, route: r.sink.routeFor(1)!, phase: "audition", current: r.current } as const;
    const received = r.sink.sendGuarded(data(77), 0, expected);
    expect(r.packets).to.deep.equal([{ byte: 77, ip: host, atGuard: true }]);
    r.revoke();
    expect(await received).to.be.undefined;
    expect(r.packets).to.have.length(1);
    expect(r.ordinary).to.be.empty;
  });

  for (const phase of ["audition", "restore", "sibling"] as const) {
    it(`checks ${phase} safety inside the lookup immediately before native submission`, async () => {
      const r = memoryDgram();
      const route = r.sink.routeFor(1)!;
      r.beforeLookup(r.revoke);
      if (phase === "sibling") {
        expect(() => r.sink.sendUniverse(2, data(77), 0, r.current)).to.throw();
      } else expect(await r.sink.sendGuarded(data(77), 0, { universe: 1, route, phase, current: r.current })).to.be.undefined;
      await tick();
      expect(r.packets).to.be.empty;
      expect(r.ordinary).to.be.empty;
    });
  }

  it("rejects a deferred lookup for both guarded and sibling datagrams without resolving their expired names", async () => {
    const r = memoryDgram();
    const route = r.sink.routeFor(1)!;
    r.defer();
    const received = r.sink.sendGuarded(data(77), 0, { universe: 1, route, phase: "audition", current: r.current });
    expect(() => r.sink.sendUniverse(2, data(66), 0, r.current)).to.throw();
    r.revoke();
    expect(await received).to.be.undefined;
    await tick();
    expect(r.packets).to.be.empty;
    expect(r.ordinary).to.be.empty;
  });

  it("preserves ordinary lookup and ordering on the same socket before admitting guarded and sibling writes", async () => {
    const r = memoryDgram();
    const initial = r.sink.routeFor(1);
    const ordinary = new Promise<void>((resolve, reject) => {
      r.output.send(Buffer.from([10]), port, "desk.example", err => err ? reject(err) : resolve());
    });
    expect(r.ordinary).to.deep.equal(["desk.example"]);
    expect(r.sink.routeFor(1)).to.be.undefined;
    expect(r.packets).to.be.empty;
    await ordinary;
    const route = r.sink.routeFor(1)!;
    expect(route).to.equal(initial);
    const expected = { universe: 1, route, phase: "audition", current: r.current } as const;
    const ack = r.sink.sendGuarded(data(77), 0, expected);
    r.sink.sendUniverse(2, data(66), 0, r.current);
    expect(r.packets.map(p => p.byte)).to.deep.equal([10, 77, 66]);
    expect(await ack).to.equal(expected);
    expect(r.ordinary).to.deep.equal(["desk.example"]);
  });
});
