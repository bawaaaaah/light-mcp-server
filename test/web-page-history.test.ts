import { expect } from "chai";
import { guardToDrop, moveOn, needsGuard, stampOf, startAt } from "../web/src/page-history.js";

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

  it("opens on the stamp a reload kept, else on a first entry; a guard reloaded is dropped", () => {
    expect(startAt(null)).to.deep.equal({ here: 0, write: { n: 0 }, drop: false });
    expect(startAt({ n: 3 })).to.deep.equal({ here: 3, drop: false });
    expect(startAt({ n: 1, guard: true })).to.deep.equal({ here: 1, drop: true });
  });

  it("guards the first entry only, once, and never over a traversal of its own or a sign-in link", () => {
    const first = { here: 0, onGuard: false, awaiting: false, signIn: false };
    expect(needsGuard(first)).to.equal(true);
    // the first entry after a reload made elsewhere is still 0: no other place counts as the first
    expect(needsGuard({ ...first, here: 3 })).to.equal(false);
    expect(needsGuard({ ...first, onGuard: true })).to.equal(false);
    expect(needsGuard({ ...first, awaiting: true })).to.equal(false);
    expect(needsGuard({ ...first, signIn: true })).to.equal(false);
  });

  it("drops the guard only once no window is over it", () => {
    expect(guardToDrop({ n: 1, guard: true }, false)).to.equal(true);
    expect(guardToDrop({ n: 1, guard: true }, true)).to.equal(false);
    expect(guardToDrop({ n: 1 }, false)).to.equal(false);
    expect(guardToDrop(undefined, false)).to.equal(false);
  });
});
