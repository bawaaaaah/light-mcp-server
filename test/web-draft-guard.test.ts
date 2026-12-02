import { expect } from "chai";
import { sameDraft } from "../web/src/draft-guard.js";

describe("draft guard (web, pure)", () => {
  it("reads keys in any order and an undefined key as a missing one", () => {
    expect(sameDraft({ name: "a", timing: { every: 1, fade: 0 } }, { timing: { fade: 0, every: 1 }, name: "a" })).to.equal(true);
    expect(sameDraft({ name: "a", palette: undefined }, { name: "a" })).to.equal(true);
  });

  it("sees a changed value, an added key and a reordered list", () => {
    expect(sameDraft({ name: "a" }, { name: "b" })).to.equal(false);
    expect(sameDraft({ name: "a" }, { name: "a", notes: "x" })).to.equal(false);
    expect(sameDraft({ tags: ["x", "y"] }, { tags: ["y", "x"] })).to.equal(false);
    expect(sameDraft({ tags: ["x"] }, { tags: ["x", "y"] })).to.equal(false);
  });

  it("does not take a list for an object with the same keys, nor null for an empty object", () => {
    expect(sameDraft(["a"], { 0: "a" })).to.equal(false);
    expect(sameDraft(null, {})).to.equal(false);
    expect(sameDraft(0, false)).to.equal(false);
  });
});
