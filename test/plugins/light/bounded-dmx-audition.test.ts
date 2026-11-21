import { expect } from "chai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderStore } from "../../../src/plugins/light/data/store.js";
import { ShowRuntime } from "../../../src/plugins/light/show/runtime.js";
import { Venue } from "../../../src/plugins/light/venue/venue.js";
import { DmxAudition, type AuditionPlan } from "../../../src/plugins/light/engine/dmx-audition.js";
import { DmxEngine } from "../../../src/plugins/light/engine/dmx-engine.js";
import { FakeClock } from "./ticker-clock.js";

describe("single-slot DMX audition (in-memory sink)", () => {
  const plan: AuditionPlan = { fixture: "spot", universe: 1, channel: 2, value: 190, revision: "review A" };
  let clock: FakeClock;
  let engine: DmxEngine;
  let trial: DmxAudition;
  let current: AuditionPlan | undefined;
  let allowed: boolean;
  let show: number;
  let endInGuard: (() => void) | undefined;
  let sent: number[][];
  let renders: number;

  beforeEach(() => {
    clock = new FakeClock();
    allowed = true;
    current = plan;
    show = 11;
    renders = 0;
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
    engine.onFrame(buffers => sent.push(Array.from(buffers[0]!.slice(0, 2))));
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
    for (const changed of [{ revision: "review B" }, { fixture: "other" }, { channel: 3 }, { universe: 2 }, { value: 4 }]) {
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

  it("rejects invalid channel bounds and never publishes when the renderer omits the insertion point", () => {
    for (const changes of [{ channel: 0 }, { channel: 513 }, { value: -1 }, { value: 256 }, { universe: 0 }, { value: 0.5 }]) {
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

  it("cancels on an interleaved park and release, a blackout, stop, and a failed frame gate", () => {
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
    engine.stop();
    engine.start();
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([77, 11]);
  });

  it("publishes the current ordinary show before the ticker stops after sending a candidate", () => {
    start(prepare().token);
    clock.advance(50);
    expect(sent.at(-1)).to.deep.equal([77, 130]);
    show = 69;
    engine.stop();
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
