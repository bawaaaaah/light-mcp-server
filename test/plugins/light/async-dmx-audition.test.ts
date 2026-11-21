import { expect } from "chai";
import { DmxAudition, type AuditionPlan } from "../../../src/plugins/light/engine/dmx-audition.js";
import { DmxEngine, type GuardedDelivery } from "../../../src/plugins/light/engine/dmx-engine.js";
import { FakeClock } from "./ticker-clock.js";

type Receipt = Readonly<GuardedDelivery>;
type Transfer = { expected: Receipt; byte: number; writeIfCurrent: () => boolean; accept: (receipt?: Receipt) => void; reject: () => void };

function rig(guardedSlot = 1, duringGuard?: () => void) {
  const clock = new FakeClock();
  const trial = new DmxAudition(clock, () => engine.requestFrame());
  const engine = new DmxEngine(2, { clock, rateHz: 20 }, trial);
  const plan: AuditionPlan = { fixture: "lamp", universe: 1, channel: 1, value: 20, route: "reviewed", revision: "source" };
  const level = { target: 10, other: 30, failOther: false, ceiling: 80 };
  const other: number[] = [];
  const writes: number[][] = [];
  const deliveries: Transfer[] = [];
  engine.setRenderer((buffers, apply) => {
    buffers[0]![0] = level.target;
    buffers[0]![guardedSlot] = 80;
    buffers[1]![0] = level.other;
    apply?.();
  });
  engine.setGuard(buffers => {
    duringGuard?.();
    buffers[0]![guardedSlot] = Math.min(buffers[0]![guardedSlot]!, level.ceiling);
  });
  engine.setOutputSink({
    send(buffers) { other.push(buffers[1]![0]!); },
    sendUniverse(universe, bytes) {
      expect(universe).to.equal(2);
      if (level.failOther) throw new Error("sibling unavailable");
      other.push(bytes[0]!);
    },
    sendGuarded(bytes, _now, expected) {
      return new Promise((resolve, reject) => {
        deliveries.push({
          expected, byte: bytes[0]!,
          writeIfCurrent() {
            if (!expected.current()) return false;
            writes.push([bytes[0]!, bytes[guardedSlot]!]);
            return true;
          },
          accept: (receipt = expected) => resolve(receipt),
          reject: () => reject(new Error("local handoff failed")),
        });
      });
    },
  });
  engine.start();
  clock.advance(0);
  const arm = () => trial.start("operator", trial.prepare("operator", () => plan).token, true, () => plan, () => true);
  arm();
  clock.advance(4);
  return { clock, engine, trial, level, other, writes, deliveries, arm };
}

