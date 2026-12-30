import assert from "node:assert/strict";
import { LevelHolds } from "../web/src/level-holds.js";

describe("level holds", () => {
  const read = [{ id: "a", level: 0.2 }, { id: "b", level: 0.4 }];
  const withLevel = (f: { id: string; level: number }, level: number) => ({ ...f, level });
  const levels = (holds: LevelHolds) => holds.keep("fader", read, withLevel).map((f) => f.level);

  it("keeps a level being written over an older read, then lets the server's back", () => {
    const holds = new LevelHolds();
    const widget = {};
    holds.hold(widget, "fader", "a", 1);
    assert.deepEqual(levels(holds), [1, 0.4]);
    assert.deepEqual([...holds.release(widget)], ["fader"]);
    assert.equal(holds.release(widget).size, 0);
    assert.deepEqual(levels(holds), [0.2, 0.4]);
  });

  it("holds as long as one of two widgets of a fader still writes", () => {
    const holds = new LevelHolds();
    const [one, two] = [{}, {}];
    holds.hold(one, "fader", "a", 0.6);
    holds.hold(two, "fader", "a", 0.9);
    assert.equal(holds.release(one).size, 0);
    assert.deepEqual(levels(holds), [0.9, 0.4]);
    assert.deepEqual([...holds.release(two)], ["fader"]);
  });

  it("lets go of everything an owner wrote, a target it has left included", () => {
    const holds = new LevelHolds();
    const widget = {};
    holds.hold(widget, "fader", "a", 1);
    holds.hold(widget, "fader", "b", 1);
    holds.release(widget);
    assert.deepEqual(levels(holds), [0.2, 0.4]);
  });

  it("holds each kind apart", () => {
    const holds = new LevelHolds();
    holds.hold({}, "group", "a", 1);
    assert.equal(holds.has("group", "a"), true);
    assert.equal(holds.has("fader", "a"), false);
    assert.deepEqual(levels(holds), [0.2, 0.4]);
  });
});
