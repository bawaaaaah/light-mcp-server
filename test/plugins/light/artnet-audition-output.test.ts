import { expect } from "chai";
import { setImmediate as settle } from "node:timers/promises";
import { MemorySocket } from "./memory-artnet-socket.js";
import { DmxEngine, type GuardedDelivery } from "../../../src/plugins/light/engine/dmx-engine.js";
import { DmxAudition, type AuditionPlan } from "../../../src/plugins/light/engine/dmx-audition.js";
import { decodeDmx, ARTNET_PORT } from "../../../src/plugins/light/output/artnet.js";
import type { ArtNetDatagramSocket } from "../../../src/plugins/light/output/artnet-audition.js";
import { OutputRouter, type OutputConfig, type UniverseRoute } from "../../../src/plugins/light/output/output-router.js";
import { FakeClock } from "./ticker-clock.js";

const first = "127.0.0.2";
const second = "127.0.0.3";
const local = { address: "127.0.0.1", netmask: "255.255.255.0" };
const routes = (): UniverseRoute[] => [{ universe: 1, artnet: { send: "nodes", portAddress: 2, targets: [first, second, first] } }];
const bytes = (n: number) => Uint8Array.from({ length: 512 }, () => n);


function rig(config: OutputConfig = { routes: routes() }) {
  const clock = new FakeClock();
  const memory = new MemorySocket();
  const binding: { socket?: ArtNetDatagramSocket; subnets: typeof local[] } = { socket: memory, subnets: [local] };
  const router = new OutputRouter({ bindAddress: local.address, ...config }, undefined, () => clock.now(), () => binding.subnets, () => binding.socket);
  const audition = new DmxAudition(clock, () => engine.requestFrame());
  const engine = new DmxEngine(2, { clock, rateHz: 20 }, audition);
  const sink = router.auditionOutput(engine);
  engine.setOutputSink(sink);
  engine.setRenderer((buffers, apply) => { buffers[0]![0] = 10; buffers[1]![0] = 30; apply?.(); });
  engine.setGuard(() => {});
  const expected = (current: () => boolean = () => true): GuardedDelivery => ({
    phase: "audition", universe: 1, route: sink.routeFor(1)!, current,
  });
  const arm = () => {
    const target = (): AuditionPlan => ({ universe: 1, channel: 1, value: 77, fixture: "lamp", route: sink.routeFor(1)!, revision: "qxf" });
    const token = audition.prepare("operator", target).token;
    const key = target().route;
    audition.start("operator", token, true, target, () => key === sink.routeFor(1));
    clock.advance(4);
  };
  return { clock, router, engine, audition, sink, memory, binding, expected, arm };
}

