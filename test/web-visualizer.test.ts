import { expect } from "chai";
import { chaseTooFast, fixtureState, flashesTooFast, frameAt, framesFlashRate, mergeFrames, mixHex, planAsk, PlayClock, stepForChase, waitAfter, windowAt } from "../web/src/visualizer.js";
import type { LookFrame } from "../src/plugins/light/show/look-frames.js";

/** The look editor's visualizer, the part with no React (web/src/visualizer.ts): its clock, its windows, the frame shown between two. */
const frame = (t: number, pan: number, color: string, extra: Partial<LookFrame> = {}): LookFrame => ({
  t,
  fixtures: { spot: { colors: [color], level: 1, pan, tilt: 0.5, panDeg: pan * 540 } },
  beams: { spot: { x: pan, y: 0, z: -1, to: { x: pan * 10, y: 0, z: 0 } } },
  ...extra,
});
/** A chase: one frame every `every` s, its step changing every `hold` s, lit on even steps. */
const chase = (every: number, hold: number, length = 4): LookFrame[] =>
  Array.from({ length: Math.round(length / every) + 1 }, (_, k) => {
    const t = Math.round(k * every * 1000) / 1000;
    const step = Math.floor(t / hold + 1e-9);
    return frame(t, 0.5, step % 2 ? "#000000" : "#ff0000", { step });
  });

describe("web visualizer (Visualiser)", () => {
  it("plays, pauses and seeks on an injected clock", () => {
    let now = 1000;
    const clock = new PlayClock(() => now);
    now += 1500;
    expect(clock.time()).to.equal(1.5);
    clock.pause();
    now += 5000;
    expect(clock.time()).to.equal(1.5);
    clock.play();
    now += 500;
    expect(clock.time()).to.equal(2);
    clock.seek(0);
    now += 250;
    expect(clock.time()).to.equal(0.25);
  });

  it("mixes the two frames around a time within a step, keeps the ends outside", () => {
    const frames = [frame(1, 0.2, "#000000", { step: 0 }), frame(1.1, 0.4, "#ff0000", { step: 0 })];
    const mid = frameAt(frames, 1.05)!;
    expect(mid.fixtures.spot!.pan).to.be.closeTo(0.3, 1e-9);
    expect(mid.fixtures.spot!.colors).to.deep.equal(["#800000"]);
    expect(mid.beams.spot!.to.x).to.be.closeTo(3, 1e-9);
    expect(frameAt(frames, 0)!.fixtures.spot!.pan).to.equal(0.2);
    expect(frameAt(frames, 9)!.fixtures.spot!.pan).to.equal(0.4);
    expect(frameAt([], 1)).to.equal(undefined);
    expect(mixHex("#000000", "#ffffff", 0.5)).to.equal("#808080");
  });

  it("shows a step change as a cut: the colours do not fade across it, the heads still glide", () => {
    const frames = [frame(1, 0.2, "#000000", { step: 0 }), frame(1.1, 0.4, "#ff0000", { step: 1 })];
    const mid = frameAt(frames, 1.05)!;
    expect(mid.fixtures.spot!.colors).to.deep.equal(["#000000"]);
    expect(mid.step).to.equal(0);
    expect(mid.fixtures.spot!.pan).to.be.closeTo(0.3, 1e-9);
  });

  it("asks the window of the moment afresh when no frame covers it, the next one ahead otherwise, nothing while blocked", () => {
    expect(windowAt(2.37)).to.deep.equal({ from: 2.3, span: 4, step: 0.1 });
    const held = [frame(2, 0, "#000000"), frame(6, 0, "#000000")];
    expect(planAsk(held, 4, false)).to.equal(undefined);
    expect(planAsk(held, 4.6, false)).to.deep.equal({ window: { from: 6.1, span: 4, step: 0.1 }, replace: false });
    // a refusal's delay: nothing, whatever is due
    expect(planAsk(held, 4.6, true)).to.equal(undefined);
    expect(planAsk([], 3.04, true)).to.equal(undefined);
    // nothing held (a first window refused), or every frame behind the clock (dropped as too old): the window of the moment
    expect(planAsk([], 3.04, false)).to.deep.equal({ window: { from: 3, span: 4, step: 0.1 }, replace: true });
    expect(planAsk(held, 7, false)).to.deep.equal({ window: { from: 7, span: 4, step: 0.1 }, replace: true });
    expect(mergeFrames(held, [frame(6.2, 0, "#000000"), frame(6.1, 0, "#000000"), frame(6, 1, "#000000")], 5).map((f) => [f.t, f.fixtures.spot!.pan])).to.deep.equal([[6, 1], [6.1, 0], [6.2, 0]]);
  });

  it("measures the flashes on the frames received, and the steps of a chase", () => {
    // lit one step in two, every 0.1 s: 5 flashes a second, beyond the limit; every 0.5 s: 1 a second
    expect(framesFlashRate(chase(0.1, 0.1))).to.be.closeTo(5, 0.3);
    expect(flashesTooFast(chase(0.1, 0.1))).to.equal(true);
    expect(flashesTooFast(chase(0.1, 0.5))).to.equal(false);
    // a step of 0.15 s is shorter than two frames of 0.1 s: finer frames; one of 0.5 s is not
    expect(stepForChase(chase(0.1, 0.15))).to.equal(0.05);
    expect(stepForChase(chase(0.1, 0.5))).to.equal(0.1);
    expect(chaseTooFast(chase(0.05, 0.15, 2))).to.equal(false);
    expect(chaseTooFast(chase(0.05, 0.05, 2))).to.equal(true);
  });

  it("freezes on the worst second, not the average: four flashes in the first second, then three steady seconds", () => {
    const burst = chase(0.05, 0.1, 0.9).concat(Array.from({ length: 31 }, (_, k) => frame(Math.round((1 + k * 0.1) * 1000) / 1000, 0.5, "#000000", { step: 99 })));
    expect(framesFlashRate(burst)).to.equal(4); // over 4 s, one a second on average
    expect(flashesTooFast(burst)).to.equal(true);
    // the same burst across two answers: the frames held and the new ones together catch it
    expect(flashesTooFast(burst.slice(0, 12))).to.equal(false);
    expect(flashesTooFast([...burst.slice(0, 12), ...burst.slice(12)])).to.equal(true);
  });

  it("waits the server's gap after an answer, a little when it was busy, longer after a refusal", () => {
    expect(waitAfter({ ok: true })).to.equal(25);
    expect(waitAfter({ error: "Aperçu occupé : réessayer" })).to.equal(50);
    expect(waitAfter({ error: "Preview busy: try again" })).to.equal(50);
    expect(waitAfter({ error: "canevas inconnu : x" })).to.equal(1000);
  });

  it("says a fixture left to other looks, dark or lit", () => {
    expect(fixtureState({ colors: ["#000000"], untouched: true })).to.equal("untouched");
    expect(fixtureState({ colors: ["#ff0000"], level: 0 })).to.equal("dark");
    expect(fixtureState({ colors: ["#ff0000"], level: 1 })).to.equal("lit");
    expect(fixtureState({ colors: ["#00ff00"], untouched: true })).to.equal("lit"); // left by the look, lit by a sub-look
  });
});
