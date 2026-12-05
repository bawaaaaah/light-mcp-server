import { expect } from "chai";
import { isFullNegation, labelNamesFunction, namesFunction, tokenise } from "../../../src/plugins/light/venue/range-label.js";

describe("range-label: the token reading of a range's label", () => {
  const kinds = (label: string) => tokenise(label).map((t) => t.kind).join(" ");

  it("splits a label in words, numbers and signs; « _ » and punctuation only separate", () => {
    expect(kinds("Red_Strobe")).to.equal("word sep word");
    expect(kinds("No strobe to 10,5%. 2")).to.equal("word word word number percent sep number");
    expect(kinds("No strobe → (10)")).to.equal("word word arrow open number close");
    expect(kinds("Red 0 - 100%")).to.equal("word number dash number percent");
    // no character is dropped: a symbol or a word of another script is a token that breaks a negation
    expect(kinds("No strobe \u6700\u5927")).to.equal("word word word"); // a word of another script: no function, no safe word
    expect(kinds("Red \u00b7 Strobe")).to.equal("word other word");
    expect(kinds("No strobe \u279c 10")).to.equal("word word arrow number");
    expect(kinds("No strobe \u2011 10")).to.equal("word word dash number");
    expect(tokenise("\uff33\uff34\uff32\uff2f\uff22\uff25").map((t) => (t as { text?: string }).text)).to.deep.equal(["strobe"]);
    expect(tokenise("Strôbe").map((t) => (t as { text?: string }).text)).to.deep.equal(["strobe"]);
  });

  it("names a function by a whole word, never by a piece of one", () => {
    for (const label of ["Strobe", "Red strobing", "Auto", "Spinning", "Scanned", "Built-in", "Built in", "Per sec", "10 / s", "Scene 3", "S2L", "Red 10\uff28\uff5a", "\u3390", "Red \u00b7 Strobe", "Cycling"]) expect(namesFunction(tokenise(label)), label).to.equal(true);
    for (const label of ["Fader", "Showroom", "Autumn", "Spindle", "Wavelength", "Prefade", "Copper secondary", "Red", "CTO 3200 - 5600K", "Red per section", "S2Light blue", "Cyclamen pink"]) expect(namesFunction(tokenise(label)), label).to.equal(false);
  });

  it("recognises time phrases and complete speed ramps as functions", () => {
    for (const label of [
      "Red or Step Time when Custom 1-10 in Channel 8 is active",
      "0 - 100% (or STEP TIME when Custom 1-10 is activated)",
      "Red 0 - 100 % / slow → fast",
      "Green 0 - 100 % / slow → fast",
      "Fade time", "Run time", "Running time", "Hold time", "Chase time",
      "slow - fast", "slow to fast", "fast → slow",
    ]) expect(labelNamesFunction(label), label).to.equal(true);
    for (const label of ["Red 0 - 100%", "Time", "Red slow", "Fast red", "Hold", "Step", "slow / fast", "slow - slow"]) {
      expect(labelNamesFunction(label), label).to.equal(false);
    }
  });

  it("accepts a full negation alone, with an index, or ramping to a percentage: nothing else", () => {
    for (const label of ["No strobe", "NO STROBE", "No-strobe", "No strobe 2", "No strobe to 10%", "No strobe to 10,5% (2)", "No strobe to 10%. 2", "Reset P/T fade off"]) expect(isFullNegation(tokenise(label)), label).to.equal(true);
    for (const label of ["No strobe 1-20", "No strobe-10", "No strobe -10", "No strobe → (10)", "No strobe → max", "No strobe to 10", "No strobe 100%", "No strobe 1 2", "No strobe - (10)", "No strobe \u279c 10", "No strobe \u2011 10", "No strobe \u6700\u5927", "No strobe 2.5", "Red_Strobe", "Strobe"]) expect(isFullNegation(tokenise(label)), label).to.equal(false);
  });

  it("a label is a function when it names one and no full negation excuses it", () => {
    expect(labelNamesFunction("No strobe")).to.equal(false);
    expect(labelNamesFunction("No strobe 1-20")).to.equal(true);
    expect(labelNamesFunction("Red - Green")).to.equal(false);
  });
});
