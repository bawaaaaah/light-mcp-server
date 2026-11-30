import { expect } from "chai";
import { isFullNegation, labelNamesFunction, namesFunction, tokenise } from "../../../src/plugins/light/venue/range-label.js";

describe("range-label: the token reading of a range's label", () => {
  const kinds = (label: string) => tokenise(label).map((t) => t.kind).join(" ");

  it("splits a label in words, numbers and signs; « _ » and punctuation only separate", () => {
    expect(kinds("Red_Strobe")).to.equal("word word");
    expect(kinds("No strobe to 10,5%. 2")).to.equal("word word word number percent number");
    expect(kinds("No strobe → (10)")).to.equal("word word arrow open number close");
    expect(kinds("Red 0 - 100%")).to.equal("word number dash number percent");
    expect(tokenise("Strôbe").map((t) => (t as { text?: string }).text)).to.deep.equal(["strobe"]);
  });

  it("names a function by a whole word, never by a piece of one", () => {
    for (const label of ["Strobe", "Red strobing", "Auto", "Spinning", "Scanned", "Built-in", "Built in", "Per sec", "10 / s", "Scene 3", "S2L"]) expect(namesFunction(tokenise(label)), label).to.equal(true);
    for (const label of ["Fader", "Showroom", "Autumn", "Spindle", "Wavelength", "Prefade", "Copper secondary", "Red", "CTO 3200 - 5600K"]) expect(namesFunction(tokenise(label)), label).to.equal(false);
  });

  it("accepts a full negation alone, with an index, or ramping to a percentage: nothing else", () => {
    for (const label of ["No strobe", "NO STROBE", "No-strobe", "No strobe 2", "No strobe to 10%", "No strobe to 10,5% (2)", "No strobe to 10%. 2", "Reset P/T fade off"]) expect(isFullNegation(tokenise(label)), label).to.equal(true);
    for (const label of ["No strobe 1-20", "No strobe-10", "No strobe -10", "No strobe → (10)", "No strobe → max", "No strobe to 10", "No strobe 100%", "No strobe 1 2", "Red_Strobe", "Strobe"]) expect(isFullNegation(tokenise(label)), label).to.equal(false);
  });

  it("a label is a function when it names one and no full negation excuses it", () => {
    expect(labelNamesFunction("No strobe")).to.equal(false);
    expect(labelNamesFunction("No strobe 1-20")).to.equal(true);
    expect(labelNamesFunction("Red - Green")).to.equal(false);
  });
});
