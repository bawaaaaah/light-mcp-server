import { expect } from "chai";
import { fixtureState, frameAt, mergeFrames, mixHex, nextWindow, PlayClock, windowAt } from "../web/src/visualizer.js";
import type { LookFrame } from "../src/plugins/light/show/look-frames.js";

/** The look editor's visualizer, the part with no React (web/src/visualizer.ts): its clock, its windows, the frame shown between two. */
const frame = (t: number, pan: number, color: string, extra: Partial<LookFrame> = {}): LookFrame => ({
  t,
  fixtures: { spot: { colors: [color], level: 1, pan, tilt: 0.5, panDeg: pan * 540 } },
  beams: { spot: { x: pan, y: 0, z: -1, to: { x: pan * 10, y: 0, z: 0 } } },
  ...extra,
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

  it("mixes the two frames around a time, keeps the ends outside", () => {
    const frames = [frame(1, 0.2, "#000000", { step: 0 }), frame(1.1, 0.4, "#ff0000", { step: 1 })];
    const mid = frameAt(frames, 1.05)!;
    expect(mid.fixtures.spot!.pan).to.be.closeTo(0.3, 1e-9);
    expect(mid.fixtures.spot!.colors).to.deep.equal(["#800000"]);
    expect(mid.beams.spot!.to.x).to.be.closeTo(3, 1e-9);
    expect(mid.step).to.equal(0); // the earlier frame's step
    expect(frameAt(frames, 0)!.fixtures.spot!.pan).to.equal(0.2);
    expect(frameAt(frames, 9)!.fixtures.spot!.pan).to.equal(0.4);
    expect(frameAt([], 1)).to.equal(undefined);
    expect(mixHex("#000000", "#ffffff", 0.5)).to.equal("#808080");
  });

  it("asks the window holding a time, the next one ahead, and keeps the frames in order", () => {
    expect(windowAt(2.37)).to.deep.equal({ from: 2.3, span: 4, step: 0.1 });
    const held = [frame(2, 0, "#000000"), frame(6, 0, "#000000")];
    expect(nextWindow(held, 4)).to.equal(undefined);
    expect(nextWindow(held, 4.6)).to.deep.equal({ from: 6.1, span: 4, step: 0.1 });
    // a window refused for this edit is not asked again (no request on every animation frame)
    expect(nextWindow(held, 4.6, 6.1)).to.equal(undefined);
    expect(nextWindow(held, 4.6, 2)).to.deep.equal({ from: 6.1, span: 4, step: 0.1 });
    expect(mergeFrames(held, [frame(6.2, 0, "#000000"), frame(6.1, 0, "#000000"), frame(6, 1, "#000000")], 5).map((f) => [f.t, f.fixtures.spot!.pan])).to.deep.equal([[6, 1], [6.1, 0], [6.2, 0]]);
  });

  it("says a fixture left to other looks, dark or lit", () => {
    expect(fixtureState({ colors: ["#000000"], untouched: true })).to.equal("untouched");
    expect(fixtureState({ colors: ["#ff0000"], level: 0 })).to.equal("dark");
    expect(fixtureState({ colors: ["#ff0000"], level: 1 })).to.equal("lit");
    expect(fixtureState({ colors: ["#00ff00"], untouched: true })).to.equal("lit"); // left by the look, lit by a sub-look
  });
});
