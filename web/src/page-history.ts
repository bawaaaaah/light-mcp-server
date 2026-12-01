/**
 * The tab's history as the app keeps it, without the browser: what to do when the browser moves to another entry
 * (the back or forward button, a swipe, an address typed in this tab). The wiring is `hooks/usePageHistory.ts`.
 *
 * Every entry the app writes carries a stamp in `history.state`: its place `n` in the tab's history, counted from the
 * first entry the app stamped (0; a reload keeps the stamps, so it stays the first). A traversal then says how far it went (`n` against the entry shown), and an entry
 * without a stamp is an address typed by hand. The guard is a second entry with the same address, written only when a
 * window opens on the first entry of the app: there, back would leave the document without any event, so the guard
 * gives it an entry of the app to come back from (and a window to close first).
 */
export interface Stamp {
  n: number;
  /** The entry pushed over the first one while a window is open; it goes when the last window closes. */
  guard?: true;
}

/** The stamp of a history entry, if the app wrote it. */
export function stampOf(state: unknown): Stamp | undefined {
  if (typeof state !== "object" || state === null) return undefined;
  const { n, guard } = state as { n?: unknown; guard?: unknown };
  if (typeof n !== "number" || !Number.isInteger(n)) return undefined;
  return guard === true ? { n, guard: true } : { n };
}

/**
 * Where the app opens: on the stamp of the entry (a reload keeps it), else on a first entry (`write`, stamped 0). A
 * guard found there was left by the page before the reload, no window is open over it any more: it is to be dropped.
 */
export function startAt(state: unknown): { here: number; write?: Stamp; drop: boolean } {
  const stamp = stampOf(state);
  if (!stamp) return { here: 0, write: { n: 0 }, drop: false };
  return { here: stamp.n, drop: stamp.guard === true };
}

/**
 * Whether a window opening needs the guard: only on the first entry (back from there leaves the document, with no event
 * to close the window), when no guard is there yet, no traversal of the app's own is under way, and the address is not
 * a sign-in link (never rewritten).
 */
export function needsGuard(at: { here: number; onGuard: boolean; awaiting: boolean; signIn: boolean }): boolean {
  return at.here === 0 && !at.onGuard && !at.awaiting && !at.signIn;
}

/** The guard goes once no window is open over it: back to the entry under it (the same address, the same page). */
export function guardToDrop(stamp: Stamp | undefined, windowOpen: boolean): boolean {
  return stamp?.guard === true && !windowOpen;
}

export interface HistoryPlace {
  /** The place of the entry the page shows. */
  here: number;
  /** A traversal of the app's own is under way, back to this place: its arrival is an echo. */
  expect: number | undefined;
  /** A window is open (an editor, the drawer, a question): it is what a move closes, not the page. */
  windowOpen: boolean;
}

export type Move<P extends string = string> =
  /** The app's own traversal arriving: nothing to do, and no one else hears of it. */
  | { kind: "echo"; here: number }
  /** A window was open: it closes the way its buttons would, and the tab goes back `go` entries to the place it was on. */
  | { kind: "consume"; go: number }
  /** An address typed by hand that names no page: the tab goes back to the entry it was on (the typed one stays ahead). */
  | { kind: "refuse" }
  /** An address typed by hand that names a page: a new entry after the one shown, stamped `here`. */
  | { kind: "typed"; here: number; page: P }
  /** A traversal to another entry of the app: the page it names is shown. */
  | { kind: "moved"; here: number; page: P | undefined };

/**
 * What to do when the browser arrives on an entry (`stamp` and the page its address names, if it names one). The
 * typed address of a page and a traversal show it; a window open is closed in its stead and the tab goes back to the
 * entry it left, so that the history stays as it was (no entry added in front of the ones ahead); a typed address that
 * names no page is undone the same way.
 */
export function moveOn<P extends string>(at: HistoryPlace, stamp: Stamp | undefined, page: P | undefined): Move<P> {
  if (at.expect !== undefined && stamp?.n === at.expect) return { kind: "echo", here: stamp.n };
  // an entry typed by hand is one step ahead of the one shown
  const delta = stamp ? stamp.n - at.here : 1;
  if (at.windowOpen && delta !== 0) return { kind: "consume", go: -delta };
  if (!stamp) return page === undefined ? { kind: "refuse" } : { kind: "typed", here: at.here + 1, page };
  // a stamped entry names a page (the app writes no other); the guard names the page under it
  return { kind: "moved", here: stamp.n, page };
}
