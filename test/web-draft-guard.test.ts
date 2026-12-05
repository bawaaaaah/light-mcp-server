import { expect } from "chai";
import { emptyValue, sameDraft, unordered } from "../web/src/draft-guard.js";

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

  it("takes an empty text, list or object for a missing field", () => {
    expect(sameDraft({ name: "a", notes: "" }, { name: "a" })).to.equal(true);
    expect(sameDraft({ name: "a", subLooks: [] }, { name: "a" })).to.equal(true);
    expect(sameDraft({ name: "a", limits: {} }, { name: "a", limits: undefined })).to.equal(true);
    expect(sameDraft({ members: { fixtures: [], looks: [] } }, {})).to.equal(true);
    expect(sameDraft({ notes: "x" }, {})).to.equal(false);
    expect(emptyValue(0)).to.equal(false);
    expect(emptyValue(false)).to.equal(false);
    expect(emptyValue(null)).to.equal(false);
  });

  it("sorts a list whose order means nothing, by a key when given", () => {
    expect(sameDraft(unordered(["b", "a"]), unordered(["a", "b"]))).to.equal(true);
    expect(unordered(undefined)).to.deep.equal([]);
    const byChannel = (c: { fixture: string; offset: number }) => `${c.fixture}:${c.offset}`;
    expect(unordered([{ fixture: "b", offset: 0 }, { fixture: "a", offset: 2 }], byChannel)).to.deep.equal([{ fixture: "a", offset: 2 }, { fixture: "b", offset: 0 }]);
  });
});
