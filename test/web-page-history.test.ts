import { expect } from "chai";
import { moveOn, stampOf } from "../web/src/page-history.js";

describe("page history", () => {
  const at = (here: number, windowOpen = false, expecting?: number) => ({ here, windowOpen, expect: expecting });

  it("reads only the stamps the app writes", () => {
    expect(stampOf(null)).to.equal(undefined);
    expect(stampOf({ n: "1" })).to.equal(undefined);
    expect(stampOf({ n: 1.5 })).to.equal(undefined);
    expect(stampOf({ n: 2 })).to.deep.equal({ n: 2 });
    expect(stampOf({ n: 1, guard: true })).to.deep.equal({ n: 1, guard: true });
  });

  it("a traversal shows the page its entry names", () => {
    expect(moveOn(at(2), { n: 1 }, "songs")).to.deep.equal({ kind: "moved", here: 1, page: "songs" });
  });

  it("with a window open, back and forward go back to the entry the tab was on", () => {
    expect(moveOn(at(1, true), { n: 0 }, "live")).to.deep.equal({ kind: "consume", go: 1 });
    expect(moveOn(at(1, true), { n: 2 }, "show")).to.deep.equal({ kind: "consume", go: -1 });
    expect(moveOn(at(3, true), { n: 1 }, "live")).to.deep.equal({ kind: "consume", go: 2 });
  });

  it("an address typed by hand is a new entry, or undone when it names no page", () => {
    expect(moveOn(at(1), undefined, "settings")).to.deep.equal({ kind: "typed", here: 2, page: "settings" });
    expect(moveOn(at(1), undefined, undefined)).to.deep.equal({ kind: "refuse" });
    expect(moveOn(at(1, true), undefined, "settings")).to.deep.equal({ kind: "consume", go: -1 });
  });

  it("the app's own traversal arriving is an echo, window or not; another arrival is not", () => {
    expect(moveOn(at(2, true, 2), { n: 2 }, "show")).to.deep.equal({ kind: "echo", here: 2 });
    expect(moveOn(at(2, false, 2), { n: 1 }, "songs")).to.deep.equal({ kind: "moved", here: 1, page: "songs" });
  });
});
