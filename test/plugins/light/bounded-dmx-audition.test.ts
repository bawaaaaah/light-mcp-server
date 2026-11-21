import { expect } from "chai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { ShowRuntime } from "../../../src/plugins/light/show/runtime.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";
import { DmxAudition, type AuditionPlan } from "../../../src/plugins/light/engine/dmx-audition.js";
import { DmxEngine, type GuardedDelivery } from "../../../src/plugins/light/engine/dmx-engine.js";
import { FakeClock } from "./ticker-clock.js";

describe("single-slot DMX audition (in-memory sink)", () => {
  const plan: AuditionPlan = { fixture: "spot", universe: 1, channel: 2, value: 190, route: "path A", revision: "review A" };
  let clock: FakeClock;
  let engine: DmxEngine;
  let trial: DmxAudition;
  let current: AuditionPlan | undefined;
  let allowed: boolean;
  let show: number;
  let endInGuard: (() => void) | undefined;
  let sent: number[][];
  let renders: number;
  let accept: (delivery: Readonly<GuardedDelivery>) => Readonly<GuardedDelivery> | undefined;
  let beforeSend: (() => void) | undefined;

  beforeEach(() => {
    clock = new FakeClock();
    allowed = true;
    current = plan;
    show = 11;
    renders = 0;
    beforeSend = undefined;
    endInGuard = undefined;
    trial = new DmxAudition(clock, () => engine.requestFrame());
    engine = new DmxEngine(1, { clock, rateHz: 20 }, trial);
    engine.setRenderer((buffers, audition) => {
      renders++;
      buffers[0]![0] = 77;
      buffers[0]![1] = show;
      audition?.();
      buffers[0]![1] = Math.min(150, buffers[0]![1]!); // ordinary rules
    });
    engine.setGuard(buffers => {
      buffers[0]![1] = Math.min(130, buffers[0]![1]!); // locked rules
      endInGuard?.();
    });
    sent = [];
    accept = delivery => delivery.route === "path A" && delivery.universe === 1 ? delivery : undefined;
    const send = (buffers: readonly Uint8Array[]) => { sent.push(Array.from(buffers[0]!.slice(0, 2))); };
    engine.setOutputSink({
      send,
      sendGuarded(buffers, _now, delivery) {
        const receipt = accept(delivery);
        if (receipt === delivery) send(buffers);
        return receipt;
      },
    }, () => beforeSend?.());
    engine.start();
    clock.advance(0);
  });
  afterEach(() => engine.stop());
  const read = () => current;
  const prepare = () => trial.prepare("operator", read);
  const start = (token: string, actor = "operator", confirm = true) => trial.start(actor, token, confirm, read, () => allowed);

  it("requires a fresh single-use confirmation for the same actor, revision, byte and output", () => {
    let token = prepare().token;
    expect(() => start(token, "other")).to.throw();
    expect(() => start(token, "operator", false)).to.throw();
    for (const changed of [{ route: "path B" }, { revision: "review B" }, { fixture: "other" }, { channel: 3 }, { universe: 2 }, { value: 4 }]) {
      token = prepare().token;
      current = { ...plan, ...changed };
      expect(() => start(token)).to.throw();
      current = plan;
    }
    token = prepare().token;
    clock.advance(30_000);
    expect(() => start(token)).to.throw();
    token = prepare().token;
    current = undefined;
    expect(() => start(token)).to.throw();
    expect(() => prepare()).to.throw();
    current = plan;
    token = prepare().token;
    const session = start(token);
    expect(() => start(token)).to.throw();
    expect(() => prepare()).to.throw();
    expect(trial.stop("old-id")).to.equal(false);
    expect(trial.stop(session.id)).to.equal(true);
    expect(() => start(token)).to.throw();
    expect(sent.flat()).not.to.include(130);
  });

  it("invalidates prepare and start when a safety transition occurs inside their synchronous rechecks", () => {
    expect(() => trial.prepare("operator", () => { trial.cancel(); return plan; })).to.throw();
    for (const stage of ["read", "eligible"] as const) {
      const { token } = prepare();
      expect(() => trial.start("operator", token, true, () => {
        if (stage === "read") trial.cancelSlot(1, 2);
        return plan;
      }, () => {
        if (stage === "eligible") trial.cancel();
        return true;
      })).to.throw();
      expect(() => start(token)).to.throw();
      expect(trial.current()).to.equal(undefined);
    }
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([77, 11]);
  });

  it("rechecks consent after pre-send work and never exposes a cancelled candidate to the sink", () => {
    const { id } = start(prepare().token);
    beforeSend = () => { trial.stop(id); };
    const count = sent.length;
    clock.advance(4);
    expect(sent).to.have.length(count);
    expect(engine.output.get(1)[1]).to.equal(11);
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([77, 11]);
  });

  it("isolates post-send observers and stops notifying them of a candidate after cancellation", () => {
    const { id } = start(prepare().token);
    const seen: number[] = [];
    engine.onFrame((...notification) => {
      // No packet is handed to observers, including the first observer registered.
      expect(notification).to.deep.equal([clock.now()]);
      seen.push(engine.output.get(1)[1]!);
      trial.stop(id);
    });
    engine.onFrame(() => { seen.push(engine.output.get(1)[1]!); });
    clock.advance(4);
    expect(seen).to.deep.equal([130]);
    expect(sent.at(-1)).to.deep.equal([77, 130]);
    expect(engine.output.get(1)[1]).to.equal(130);
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([77, 11]);
  });

  it("hands the sink only approved bytes even if pre-send work mutates the renderer’s retained buffer", () => {
    let retained: Uint8Array | undefined;
    engine.setRenderer((buffers, insert) => {
      retained = buffers[0]!;
      retained[1] = show;
      insert?.();
    });
    beforeSend = () => { if (retained) retained[1] = 250; };
    start(prepare().token);
    clock.advance(4);
    expect(sent.at(-1)).to.deep.equal([0, 130]);
    expect(engine.output.get(1)[1]).to.equal(130);
  });

  it("keeps every restoration guarded after failure on the very first trial frame", () => {
    start(prepare().token);
    show = 102;
    const count = sent.length;
    engine.setGuard(() => { throw new Error("guard unavailable"); });
    clock.advance(100);
    expect(sent).to.have.length(count);
    expect(engine.output.get(1)[1]).to.equal(11);
    engine.setGuard(buffers => { buffers[0]![1] = Math.min(66, buffers[0]![1]!); });
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([77, 66]);
  });

  it("finishes a repeated stop after a transient failure even when requested inside the guard", async () => {
    start(prepare().token);
    clock.advance(4);
    expect(sent.at(-1)).to.deep.equal([77, 130]);
    let stop: ReturnType<DmxEngine["stop"]> | undefined;
    let attempts = 0;
    endInGuard = () => {
      attempts++;
      stop ??= engine.stop();
      if (attempts === 2) throw new Error("temporary guard failure");
    };
    show = 38;
    const count = sent.length;
    clock.advance(46);
    expect(stop).to.exist;
    expect(engine.stop()).to.equal(stop);
    clock.advance(4);
    expect(sent).to.have.length(count);
    clock.advance(50);
    expect(await stop).to.equal("stopped");
    expect(sent.at(-1)).to.deep.equal([77, 38]);
    const stopped = sent.length;
    clock.advance(500);
    expect(sent).to.have.length(stopped);
  });

  it("signals failed restoration after 250 ms and never releases an unguarded value on shutdown", async () => {
    start(prepare().token);
    clock.advance(4);
    const count = sent.length;
    endInGuard = () => { throw new Error("guard unavailable"); };
    const stopped = engine.stop();
    expect(engine.stop()).to.equal(stopped);
    let resolved = false;
    void stopped.then(() => { resolved = true; });
    clock.advance(249);
    await Promise.resolve();
    expect(resolved).to.equal(false);
    clock.advance(1);
    expect(await stopped).to.equal("restoration-failed");
    expect(engine.stop()).to.equal(stopped);
    const last = renders;
    clock.advance(1000);
    expect(renders).to.equal(last);
    expect(sent).to.have.length(count);
  });

  it("recomputes restoration when blackout changes after its guard and before the sink", async () => {
    start(prepare().token);
    clock.advance(4);
    const count = sent.length;
    beforeSend = () => { beforeSend = undefined; engine.setBlackout(true); };
    const stopped = engine.stop();
    expect(sent).to.have.length(count);
    clock.advance(50);
    expect(await stopped).to.equal("stopped");
    expect(sent.at(-1)).to.deep.equal([0, 0]);
  });

  it("rechecks external safety generation when the guarded return has already been rendered", async () => {
    let ceiling = 255;
    show = 10;
    current = { ...plan, value: 20 };
    engine.setGuard(buffers => { buffers[0]![1] = Math.min(buffers[0]![1]!, ceiling); });
    clock.advance(50);
    const baseline = sent.length - 1;
    start(prepare().token);
    clock.advance(4);
    beforeSend = () => { beforeSend = undefined; ceiling = 0; trial.cancel(); };
    const stopped = engine.stop();
    clock.advance(50);
    expect(await stopped).to.equal("stopped");
    expect(sent.slice(baseline).map(frame => frame[1])).to.deep.equal([10, 20, 0]);
  });

  it("requires fresh acceptance of the original destination for every trial and release", async () => {
    let old: Readonly<GuardedDelivery> | undefined;
    accept = delivery => { old = delivery; return delivery; };
    start(prepare().token);
    clock.advance(4);
    const count = sent.length;
    expect(old).to.include({ universe: 1, route: "path A", phase: "audition" });
    // A silent route, or a replay of the last accepted packet, cannot confirm another frame.
    accept = () => old;
    clock.advance(50);
    expect(trial.current()).to.equal(undefined);
    expect(sent).to.have.length(count);
    const attempted: Readonly<GuardedDelivery>[] = [];
    accept = delivery => {
      attempted.push(delivery);
      return { ...delivery, universe: 2, route: "path B" };
    };
    const stopped = engine.stop();
    clock.advance(150);
    expect(attempted.length).to.be.greaterThan(1);
    expect(attempted.every(d => d.universe === 1 && d.route === "path A" && d.phase === "restore")).to.equal(true);
    accept = () => undefined; // standby
    clock.advance(100);
    expect(await stopped).to.equal("restoration-failed");
    expect(sent).to.have.length(count);
    expect(engine.output.get(1)[1]).to.equal(130);
  });

  for (const reason of ["ordinary sink", "missing guard", "missing renderer", "unavailable universe", "parked slot", "blackout"] as const) {
    it(`keeps ordinary output and blackout available after refusing a first trial for ${reason}`, async () => {
      await engine.stop();
      engine = new DmxEngine(1, { clock, rateHz: 20 }, trial);
      if (reason !== "missing renderer") engine.setRenderer((buffers, insert) => { buffers[0]![1] = 10; insert?.(); });
      if (reason !== "missing guard") engine.setGuard(() => {});
      const ordinary: number[] = [];
      const send = (buffers: readonly Uint8Array[]) => { ordinary.push(buffers[0]![1]!); };
      const guarded: string[] = [];
      engine.setOutputSink(reason === "ordinary sink" ? send : {
        send, sendGuarded(_buffers, _now, delivery) { guarded.push(delivery.phase); return delivery; },
      });
      if (reason === "parked slot") engine.park(1, 2, 10);
      if (reason === "unavailable universe") current = { ...plan, universe: 2 };
      if (reason === "blackout") engine.setBlackout(true);
      engine.start();
      clock.advance(0);
      const baseline = reason === "missing renderer" || reason === "blackout" ? 0 : 10;
      expect(ordinary).to.deep.equal([baseline]);
      start(prepare().token);
      clock.advance(4);
      expect(trial.current()).to.equal(undefined);
      engine.setBlackout(true);
      engine.requestFrame();
      clock.advance(4);
      expect(ordinary).to.deep.equal([baseline, baseline, 0]);
      expect(guarded).to.deep.equal([]);
      expect(await engine.stop()).to.equal("stopped");
    });
  }

  it("keeps a previously admitted restoration strict across rejection of a new trial", async () => {
    const first = start(prepare().token);
    clock.advance(4);
    expect(sent.at(-1)).to.deep.equal([77, 130]);
    trial.stop(first.id);
    const count = sent.length;
    const restores: number[] = [];
    accept = delivery => { if (delivery.phase === "restore") restores.push(delivery.universe); return undefined; };
    current = { ...plan, universe: 2 };
    start(prepare().token);
    clock.advance(50);
    expect(trial.current()).to.equal(undefined);
    expect(restores).to.include(1);
    expect(sent).to.have.length(count);
    const stopped = engine.stop();
    clock.advance(250);
    expect(await stopped).to.equal("restoration-failed");
  });

  it("recovers when the original route explicitly accepts the ordinary frame after a silent interval", async () => {
    start(prepare().token);
    clock.advance(4);
    const count = sent.length;
    accept = () => undefined;
    const stopped = engine.stop();
    clock.advance(100);
    expect(sent).to.have.length(count);
    show = 40;
    accept = delivery => delivery.universe === 1 && delivery.route === "path A" && delivery.phase === "restore" ? delivery : undefined;
    clock.advance(50);
    expect(await stopped).to.equal("stopped");
    expect(sent.at(-1)).to.deep.equal([77, 40]);
  });

  it("keeps the plugin router attached until the engine stop result and reports a failed return", async () => {
    const dir = mkdtempSync(join(tmpdir(), "light-stop-"));
    try {
      const plugin = new LightPlugin({ dataRoot: dir, eventBus: new EventBus(), midiNative: null });
      const calls: string[] = [];
      let resolveStop: (() => void) | undefined;
      plugin.engine.stop = () => {
        calls.push("engine");
        return new Promise(resolve => { resolveStop = () => resolve("restoration-failed"); });
      };
      plugin.router.stop = () => { calls.push("router"); };
      const stopping = plugin.stop().then(() => expect.fail("expected failed restoration"), (err: Error) => err);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(calls).to.deep.equal(["engine"]);
      resolveStop!();
      expect((await stopping).message).to.match(/restitution|restoration/);
      expect(calls).to.deep.equal(["engine", "router"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid channel bounds and never publishes when the renderer omits the insertion point", () => {
    for (const changes of [{ route: "" }, { channel: 0 }, { channel: 513 }, { value: -1 }, { value: 256 }, { universe: 0 }, { value: 0.5 }]) {
      current = { ...plan, ...changes };
      expect(() => prepare()).to.throw();
    }
    current = plan;
    engine.setRenderer(buffers => { buffers[0]![1] = 24; });
    start(prepare().token);
    const frames = sent.length;
    clock.advance(4);
    expect(trial.current()).to.equal(undefined);
    expect(sent).to.have.length(frames);
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([0, 24]);
  });

  it("applies one byte before both masks for at most a second, then takes the current show", () => {
    const { token } = prepare();
    start(token);
    clock.advance(999);
    expect(sent.at(-1)).to.deep.equal([77, 130]);
    expect(engine.parkedCount()).to.equal(0);
    show = 47;
    clock.advance(1);
    expect(sent.at(-1)).to.deep.equal([77, 47]);
    expect(trial.current()).to.equal(undefined);
  });

  it("cancels on an interleaved park and release, a blackout, stop, and a failed frame gate", async () => {
    const arm = () => start(prepare().token);
    arm();
    engine.park(1, 2, 87);
    engine.release(1, [2]);
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([77, 11]);
    arm();
    engine.setBlackout(true);
    engine.setBlackout(false);
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([77, 11]);
    arm();
    allowed = false;
    clock.advance(50);
    allowed = true;
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([77, 11]);
    arm();
    expect(await engine.stop()).to.equal("stopped");
    engine.start();
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([77, 11]);
  });

  it("publishes the current ordinary show before the ticker stops after sending a candidate", async () => {
    start(prepare().token);
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([77, 130]);
    show = 69;
    expect(await engine.stop()).to.equal("stopped");
    expect(sent.at(-1)).to.deep.equal([77, 69]);
    expect(trial.current()).to.equal(undefined);
    const frames = sent.length;
    clock.advance(1200);
    expect(sent).to.have.length(frames);
  });

  it("does not send a partially guarded release and retries the ordinary frame on the next tick", () => {
    const { id } = start(prepare().token);
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([77, 130]);
    trial.stop(id);
    show = 60;
    endInGuard = () => { throw new Error("guard unavailable during release"); };
    const count = sent.length;
    clock.advance(4);
    expect(sent).to.have.length(count);
    endInGuard = undefined;
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([77, 60]);
  });

  it("runs the real show and its ordinary mask before the locked output guard", () => {
    const dir = mkdtempSync(join(tmpdir(), "light-trial-"));
    try {
      const venue = new Venue(new FolderStore(join(dir, "venue")), []);
      venue.fixtures.put({ id: plan.fixture, name: "Lamp", manufacturer: "Generic", model: "Generic", mode: "1 Channel", universe: 1, address: 2 });
      const runtime = new ShowRuntime(new FolderStore(join(dir, "show")), venue, { state: () => ({ beats: 0 }) }, () => clock.now());
      runtime.rules.put(runtime.rules.validate({ id: "show-max", target: { attribute: "intensity" }, max: 100 }));
      engine.setRenderer((buffers, apply) => runtime.render(buffers, apply));
      engine.setGuard(buffers => runtime.guard(buffers));
      const { id } = start(prepare().token);
      clock.advance(4);
      expect(sent.at(-1)).to.deep.equal([0, 100]);
      runtime.rules.delete("show-max");
      runtime.venueRules.put(runtime.venueRules.validate({ id: "locked-max", level: "venue", locked: true, target: { attribute: "intensity" }, max: 75 }));
      clock.advance(50);
      expect(sent.at(-1)).to.deep.equal([0, 75]);
      trial.stop(id);
      clock.advance(50);
      expect(sent.at(-1)).to.deep.equal([0, 0]);
      expect(engine.parkedCount()).to.equal(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discards the trial if its monotonic deadline passes inside the guard before its timer runs", () => {
    const before = clock.now.bind(clock);
    start(prepare().token);
    endInGuard = () => { clock.now = () => before() + 1000; };
    const count = sent.length;
    clock.advance(4);
    // The requested ordinary frame may already have run at the simulated overdue timestamp.
    expect(sent.slice(count).every(bytes => bytes[0] === 77 && bytes[1] === 11)).to.equal(true);
    expect(engine.output.get(1)[1]).to.equal(11);
    expect(trial.current()).to.equal(undefined);
    clock.now = before;
    endInGuard = undefined;
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([77, 11]);
  });

  for (const fault of ["throw", "invalidate"] as const) {
    it(`discards the whole candidate when the guard ends with ${fault}`, () => {
      start(prepare().token);
      endInGuard = () => {
        if (fault === "throw") throw new Error("fixture guard failed");
        trial.cancel();
      };
      const before = renders;
      const frames = sent.length;
      clock.advance(4);
      expect(renders).to.equal(before + 1);
      expect(sent).to.have.length(frames);
      expect(engine.output.get(1)[1]).to.equal(11);
      expect(trial.current()).to.equal(undefined);
      endInGuard = undefined;
      show = 91;
      clock.advance(50);
      expect(sent.at(-1)).to.deep.equal([77, 91]);
    });
  }
});