describe("asynchronous DMX receipts (memory only)", () => {
  for (const disposition of ["accepted", "rejected"] as const) {
    it(`consumes a late ${disposition} candidate after restoration without publishing or replaying it`, async () => {
      const { engine, clock, level, other, deliveries } = rig();
      const candidate = deliveries[0]!;
      expect(candidate.byte).to.equal(20);
      expect(candidate.expected.current()).to.equal(true);
      level.other = 45;
      clock.advance(46);
      expect(other).to.deep.equal([30, 30, 45]);
      expect(deliveries).to.have.length(1);
      expect(engine.output.get(1)[0]).to.equal(10);
      expect(engine.output.get(2)[0]).to.equal(45);
      level.target = 12;
      const barrier = engine.cancelAndRestore();
      expect(engine.cancelAndRestore()).to.equal(barrier);
      const restore = deliveries[1]!;
      expect(restore.expected.phase).to.equal("restore");
      expect(candidate.expected.current()).to.equal(false);
      expect(restore.byte).to.equal(12);
      restore.accept();
      expect(await barrier).to.equal("restored");
      if (disposition === "accepted") candidate.accept();
      else candidate.reject();
      await Promise.resolve();
      expect(engine.output.get(1)[0]).to.equal(12);
      expect(deliveries).to.have.length(2);
      level.target = 15;
      clock.advance(50);
      expect(engine.output.get(1)[0]).to.equal(15);
      await engine.stop();
    });
  }

  for (const phase of ["audition", "restore"] as const) {
    it(`drops a queued ${phase} universe when a guard changes the last channel and the selected byte is stable`, async () => {
      const { clock, engine, deliveries, level, writes } = rig(511);
      const barrier = phase === "restore" ? engine.cancelAndRestore() : undefined;
      const stale = deliveries.at(-1)!;
      expect(stale.expected.phase).to.equal(phase);
      // Model a local write followed by a delayed receipt. Another submission of those bytes must be refused.
      expect(stale.writeIfCurrent()).to.equal(true);
      level.ceiling = 0;
      clock.advance(50);
      expect(stale.writeIfCurrent()).to.equal(false);
      stale.accept();
      await Promise.resolve();
      expect(engine.output.get(1)[0]).to.equal(10);
      clock.advance(50);
      const fresh = deliveries.at(-1)!;
      expect(fresh.expected.phase).to.equal("restore");
      expect(fresh.writeIfCurrent()).to.equal(true);
      fresh.accept();
      if (barrier) expect(await barrier).to.equal("restored");
      await Promise.resolve();
      expect(writes).to.deep.equal([[phase === "restore" ? 10 : 20, 80], [10, 0]]);
      expect(engine.output.get(1)[511]).to.equal(0);
      expect(await engine.stop()).to.equal("stopped");
    });
  }

  it("blocks reentrant use of an old receipt while the next guarded universe is being calculated", async () => {
    let beforeGuard: (() => void) | undefined;
    const { engine, clock, deliveries, level } = rig(1, () => beforeGuard?.());
    const barrier = engine.cancelAndRestore();
    const previous = deliveries.at(-1)!;
    const checks: boolean[] = [];
    beforeGuard = () => checks.push(previous.writeIfCurrent());
    level.ceiling = 0;
    clock.advance(50);
    expect(checks).not.to.be.empty;
    expect(checks).not.to.include(true);
    expect(previous.expected.current()).to.equal(false);
    previous.reject();
    await Promise.resolve();
    beforeGuard = undefined;
    clock.advance(50);
    deliveries.at(-1)!.accept();
    expect(await barrier).to.equal("restored");
    await engine.stop();
  });

  it("notifies the final accepted blackout even after stopping the ticker with siblings already published", async () => {
    const { clock, engine, deliveries } = rig();
    const seen: number[] = [];
    engine.onFrame(() => seen.push(engine.output.get(1)[0]!));
    deliveries[0]!.accept();
    await Promise.resolve();
    engine.setBlackout(true);
    const stop = engine.stop();
    const frames = engine.frames;
    expect(seen.at(-1)).to.equal(20);
    deliveries.at(-1)!.accept();
    expect(await stop).to.equal("stopped");
    expect(seen.at(-1)).to.equal(0);
    expect(engine.frames).to.equal(frames);
    const count = seen.length;
    clock.advance(500);
    expect(seen).to.have.length(count);
  });

  for (const siblingDelivered of [true, false]) {
    it(`waits for a new render before calibration even when the old receipt ${siblingDelivered ? "updates a previously counted frame" : "counts its frame for the first time"}`, async () => {
      const { clock, engine, deliveries, level } = rig();
      level.other = 0;
      clock.advance(46);
      level.failOther = !siblingDelivered;
      const barrier = engine.cancelAndRestore();
      const old = deliveries.at(-1)!;
      level.other = 70;
      const captured: number[] = [];
      const capture = engine.waitForNextFrame().then(ready => {
        if (ready) captured.push(engine.output.get(2)[0]!);
      });
      const displays: number[] = [];
      engine.onFrame(() => displays.push(engine.output.get(2)[0]!));
      old.accept();
      await barrier;
      await Promise.resolve();
      expect(displays).to.deep.equal([0]);
      expect(captured).to.be.empty;
      level.failOther = false;
      clock.advance(4);
      await capture;
      expect(captured).to.deep.equal([70]);
      expect(await engine.stop()).to.equal("stopped");
    });
  }

  it("wakes a capture when the fresh render's last universe is accepted asynchronously", async () => {
    const { clock, engine, deliveries, level } = rig();
    const captured: number[] = [];
    level.other = 70;
    const capture = engine.waitForNextFrame().then(ready => {
      if (ready) captured.push(engine.output.get(2)[0]!);
    });
    deliveries[0]!.accept();
    await Promise.resolve();
    clock.advance(4);
    await Promise.resolve();
    expect(captured).to.be.empty;
    deliveries.at(-1)!.accept();
    await capture;
    expect(captured).to.deep.equal([70]);
    const stop = engine.stop();
    deliveries.at(-1)!.accept();
    expect(await stop).to.equal("stopped");
  });

  it("keeps waiting if a later render fails to publish the universe carrying the gesture", async () => {
    const { clock, engine, deliveries, level } = rig();
    const captured: number[] = [];
    const capture = engine.waitForNextFrame().then(ready => {
      if (ready) captured.push(engine.output.get(2)[0]!);
    });
    deliveries[0]!.accept();
    await Promise.resolve();
    clock.advance(4);
    const delayed = deliveries.at(-1)!;
    level.other = 70;
    level.failOther = true;
    clock.advance(46);
    delayed.accept();
    await Promise.resolve();
    await Promise.resolve();
    expect(captured).to.be.empty;
    level.failOther = false;
    engine.requestFrame();
    clock.advance(4);
    deliveries.at(-1)!.accept();
    await capture;
    expect(captured).to.deep.equal([70]);
    const stop = engine.stop();
    deliveries.at(-1)!.accept();
    expect(await stop).to.equal("stopped");
  });

  it("times out a capture started after the last rendered blackout even if its outstanding receipt arrives", async () => {
    const { clock, engine, deliveries } = rig();
    engine.setBlackout(true);
    const stop = engine.stop();
    const capture = engine.waitForNextFrame();
    deliveries.at(-1)!.accept();
    expect(await stop).to.equal("stopped");
    clock.advance(100);
    expect(await capture).to.equal(false);
  });

  it("requires synchronous sibling delivery at the sink boundary", () => {
    type DeferredSink = { send(): void; sendUniverse(): Promise<undefined> };
    const assignable: DeferredSink extends Parameters<DmxEngine["setOutputSink"]>[0] ? true : false = false;
    expect(assignable).to.equal(false);
  });

  it("rejects replay of another frame, then requires current restoration after a safety change", async () => {
    const { trial, clock, engine, deliveries, level } = rig();
    const candidate = deliveries[0]!;
    candidate.accept();
    await Promise.resolve();
    expect(engine.output.get(1)[0]).to.equal(20);
    clock.advance(46);
    deliveries[1]!.accept(candidate.expected);
    await Promise.resolve();
    expect(trial.current()).to.equal(undefined);
    const barrier = engine.cancelAndRestore();
    const first = deliveries.at(-1)!;
    level.target = 7;
    trial.cancel();
    expect(first.expected.current()).to.equal(false);
    first.accept();
    await Promise.resolve();
    expect(engine.output.get(1)[0]).to.equal(20);
    clock.advance(50);
    const latest = deliveries.at(-1)!;
    expect(latest.byte).to.equal(7);
    latest.accept();
    expect(await barrier).to.equal("restored");
    expect(engine.output.get(1)[0]).to.equal(7);
    await engine.stop();
  });

  it("keeps confirmation blocked across ordered synchronous changes and reopens it after the last callback", async () => {
    const { engine, deliveries, arm } = rig();
    const order: string[] = [];
    const first = engine.cancelAndRestore(() => {
      expect(arm).to.throw();
      order.push("first change");
    });
    const second = engine.cancelAndRestore(() => {
      expect(arm).to.throw();
      expect(order).to.deep.equal(["first change"]);
      order.push("second change");
    });
    expect(arm).to.throw();
    deliveries.at(-1)!.accept();
    expect(arm).to.throw();
    expect(await Promise.all([first, second])).to.deep.equal(["restored", "restored"]);
    expect(order).to.deep.equal(["first change", "second change"]);
    expect(arm).not.to.throw();
    await engine.stop();
  });

  it("coalesces the latest show byte and retries a stale return without rolling back other universes", async () => {
    const { engine, clock, deliveries, level, other } = rig();
    const barrier = engine.cancelAndRestore();
    const stale = deliveries.at(-1)!;
    level.target = 37;
    level.other = 72;
    clock.advance(50);
    expect(stale.expected.current()).to.equal(false);
    expect(deliveries).to.have.length(2);
    expect(other.at(-1)).to.equal(72);
    stale.accept();
    await Promise.resolve();
    expect(engine.output.get(1)[0]).to.equal(10);
    clock.advance(50);
    const fresh = deliveries.at(-1)!;
    expect(fresh.byte).to.equal(37);
    fresh.accept();
    expect(await barrier).to.equal("restored");
    expect(engine.output.get(1)[0]).to.equal(37);
    expect(engine.output.get(2)[0]).to.equal(72);
    await engine.stop();
  });

  it("keeps the ticker running after a return times out and ignores the late receipt during recovery", async () => {
    const { clock, deliveries, arm, engine, level, other } = rig();
    let changed = false;
    const barrier = engine.cancelAndRestore(() => { changed = true; });
    const timedOut = deliveries.at(-1)!;
    clock.advance(250);
    expect(await barrier).to.equal("restoration-failed");
    expect(changed).to.equal(false);
    expect(arm).to.throw();
    expect(timedOut.expected.current()).to.equal(false);
    level.other = 81;
    clock.advance(50);
    const retry = deliveries.at(-1)!;
    expect(retry).not.to.equal(timedOut);
    expect(other.at(-1)).to.equal(81);
    timedOut.accept();
    await Promise.resolve();
    expect(arm).to.throw();
    retry.accept();
    await Promise.resolve();
    expect(arm).not.to.throw();
    await engine.stop();
  });

  it("retries an unanswered natural restoration while continuing other universes", async () => {
    const { clock, engine, deliveries, level, other } = rig();
    clock.advance(1000);
    const unanswered = deliveries.at(-1)!;
    expect(unanswered.expected.phase).to.equal("restore");
    level.other = 68;
    clock.advance(300);
    const retry = deliveries.at(-1)!;
    expect(retry).not.to.equal(unanswered);
    expect(retry.expected.phase).to.equal("restore");
    expect(unanswered.expected.current()).to.equal(false);
    expect(other.at(-1)).to.equal(68);
    retry.accept();
    unanswered.reject();
    await Promise.resolve();
    expect(engine.output.get(1)[0]).to.equal(10);
    expect(await engine.stop()).to.equal("stopped");
  });

  it("invalidates an in-flight return immediately on blackout and accepts only its guarded zero", async () => {
    const { engine, clock, deliveries } = rig();
    const barrier = engine.cancelAndRestore();
    const previous = deliveries.at(-1)!;
    engine.setBlackout(true);
    expect(previous.expected.current()).to.equal(false);
    clock.advance(50);
    const blackout = deliveries.at(-1)!;
    expect(blackout.byte).to.equal(0);
    previous.accept();
    await Promise.resolve();
    expect(engine.output.get(1)[0]).to.equal(10);
    blackout.accept();
    expect(await barrier).to.equal("restored");
    expect(engine.output.get(1)[0]).to.equal(0);
    await engine.stop();
  });

  it("discards a queued change across a stop-restart even when the prior barrier had already settled", async () => {
    const { engine, deliveries } = rig();
    const returned = engine.cancelAndRestore();
    deliveries.at(-1)!.accept();
    await returned;
    let changed = false;
    const queued = engine.cancelAndRestore(() => { changed = true; });
    const stopped = engine.stop();
    engine.start();
    const outcome = await queued.then(() => "applied", () => "obsolete");
    expect(outcome).to.equal("obsolete");
    expect(changed).to.equal(false);
    expect(await stopped).to.equal("stopped");
    await engine.stop();
  });

  it("delivers the outstanding return when another universe fails and counts only accepted frames", async () => {
    const { engine, level, deliveries } = rig();
    const previousFrames = engine.frames;
    level.failOther = true;
    const barrier = engine.cancelAndRestore();
    expect(engine.frames).to.equal(previousFrames);
    const restore = deliveries.at(-1)!;
    expect(restore.expected.phase).to.equal("restore");
    restore.accept();
    expect(await barrier).to.equal("restored");
    expect(engine.frames).to.equal(previousFrames + 1);
    await engine.stop();
  });

  it("gives expiry priority over a pending candidate and ignores a restoration receipt after stop timeout", async () => {
    const { clock, engine, deliveries, other } = rig();
    const candidate = deliveries[0]!;
    clock.advance(1000);
    expect(deliveries.map(d => d.expected.phase)).to.deep.equal(["audition", "restore"]);
    const restore = deliveries[1]!;
    candidate.accept();
    await Promise.resolve();
    expect(engine.output.get(1)[0]).to.equal(10);
    const barrier = engine.cancelAndRestore();
    const stop = engine.stop();
    clock.advance(250);
    expect(await barrier).to.equal("restoration-failed");
    expect(await stop).to.equal("restoration-failed");
    const before = other.length;
    restore.accept();
    await Promise.resolve();
    clock.advance(500);
    expect(other).to.have.length(before);
    expect(restore.expected.current()).to.equal(false);
  });
});
