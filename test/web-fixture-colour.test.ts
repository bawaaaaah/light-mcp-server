import { expect } from "chai";
import { canvasFixtures, choiceCounts, keptChoices, withChoices } from "../web/src/fixture-colour.js";

/** The look editor's « Couleur par appareil » (web/src/fixture-colour.ts): the fixtures offered, the choices kept, the summary. */
describe("web: the colour choice per fixture of the look editor", () => {
  const range = (from: number, to: number, ...fixtures: string[]) => ({ from, to, targets: fixtures.map((fixture) => ({ fixture, head: -1 })) });

  it("offers the canvas's fixtures once each, in the order of their first cell, and none past its last cell", () => {
    expect(canvasFixtures(4, [range(2, 3, "b"), range(0, 1, "a", "b"), range(4, 6, "past")])).to.deep.equal(["a", "b"]);
  });

  it("leaves out a fixture whose channels have no light (no dimmer, colour, wheel nor shutter), and keeps one not known yet", () => {
    const channels = [
      { id: "smoke", channels: [{ attribute: "effect" }, { attribute: "speed" }] },
      { id: "lamp", channels: [{ attribute: "colorWheel" }, { attribute: "strobe" }] },
      { id: "bar", channels: [{ attribute: "other", color: "red" }] },
    ];
    expect(canvasFixtures(4, [range(0, 0, "smoke"), range(1, 1, "lamp"), range(2, 2, "bar"), range(3, 3, "unknown")], channels)).to.deep.equal(["lamp", "bar", "unknown"]);
  });

  it("keeps only the choices on fixtures offered, and none rather than an empty set", () => {
    expect(keptChoices({ a: "off", gone: "others" }, ["a", "b"])).to.deep.equal({ a: "off" });
    expect(keptChoices({ gone: "off" }, ["a"])).to.equal(undefined);
    expect(keptChoices({ a: "others" }, undefined)).to.deep.equal({ a: "others" }); // the canvas not read yet: all kept
    expect(keptChoices(undefined, ["a"])).to.equal(undefined);
  });

  it("counts the fixtures turned off and those left to the others", () => {
    expect(choiceCounts({ a: "off", b: "off", c: "others" })).to.deep.equal({ off: 2, others: 1 });
    expect(choiceCounts(undefined)).to.deep.equal({ off: 0, others: 0 });
  });

  it("applies the choices to the stage preview by fixture id: black heads for « off », none for « others »", () => {
    const colours = { a: ["#ff0000", "#00ff00"], b: ["#0000ff"], c: ["#ffffff"] };
    expect(withChoices(colours, { a: "off", b: "others" })).to.deep.equal({ a: ["#000000", "#000000"], c: ["#ffffff"] });
    expect(withChoices(colours, undefined)).to.equal(colours);
  });
});
