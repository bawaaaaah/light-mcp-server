import { expect } from "chai";
import { awaitedEcho, ECHO_MS, entryAdded, guardAfterArrival, guardToDrop, moveOn, needsGuard, stampOf, startAt } from "../web/src/page-history.js";

describe("page history", () => {
  const S = "series-a";
  const at = (here: number, { windowOpen = false, expecting, added = false }: { windowOpen?: boolean; expecting?: number; added?: boolean } = {}) => ({ here, series: S, windowOpen, expect: expecting, added });
  const st = (n: number) => ({ n, s: S });

  it("reads only the stamps the app writes", () => {
    expect(stampOf(null)).to.equal(undefined);
    expect(stampOf({ n: "1", s: S })).to.equal(undefined);
    expect(stampOf({ n: 1.5, s: S })).to.equal(undefined);
    // a stamp of an older version, with no series
    expect(stampOf({ n: 2 })).to.equal(undefined);
    expect(stampOf({ n: 2, s: S })).to.deep.equal({ n: 2, s: S });
    expect(stampOf({ n: 1, s: S, guard: true })).to.deep.equal({ n: 1, s: S, guard: true });
  });

  it("a traversal shows the page its entry names", () => {
    expect(moveOn(at(2), st(1), "songs")).to.deep.equal({ kind: "moved", here: 1, page: "songs" });
  });

  it("with a window open, back and forward go back to the entry the tab was on", () => {
    expect(moveOn(at(1, { windowOpen: true }), st(0), "live")).to.deep.equal({ kind: "consume", go: 1 });
    expect(moveOn(at(1, { windowOpen: true }), st(2), "show")).to.deep.equal({ kind: "consume", go: -1 });
    expect(moveOn(at(3, { windowOpen: true }), st(1), "live")).to.deep.equal({ kind: "consume", go: 2 });
  });

  it("an arrival on the entry shown, a window open, moves nothing (a late echo must not go 0, a reload)", () => {
    expect(moveOn(at(2, { windowOpen: true }), st(2), "show")).to.deep.equal({ kind: "moved", here: 2, page: "show" });
  });

  it("an address typed by hand (a new entry) is stamped after the one shown, or undone when it names no page", () => {
    expect(moveOn(at(1, { added: true }), undefined, "settings")).to.deep.equal({ kind: "typed", here: 2, page: "settings" });
    expect(moveOn(at(1, { added: true }), undefined, undefined)).to.deep.equal({ kind: "refuse" });
    expect(moveOn(at(1, { windowOpen: true, added: true }), undefined, "settings")).to.deep.equal({ kind: "consume", go: -1 });
  });

  it("an entry whose direction is unknown moves the tab nowhere: it is adopted", () => {
    // no stamp, and not a new entry: an entry of an older version, or one a sign-in link set back to null
    expect(moveOn(at(2), undefined, "songs")).to.deep.equal({ kind: "adopt", stamp: undefined, page: "songs" });
    expect(moveOn(at(2, { windowOpen: true }), undefined, "songs")).to.deep.equal({ kind: "adopt", stamp: undefined, page: "songs" });
    expect(moveOn(at(2, { windowOpen: true }), undefined, undefined)).to.deep.equal({ kind: "adopt", stamp: undefined, page: undefined });
    // another series: its places say nothing of this one's, the same place included
    const other = { n: 1, s: "series-b" };
    expect(moveOn(at(2, { windowOpen: true }), other, "live")).to.deep.equal({ kind: "adopt", stamp: other, page: "live" });
    expect(moveOn(at(1, { expecting: 1 }), other, "live")).to.deep.equal({ kind: "adopt", stamp: other, page: "live" });
  });

  it("the app's own traversal arriving is an echo, window or not; another arrival is not", () => {
    expect(moveOn(at(2, { windowOpen: true, expecting: 2 }), st(2), "show")).to.deep.equal({ kind: "echo", here: 2 });
    expect(moveOn(at(2, { expecting: 2 }), st(1), "songs")).to.deep.equal({ kind: "moved", here: 1, page: "songs" });
    // an entry with no stamp is never the echo awaited
    expect(moveOn(at(1, { expecting: 0, added: true }), undefined, "songs")).to.deep.equal({ kind: "typed", here: 2, page: "songs" });
  });

  it("a traversal of its own is awaited only a while: one past the ends of the history never arrives", () => {
    expect(awaitedEcho(undefined, 10)).to.equal(undefined);
    expect(awaitedEcho({ n: 3, at: 1000 }, 1000 + ECHO_MS - 1)).to.equal(3);
    expect(awaitedEcho({ n: 3, at: 1000 }, 1000 + ECHO_MS)).to.equal(undefined);
  });

  it("opens on the stamp a reload kept, else on a first entry of a new series; a guard reloaded is dropped", () => {
    expect(startAt(null, "fresh")).to.deep.equal({ here: 0, series: "fresh", write: { n: 0, s: "fresh" }, drop: false });
    expect(startAt({ n: 3, s: S }, "fresh")).to.deep.equal({ here: 3, series: S, drop: false });
    expect(startAt({ n: 1, s: S, guard: true }, "fresh")).to.deep.equal({ here: 1, series: S, drop: true });
    // a stamp of an older version is no stamp: a new series
    expect(startAt({ n: 4 }, "fresh")).to.deep.equal({ here: 0, series: "fresh", write: { n: 0, s: "fresh" }, drop: false });
  });

  it("guards the first entry only, once, and never over a traversal of its own or a sign-in link", () => {
    const first = { here: 0, atStake: true, onGuard: false, awaiting: false, signIn: false };
    expect(needsGuard(first)).to.equal(true);
    // the first entry after a reload made elsewhere is still 0: no other place counts as the first
    expect(needsGuard({ ...first, here: 3 })).to.equal(false);
    expect(needsGuard({ ...first, onGuard: true })).to.equal(false);
    expect(needsGuard({ ...first, awaiting: true })).to.equal(false);
    expect(needsGuard({ ...first, signIn: true })).to.equal(false);
    // only a window that may lose something: the drawer alone pushes none (its guard would wipe the entries ahead)
    expect(needsGuard({ ...first, atStake: false })).to.equal(false);
  });

  it("drops the guard only once no window is over it", () => {
    expect(guardToDrop({ n: 1, s: S, guard: true }, false)).to.equal(true);
    expect(guardToDrop({ n: 1, s: S, guard: true }, true)).to.equal(false);
    expect(guardToDrop({ n: 1, s: S }, false)).to.equal(false);
    expect(guardToDrop(undefined, false)).to.equal(false);
  });

  it("after an arrival that keeps the page, a window still open gets the guard, else the guard goes", () => {
    expect(guardAfterArrival(true)).to.equal("ensure");
    expect(guardAfterArrival(false)).to.equal("drop");
  });

  it("a new entry is told by the Navigation API where there is one, else by the history having grown", () => {
    // typed after a back: the length stays, the API still says push
    expect(entryAdded({ api: true, type: "push" }, false)).to.equal(true);
    expect(entryAdded({ api: true, type: "traverse" }, true)).to.equal(false);
    expect(entryAdded({ api: true, type: undefined }, true)).to.equal(false);
    expect(entryAdded({ api: false, type: undefined }, true)).to.equal(true);
    expect(entryAdded({ api: false, type: undefined }, false)).to.equal(false);
  });
});
