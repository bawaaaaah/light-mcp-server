import { expect } from "chai";
import { partialSummary, type RawClass } from "../../../src/plugins/light/show/partial-look.js";

/**
 * The summary of a partial look (src/plugins/light/show/partial-look.ts): `dimmerWithoutColour` says the look sets a
 * dimmer and no colour, whatever else it writes (decision of 2026-12-01): the editor offers look.dimmerAlone there.
 */
describe("partial looks: a dimmer set without a colour", () => {
  const look = (...classes: RawClass[]) => ({
    technique: { kind: "aucune" },
    channels: { targets: classes.map((_, offset) => ({ fixture: "lyre", offset })) },
  });
  /** One fixture, one channel of each class given. */
  const summary = (...classes: RawClass[]) => partialSummary(look(...classes), (t) => classes[t.offset]!);

  it("holds for a dimmer alone and for a dimmer with a gobo or a move", () => {
    expect(summary("dimmer")).to.include({ kind: "dimmer", dimmerWithoutColour: true });
    expect(summary("dimmer", "machine")).to.include({ kind: "partial", dimmerWithoutColour: true });
    expect(summary("dimmer", "motion")).to.include({ kind: "partial", dimmerWithoutColour: true });
  });

  it("is told fixture by fixture: a colour on another fixture does not hide it", () => {
    const at = (fixture: string, cls: RawClass, offset: number) => ({ fixture, offset, cls });
    const twoFixtures = (...targets: { fixture: string; offset: number; cls: RawClass }[]) =>
      partialSummary({ technique: { kind: "aucune" }, channels: { targets } }, (t) => targets.find((x) => x.fixture === t.fixture && x.offset === t.offset)!.cls);
    expect(twoFixtures(at("lyre", "dimmer", 7), at("bar", "colour", 3))).to.include({ dimmerWithoutColour: true });
    expect(twoFixtures(at("lyre", "dimmer", 7), at("lyre", "colour", 3))).to.include({ dimmerWithoutColour: false });
    expect(twoFixtures(at("lyre", "dimmer", 7), at("lyre", "colour", 3), at("bar", "dimmer", 0))).to.include({ dimmerWithoutColour: true });
  });

  it("does not hold with a colour, or without a dimmer", () => {
    expect(summary("dimmer", "colour")).to.include({ dimmerWithoutColour: false });
    expect(summary("machine")).to.include({ dimmerWithoutColour: false });
    expect(summary("colour")).to.include({ dimmerWithoutColour: false });
  });
});
