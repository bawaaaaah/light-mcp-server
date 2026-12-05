import { expect } from "chai";
import { nextPositionName, positionNamed } from "../web/src/position-names.js";

/** The name a pad's « Enregistrer la position » offers (docs/specs/venue-fixtures-stage.md, « Positions nommées »). */
describe("position names: the name a pad saves under", () => {
  const rows = [{ name: "Avant-scène" }, { name: "Position 3" }];
  it("finds a name already taken without case, accents or extra blanks", () => {
    expect(positionNamed(rows, "  AVANT-scene ")).to.equal(rows[0]);
    expect(positionNamed(rows, "Avant")).to.equal(undefined);
    expect(positionNamed(rows, "   ")).to.equal(undefined);
  });
  it("offers the count plus one, raised past a name taken", () => {
    expect(nextPositionName([], "Position")).to.equal("Position 1");
    expect(nextPositionName([{ name: "Face" }], "Position")).to.equal("Position 2");
    expect(nextPositionName(rows, "Position")).to.equal("Position 4");
    expect(nextPositionName([{ name: "a" }, { name: "position 3" }], "Position")).to.equal("Position 4");
  });
});