describe("Art-Net unicast bounded audition (in-memory datagrams only)", () => {
  it("requires explicit, unambiguous unicast for every configured route and excludes ArtSync", () => {
    const base = routes()[0]!.artnet!;
    const configs: OutputConfig[] = [
      { routes: [] }, { routes: routes(), artSync: true }, { routes: routes(), standby: true },
      { routes: routes(), bindAddress: "0.0.0.0" },
      ...(["auto", "broadcast", undefined] as const).map(send => ({ routes: [{ universe: 1, artnet: { ...base, send } }] })),
      ...[[], ["localhost"], ["0.0.0.0"], ["224.0.0.1"], ["255.255.255.255"], ["127.0.0.255"], ["127.0.0.0"], ["192.0.2.127"]]
        .map(targets => ({ routes: [{ universe: 1, artnet: { ...base, targets } }] })),
      { routes: [...routes(), ...routes()] }, { routes: [...routes(), { universe: 2, artnet: { ...base } }] },
      { routes: [{ universe: 1, artnet: base, sacn: { universe: 1 } }] },
      { routes: [...routes(), { universe: 2, usb: { path: "memory", kind: "pro" } }] },
    ];
    for (const config of configs) {
      const { sink, memory } = rig(config);
      expect(sink.routeFor(1), JSON.stringify(config)).to.be.undefined;
      expect(memory.writes).to.be.empty;
    }
  });

  it("correlates successful full UDP callbacks from every distinct reviewed host and shares the standard sequence and keepalive", async () => {
    const { sink, memory, expected } = rig();
    sink.send([bytes(10)], 0);
    sink.send([bytes(10)], 4);
    expect(memory.writes).to.have.length(2);
    const consent = expected();
    let received = false;
    const ack = sink.sendGuarded(bytes(10), 6, consent).then(result => { received = result === consent; });
    const [a, b] = memory.writes.slice(2);
    expect([a!.host, b!.host]).to.deep.equal([first, second]);
    expect(a!.port).to.equal(ARTNET_PORT);
    expect(decodeDmx(a!.packet)).to.include({ sequence: 2, portAddress: 2 });
    b!.finish();
    b!.finish();
    await Promise.resolve();
    expect(received).to.equal(false);
    a!.finish();
    await ack;
    expect(received).to.equal(true);
    sink.send([bytes(10)], 1005);
    expect(memory.writes).to.have.length(4);
    sink.send([bytes(10)], 1006);
    expect(decodeDmx(memory.writes[4]!.packet)).to.include({ sequence: 3 });
  });

  it("keeps routes immutable across externally held config, socket loss and interface changes", async () => {
    const source = routes();
    const { router, binding, sink, memory, expected } = rig({ routes: source });
    const initial = expected();
    source[0]!.artnet!.targets!.length = 0;
    expect(sink.routeFor(1)).to.equal(initial.route);
    binding.subnets = [];
    expect(sink.routeFor(1)).to.be.undefined;
    binding.subnets = [local];
    const restored = sink.routeFor(1);
    expect(restored).to.be.a("string").and.not.equal(initial.route);
    delete binding.socket;
    expect(sink.routeFor(1)).to.be.undefined;
    binding.socket = memory;
    expect(sink.routeFor(1)).not.to.equal(restored);
    expect(await sink.sendGuarded(bytes(77), 10, initial)).to.be.undefined;
    expect(memory.writes).to.be.empty;
    expect(() => router.setConfig({ routes: [] })).to.throw("restoration");
  });

  it("distinguishes a directed broadcast under /25 from a .255 host under /16", () => {
    const testRoute = (host: string) => [{ universe: 1, artnet: { portAddress: 1, send: "nodes", targets: [host] } }] satisfies UniverseRoute[];
    const narrow = rig({ routes: testRoute("127.0.0.127") });
    narrow.binding.subnets = [{ ...local, netmask: "255.255.255.128" }];
    expect(narrow.sink.routeFor(1)).to.be.undefined;
    const wide = rig({ routes: testRoute("127.0.0.255") });
    wide.binding.subnets = [{ ...local, netmask: "255.255.0.0" }];
    expect(wide.sink.routeFor(1)).to.be.a("string");
  });

  it("invalidates a cached route on overlapping interfaces, including another interface’s broadcast and network number", () => {
    const wider = { ...local, netmask: "255.255.0.0" };
    const narrower = { address: "127.0.0.130", netmask: "255.255.255.128" };
    for (const host of ["127.0.0.255", "127.0.0.128", "127.0.0.145"]) {
      const { sink, binding } = rig({ routes: [{ universe: 1, artnet: { portAddress: 2, send: "nodes", targets: [host] } }] });
      binding.subnets = [wider];
      const firstKey = sink.routeFor(1);
      expect(firstKey).to.be.a("string");
      binding.subnets.push(narrower);
      expect(sink.routeFor(1)).to.be.undefined;
      binding.subnets.pop();
      expect(sink.routeFor(1)).to.be.a("string").and.not.equal(firstKey);
    }
  });

  it("keeps a plain socket available only for ordinary output", async () => {
    const { sink, binding, memory, expected } = rig();
    const consent = expected();
    binding.socket = { address: () => memory.address(), send: (p, port, host, done) => memory.send(p, port, host, done) };
    expect(sink.routeFor(1)).to.be.undefined;
    expect(await sink.sendGuarded(bytes(77), 0, consent)).to.be.undefined;
    expect(() => sink.sendUniverse(1, bytes(66), 0, () => true)).to.throw();
    expect(memory.writes).to.be.empty;
    sink.send([bytes(10)], 1);
    expect(memory.values()).to.deep.equal([10, 10]);
  });

  it("reports a failed host promptly even when another callback never comes", async () => {
    const { sink, memory, expected, router } = rig();
    const ack = sink.sendGuarded(bytes(77), 0, expected());
    memory.writes[1]!.finish(new Error("local write failed"));
    expect(await ack).to.be.undefined;
    expect(router.stats.errors).to.equal(1);
  });

  it("discards callbacks after router shutdown or a failing safety recheck", async () => {
    for (const reason of ["shutdown", "guard"] as const) {
      const { sink, memory, expected, router } = rig();
      let broken = false;
      const ack = sink.sendGuarded(bytes(77), 0, expected(() => {
        if (broken) throw new Error("guard unavailable");
        return true;
      }));
      if (reason === "shutdown") {
        router.stop();
        expect(sink.routeFor(1)).to.be.undefined;
      } else broken = true;
      memory.writes[0]!.finish();
      expect(await ack).to.be.undefined;
      memory.writes[1]!.finish();
    }
  });

  it("shares a node across distinct addresses with independent sequences and ordinary sibling keepalive", async () => {
    const sameNode: UniverseRoute[] = [2, 3].map((portAddress, i) => ({ universe: i + 1, artnet: { send: "nodes", portAddress, targets: [first] } }));
    const { sink, memory, expected } = rig({ routes: sameNode });
    const ordinary = [bytes(10), bytes(30)];
    sink.send(ordinary, 0);
    sink.sendUniverse(2, ordinary[1]!, 4, () => true);
    const candidate = expected();
    const received = sink.sendGuarded(bytes(77), 4, candidate);
    memory.writes.at(-1)!.finish();
    expect(await received).to.equal(candidate);
    sink.sendUniverse(2, bytes(40), 50, () => true);
    sink.sendUniverse(2, bytes(40), 1049, () => true);
    sink.sendUniverse(2, bytes(40), 1050, () => true);
    const streams = memory.writes.map(w => decodeDmx(w.packet)!);
    expect(streams.filter(p => p.portAddress === 2).map(p => [p.sequence, p.data[0]])).to.deep.equal([[1, 10], [2, 77]]);
    expect(streams.filter(p => p.portAddress === 3).map(p => [p.sequence, p.data[0]])).to.deep.equal([[1, 30], [2, 40], [3, 40]]);
  });

  it("withholds a receipt on error, truncation, lost socket or changed socket", async () => {
    for (const reason of ["error", "short", "lost", "changed"] as const) {
      const { sink, memory, binding, expected } = rig();
      const ack = sink.sendGuarded(bytes(77), 0, expected());
      memory.writes[0]!.finish();
      if (reason === "changed") binding.socket = new MemorySocket();
      if (reason === "lost") delete binding.socket;
      memory.writes[1]!.finish(reason === "error" ? new Error("memory error") : undefined, reason === "short" ? 10 : undefined);
      expect(await ack).to.be.undefined;
    }
  });

  it("rechecks consent before every host, including synchronous cancellation during the first handoff", async () => {
    const { sink, memory, expected } = rig();
    let current = true;
    memory.submitted = () => { current = false; };
    const response = await sink.sendGuarded(bytes(77), 1, expected(() => current));
    expect(response).to.be.undefined;
    expect(memory.writes.map(w => w.host)).to.deep.equal([first]);
    memory.writes[0]!.finish();
  });

  it("keeps the original destinations until an ordinary guarded return succeeds, then changes route exactly once", async () => {
    const { engine, clock, memory, router, sink, arm } = rig();
    engine.start();
    clock.advance(0);
    const reviewed = sink.routeFor(1);
    arm();
    expect(memory.values()).to.deep.equal([10, 10, 77, 77]);
    const revised = [{ universe: 1, artnet: { send: "nodes", portAddress: 7, targets: [second] } }] satisfies UniverseRoute[];
    expect(() => router.setRoutes(revised)).to.throw("restoration");
    const external = router.getConfig();
    external.routes.length = 0;
    expect(sink.routeFor(1)).to.equal(reviewed);
    const change = sink.reconfigure(() => { router.setRoutes(revised); });
    expect(memory.values()).to.deep.equal([10, 10, 77, 77, 10, 10]);
    memory.writes[4]!.finish();
    expect(sink.routeFor(1)).to.equal(reviewed);
    memory.writes[5]!.finish();
    expect(await change).to.equal("restored");
    expect(sink.routeFor(1)).not.to.equal(reviewed);
    memory.writes[2]!.finish(); memory.writes[3]!.finish();
    clock.advance(50);
    expect(memory.writes.at(-1)!.host).to.equal(second);
    expect(decodeDmx(memory.writes.at(-1)!.packet)).to.include({ portAddress: 7 });
    expect(engine.output.get(1)[0]).to.equal(10);
    expect(await engine.stop()).to.equal("stopped");
  });

  it("refuses queued conflicting changes and leaves the configuration untouched on restoration timeout", async () => {
    const { engine, clock, router, sink, arm } = rig();
    const a = sink.reconfigure(() => { router.setRoutes(routes()); });
    const b = sink.reconfigure(() => { router.setConfig({ routes: [] }); }).then(() => "applied", () => "changed");
    expect(await a).to.equal("restored");
    expect(await b).to.equal("changed");
    engine.start(); clock.advance(0); arm();
    const initial = sink.routeFor(1);
    const failed = sink.reconfigure(() => { router.setRoutes([]); });
    clock.advance(250);
    expect(await failed).to.equal("restoration-failed");
    expect(sink.routeFor(1)).to.equal(initial);
  });

  it("publishes the guarded blackout and consumes the previous datagram callbacks", async () => {
    const { engine, clock, memory, arm } = rig();
    engine.start(); clock.advance(0); arm();
    engine.setBlackout(true);
    const stop = engine.stop();
    expect(memory.values()).to.deep.equal([10, 10, 77, 77, 0, 0]);
    memory.writes[2]!.finish(); memory.writes[3]!.finish();
    memory.writes[5]!.finish(); memory.writes[4]!.finish();
    expect(await stop).to.equal("stopped");
    expect(engine.output.get(1)[0]).to.equal(0);
  });

  it("does not submit the remaining candidate to a second host after a reentrant emergency standby", async () => {
    const { router, sink, memory, expected } = rig();
    memory.submitted = () => {
      delete memory.submitted;
      router.setStandby(true);
    };
    expect(await sink.sendGuarded(bytes(77), 4, expected())).to.be.undefined;
    expect(memory.values()).to.deep.equal([77, 0, 0, 0, 0, 0, 0]);
    expect(memory.writes.filter(w => w.host === second).every(w => decodeDmx(w.packet)!.data[0] === 0)).to.equal(true);
    memory.writes[0]!.finish();
  });

  it("restores only the original universe on resume, even while a sibling changes and standby is reasserted", async () => {
    const sibling = { universe: 2, artnet: { send: "nodes", portAddress: 8, targets: [second] } } satisfies UniverseRoute;
    const { engine, clock, memory, sink, router, arm } = rig({ routes: [...routes(), sibling] });
    engine.start(); clock.advance(0); arm();
    router.setStandby(true);
    engine.park(2, 1, 55);
    const initial = memory.writes.length;
    clock.advance(300);
    await settle();
    expect(memory.writes.length).to.equal(initial);
    const resume = () => sink.reconfigure(() => { router.setStandby(false); }, "resume");
    const interrupted = resume().then(() => "resumed", () => "cancelled");
    const attempts = memory.writes.slice(initial);
    expect(attempts.map(w => decodeDmx(w.packet)!.data[0])).to.deep.equal([10, 10]);
    router.setStandby(true);
    attempts.forEach(w => w.finish());
    clock.advance(250);
    await interrupted;
    expect(router.isStandby()).to.equal(true);
    const retry = resume();
    const restoring = memory.writes.slice(-2);
    const whileMuted = memory.writes.slice(initial);
    expect(whileMuted.every(w => decodeDmx(w.packet)!.portAddress === 2)).to.equal(true);
    expect(whileMuted.map(w => decodeDmx(w.packet)!.data[0])).not.to.include(77);
    restoring.forEach(w => w.finish());
    expect(await retry).to.equal("restored");
    clock.advance(50);
    const last = decodeDmx(memory.writes.at(-1)!.packet)!;
    expect(last.portAddress).to.equal(8);
    expect(last.data[0]).to.equal(55);
    expect(await engine.stop()).to.equal("stopped");
  });

  it("emergency standby publishes the existing zero release, revokes outstanding callbacks and keeps a failed change unapplied", async () => {
    const { engine, clock, memory, sink, router, arm } = rig();
    engine.start();
    clock.advance(0);
    arm();
    router.setStandby(true);
    expect(sink.routeFor(1)).to.be.undefined;
    expect(memory.values().slice(-6)).to.deep.equal([0, 0, 0, 0, 0, 0]);
    memory.writes[2]!.finish(); memory.writes[3]!.finish();
    let changed = false;
    const barrier = sink.reconfigure(() => { changed = true; });
    const stop = engine.stop();
    const count = memory.writes.length;
    clock.advance(250);
    expect(await barrier.catch(() => "stopping")).to.equal("stopping");
    expect(await stop).to.equal("restoration-failed");
    expect(changed).to.equal(false);
    expect(memory.writes).to.have.length(count);
  });
});
