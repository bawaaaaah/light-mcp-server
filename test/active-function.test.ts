import { expect } from "chai";
import { activeFunction, activeRange, functionText } from "../src/plugins/light/venue/active-function.js";
import { functionAt } from "../src/plugins/light/venue/heads.js";
import type { FixtureChannel } from "../src/plugins/light/venue/qxf-import.js";
import { rangeAt, rangeNeighbours } from "../web/src/fader-functions.js";

// Synthetic channels only: a wheel of numbered slots and a strobe with its speeds.
const wheel = [
  { min: 0, max: 15, name: "Open" },
  { min: 16, max: 31, name: "Gobo 1" },
  { min: 32, max: 47, name: "Gobo 2" },
  { min: 48, max: 63, name: "Gobo 3" },
  { min: 64, max: 255, name: "Shake" },
];
const strobe = [
  { min: 0, max: 9, name: "No strobe" },
  { min: 10, max: 99, name: "Strobe slow" },
  { min: 100, max: 255, name: "Strobe fast" },
];

describe("active function (T12): the range a DMX value is in", () => {
  it("names the range a value is in, and the whole travel is covered by the wheel", () => {
    expect(activeFunction(wheel, 37)?.short).to.equal("Gobo 2");
    expect(activeFunction(strobe, 50)?.short).to.equal("Strobe slow");
    for (let v = 0; v <= 255; v++) expect(activeFunction(wheel, v), `value ${v}`).to.not.equal(undefined);
  });

  it("takes both bounds of a range as inside it, and the value next to them as outside", () => {
    expect(activeRange(wheel, 16)?.name).to.equal("Gobo 1");
    expect(activeRange(wheel, 31)?.name).to.equal("Gobo 1");
    expect(activeRange(wheel, 32)?.name).to.equal("Gobo 2");
    expect(activeRange(wheel, 0)?.name).to.equal("Open");
    expect(activeRange(wheel, 255)?.name).to.equal("Shake");
    const gap = [{ min: 10, max: 20, name: "A" }, { min: 30, max: 40, name: "B" }];
    expect(activeRange(gap, 9)).to.equal(undefined);
    expect(activeRange(gap, 21)).to.equal(undefined);
    expect(activeRange(gap, 29)).to.equal(undefined);
    expect(activeRange(gap, 41)).to.equal(undefined);
    expect(activeRange(gap, 30)?.name).to.equal("B");
  });

  it("finds nothing outside every range, for a value out of the byte or not a number, and for no ranges", () => {
    const partial = [{ min: 20, max: 40, name: "Only" }];
    expect(activeFunction(partial, 0)).to.equal(undefined);
    expect(activeFunction(partial, 255)).to.equal(undefined);
    expect(activeFunction(wheel, -1)).to.equal(undefined);
    expect(activeFunction(wheel, 256)).to.equal(undefined);
    expect(activeFunction(wheel, Number.NaN)).to.equal(undefined);
    expect(activeFunction([], 10)).to.equal(undefined);
  });

  it("takes the range that starts highest when two overlap, then the narrowest, whatever the declared order", () => {
    const wide = { min: 0, max: 255, name: "Rotation" };
    const inner = { min: 100, max: 120, name: "Gobo shake" };
    const sameEndNarrow = { min: 100, max: 110, name: "Short" };
    for (const order of [[wide, inner], [inner, wide]]) {
      expect(activeRange(order, 110)?.name).to.equal("Gobo shake"); // the nested range is the one named
      expect(activeRange(order, 100)?.name).to.equal("Gobo shake"); // chosen by its min, it shows itself
      expect(activeRange(order, 99)?.name).to.equal("Rotation");
      expect(activeRange(order, 121)?.name).to.equal("Rotation");
    }
    for (const order of [[inner, sameEndNarrow], [sameEndNarrow, inner]]) {
      expect(activeRange(order, 105)?.name).to.equal("Short"); // same start: the narrower
      expect(activeRange(order, 115)?.name).to.equal("Gobo shake"); // past the narrow one
    }
    const partial = [{ min: 0, max: 50, name: "Low" }, { min: 40, max: 90, name: "High" }];
    expect(activeRange(partial, 45)?.name).to.equal("High");
    expect(activeRange(partial, 30)?.name).to.equal("Low");
    expect(activeRange([...partial].reverse(), 45)?.name).to.equal("High");
  });

  it("keeps the first declared when the bounds are equal: the name decides nothing", () => {
    const [zeta, alpha] = [{ min: 5, max: 9, name: "Zeta" }, { min: 5, max: 9, name: "Alpha" }];
    expect(activeRange([zeta, alpha], 7)).to.equal(zeta);
    expect(activeRange([alpha, zeta], 7)).to.equal(alpha);
    const first = { min: 5, max: 9, name: "Same" };
    const second = { ...first };
    expect(activeRange([first, second], 7)).to.equal(first);
    expect(activeRange([second, first], 7)).to.equal(second);
  });

  it("is the rule heads.ts functionAt follows: the same range for the same overlapping values", () => {
    const caps = [
      { min: 0, max: 255, name: "Rotation", preset: "RotationSlowFast" },
      { min: 100, max: 120, name: "Gobo shake", preset: "RotationSlowFast" },
    ];
    const channel = { name: "Wheel", capabilities: caps } as unknown as FixtureChannel;
    for (const v of [0, 99, 100, 110, 120, 121, 255]) expect(functionAt(channel, v), String(v)).to.equal(activeRange(caps, v)?.name);
    expect(functionAt(channel, 110)).to.equal("Gobo shake");
  });

  it("words a range: its name when short, its values when it has no name, the values added in full", () => {
    expect(functionText({ min: 32, max: 47, name: "Gobo 2" })).to.include({ short: "Gobo 2", full: "Gobo 2 (32–47)" });
    expect(functionText({ min: 10, max: 99, name: "  Strobe \n  slow " })).to.include({ short: "Strobe slow", full: "Strobe slow (10–99)" });
    expect(functionText({ min: 7, max: 7, name: "" })).to.include({ short: "7–7", full: "7–7" });
    expect(functionText({ min: 7, max: 9, name: "   " })).to.include({ short: "7–9", full: "7–9" });
  });

  it("is the one rule the fader's ladder and range lookup follow", () => {
    const overlapping = [{ min: 0, max: 255, name: "Rotation" }, { min: 100, max: 120, name: "Gobo shake" }];
    expect(rangeAt(overlapping, 110)?.name).to.equal("Gobo shake");
    expect(rangeNeighbours(overlapping, 110).current?.name).to.equal("Gobo shake");
  });
});
