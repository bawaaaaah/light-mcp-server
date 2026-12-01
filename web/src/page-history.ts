/**
 * The tab's history as the app keeps it, without the browser: what to do when the browser moves to another entry
 * (the back or forward button, a swipe, an address typed in this tab). The wiring is `hooks/usePageHistory.ts`.
 *
 * Every entry the app writes carries a stamp in `history.state`: its place `n` in the tab's history, counted from the
 * first entry the app stamped (0; a reload keeps the stamps, so it stays the first), and the series `s` those places
 * belong to. A traversal within the series says how far it went (`n` against the entry shown). An entry without a stamp
 * (an address typed by hand, a tab of an older version, a sign-in link that set the state back to null) or of another
 * series says nothing of its direction. The guard is a second entry with the same address, written only when a window
 * opens on the first entry: there, back would leave the document without any event, so the guard gives it an entry of
 * the app to come back from (and a window to close first).
 */
export interface Stamp {
  n: number;
  /** The series: places are only compared within one (drawn when the app opens on an entry with no stamp). */
  s: string;
  /** The entry pushed over the first one while a window is open; it goes when the last window closes. */
  guard?: true;
}

/** The stamp of a history entry, if the app wrote it. */
export function stampOf(state: unknown): Stamp | undefined {
  if (typeof state !== "object" || state === null) return undefined;
  const { n, s, guard } = state as { n?: unknown; s?: unknown; guard?: unknown };
  if (typeof n !== "number" || !Number.isInteger(n) || typeof s !== "string" || !s) return undefined;
  return guard === true ? { n, s, guard: true } : { n, s };
}

/**
 * Where the app opens: on the stamp of the entry (a reload keeps it), else on a first entry of a new series `fresh`
 * (`write`, stamped 0). A guard found there was left by the page before the reload, no window is open over it any more:
 * it is to be dropped.
 */
export function startAt(state: unknown, fresh: string): { here: number; series: string; write?: Stamp; drop: boolean } {
  const stamp = stampOf(state);
  if (!stamp) return { here: 0, series: fresh, write: { n: 0, s: fresh }, drop: false };
  return { here: stamp.n, series: stamp.s, drop: stamp.guard === true };
}

/**
 * Whether the guard is needed: a window that may lose something (a draft, a question: `atStake`; never the drawer, whose
 * guard would only wipe the entries ahead) is open on the first entry (back from there leaves the document, with no
 * event to close the window), no guard is there yet, no traversal of the app's own is under way, and the address is not
 * a sign-in link (never rewritten).
 */
export function needsGuard(at: { here: number; atStake: boolean; onGuard: boolean; awaiting: boolean; signIn: boolean }): boolean {
  return at.atStake && at.here === 0 && !at.onGuard && !at.awaiting && !at.signIn;
}

/** The guard goes once no window is open over it: back to the entry under it (the same address, the same page). */
export function guardToDrop(stamp: Stamp | undefined, windowOpen: boolean): boolean {
  return stamp?.guard === true && !windowOpen;
}

/**
 * After an arrival that leaves the page where it is (the app's own traversal, an entry adopted): a window still open
 * there needs the guard (it may now stand on the first entry), else a guard there goes.
 */
export function guardAfterArrival(windowOpen: boolean): "ensure" | "drop" {
  return windowOpen ? "ensure" : "drop";
}

/**
 * How long a traversal of the app's own is awaited. A `history.go` past the ends of the history does nothing and fires
 * no event: the place it named must not stay awaited, to be taken later for an echo. An echo later than this is read as
 * any arrival, which is harmless: it comes back to the entry shown, or under the guard.
 */
export const ECHO_MS = 1000;

/** The place awaited from a traversal of the app's own (`expect`, written at `at`), while it may still arrive. */
export function awaitedEcho(expect: { n: number; at: number } | undefined, now: number): number | undefined {
  return expect && now - expect.at < ECHO_MS ? expect.n : undefined;
}

export interface HistoryPlace {
  /** The place of the entry the page shows, and its series. */
  here: number;
  series: string;
  /** A traversal of the app's own is under way, back to this place: its arrival is an echo. */
  expect: number | undefined;
  /** A window is open (an editor, the drawer, a question): it is what a move closes, not the page. */
  windowOpen: boolean;
  /** The entry arrived on was just added (an address typed in the tab): see `entryAdded`. */
  added: boolean;
}

/**
 * Whether the entry arrived on was just added by a navigation (an address typed in the tab, even after a back that left
 * entries ahead) rather than reached by a traversal. The Navigation API says it where the browser has it (Chromium,
 * WebKit; outside a secure context too): the `navigate` event before the arrival is a `push`. Without it, the history
 * having grown is the only sign, and it misses an address typed after a back (the entries ahead are replaced, the length
 * stays) or once the history is at the browser's cap.
 */
export function entryAdded(navigation: { api: boolean; type: string | undefined }, grew: boolean): boolean {
  return navigation.api ? navigation.type === "push" : grew;
}

export type Move<P extends string = string> =
  /** The app's own traversal arriving: nothing to do. */
  | { kind: "echo"; here: number }
  /** A window was open: it closes the way its buttons would, and the tab goes back `go` entries to the place it was on. */
  | { kind: "consume"; go: number }
  /** An address typed by hand that names no page: the tab goes back to the entry it was on (the typed one stays ahead). */
  | { kind: "refuse" }
  /** An address typed by hand that names a page: a new entry after the one shown, stamped `here`. */
  | { kind: "typed"; here: number; page: P }
  /** A traversal to another entry of the app: the page it names is shown. */
  | { kind: "moved"; here: number; page: P | undefined }
  /**
   * An entry whose direction is unknown (no stamp and not just added, or another series): no traversal is made from it.
   * The entry is taken as the one shown (its stamp, or a new series): its page is shown, or the window open is closed
   * in its stead.
   */
  | { kind: "adopt"; stamp: Stamp | undefined; page: P | undefined };

/**
 * What to do when the browser arrives on an entry (`stamp` and the page its address names, if it names one). The
 * typed address of a page and a traversal show it; a window open is closed in its stead and the tab goes back to the
 * entry it left, so that the history stays as it was (no entry added in front of the ones ahead); a typed address that
 * names no page is undone the same way. Where the direction is unknown, nothing moves the tab.
 */
export function moveOn<P extends string>(at: HistoryPlace, stamp: Stamp | undefined, page: P | undefined): Move<P> {
  const known = stamp?.s === at.series ? stamp : undefined;
  if (known && at.expect !== undefined && known.n === at.expect) return { kind: "echo", here: known.n };
  if (known) {
    const delta = known.n - at.here;
    if (at.windowOpen && delta !== 0) return { kind: "consume", go: -delta };
    // a stamped entry names a page (the app writes no other); the guard names the page under it
    return { kind: "moved", here: known.n, page };
  }
  // an entry with no stamp that was just added is an address typed by hand, one step ahead of the one shown
  if (!stamp && at.added) {
    if (at.windowOpen) return { kind: "consume", go: -1 };
    return page === undefined ? { kind: "refuse" } : { kind: "typed", here: at.here + 1, page };
  }
  return { kind: "adopt", stamp, page };
}
