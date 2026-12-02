import { expect } from "chai";
import { controlsNoHead, padTarget } from "../web/src/pad-target.js";

/** The heads an XY pad controls (web/src/pad-target.ts): an empty target would read as every head on the server. */
describe("XY pad target (web)", () => {
  it("a head, else a group, else every head", () => {
    expect(padTarget("a", undefined)).to.deep.equal({ fixtures: ["a"] });
    expect(padTarget("a", "g")).to.deep.equal({ fixtures: ["a"] });
    expect(padTarget(undefined, "g")).to.deep.equal({ group: "g" });
    expect(padTarget(undefined, undefined)).to.deep.equal({});
  });

  it("a head asked but not known yet controls no head, never every head", () => {
    expect(padTarget("", undefined)).to.deep.equal({ fixtures: [] });
    expect(padTarget("", "g")).to.deep.equal({ fixtures: [] });
  });

  it("only a pad that names its heads and has none controls no head", () => {
    expect(controlsNoHead(padTarget("", undefined))).to.equal(true);
    expect(controlsNoHead(padTarget("a", undefined))).to.equal(false);
    expect(controlsNoHead(padTarget(undefined, "g"))).to.equal(false);
    expect(controlsNoHead(padTarget(undefined, undefined))).to.equal(false);
  });
});
