import { useEffect } from "react";
import { SIGN_IN_LINK } from "../api";
import type { Page } from "../app-context";
import { isPage } from "../nav";
import { guardToDrop, moveOn, needsGuard, stampOf, startAt, type Stamp } from "../page-history";
import { closeTopDialog, watchWindows, windowOpen } from "./useDialogBehaviour";

/** The tab's history as the app wrote it (the rules are in `page-history.ts`): one per document. */
const place = {
  started: false,
  /** The place of the entry shown (0: the first entry the app stamped, back from it leaves the document). */
  here: 0,
  /** A traversal of the app's own is under way, back to this place. */
  expect: undefined as number | undefined,
};

function write(how: "push" | "replace", stamp: Stamp | null, address?: string): void {
  if (how === "push") history.pushState(stamp, "", address);
  else history.replaceState(stamp, "", address);
}

/** Goes `go` entries back to the entry shown, the arrival being heard as an echo. */
function goBackTo(go: number): void {
  place.expect = place.here;
  history.go(go);
}

/** The guard has done its work once no window is open: back to the entry under it (the same address, the same page). */
function dropGuard(): void {
  if (!guardToDrop(stampOf(history.state), windowOpen())) return;
  place.expect = place.here - 1;
  history.back();
}

/** A window open on the first entry: the guard is pushed over it, so that back has an entry of the app to come back from. */
function ensureGuard(): void {
  if (!needsGuard({ here: place.here, onGuard: stampOf(history.state)?.guard === true, awaiting: place.expect !== undefined, signIn: SIGN_IN_LINK.test(location.hash) })) return;
  place.here += 1;
  write("push", { n: place.here, guard: true });
}

function start(): void {
  if (place.started) return;
  place.started = true;
  // a reload keeps the stamps: the entry it reloaded is where the app opens, and the first entry stays the first
  const at = startAt(history.state);
  if (at.write) write("replace", at.write);
  place.here = at.here;
  watchWindows((open) => {
    if (open) ensureGuard();
    // after the effects of the same commit: a page chosen in the drawer has taken the guard's place by then
    else queueMicrotask(dropGuard);
  });
  // a guard reloaded has no window over it any more
  if (at.drop) dropGuard();
}

/**
 * The page and the address kept together. A page chosen in the app is a new entry (an address with no page is given its
 * page in place); the back and forward buttons, a swipe and an address typed in this tab show the page the entry names,
 * or close the window that is open, the tab going back to where it was. Escape is not concerned: it is the window's.
 */
export function usePageHistory(page: Page, setPage: (page: Page) => void): void {
  useEffect(() => {
    start();
    const hash = location.hash.slice(1);
    if (hash === page) return;
    const stamp = stampOf(history.state);
    // a page chosen as the window that pushed the guard closes (the drawer): it takes the guard's place, nothing to drop
    if (stamp?.guard) write("replace", { n: stamp.n }, `#${page}`);
    else if (isPage(hash)) {
      place.here += 1;
      write("push", { n: place.here }, `#${page}`);
    }
    // an address with no page (the first visit, or a stray one) is given its page in place: a new entry would make the first back do nothing
    else history.replaceState(history.state, "", `#${page}`);
  }, [page]);

  useEffect(() => {
    start();
    // Every move of the browser in this tab, typed address included, fires `popstate` (before `hashchange` when the
    // address changes): it is decided here.
    const arrive = (e: PopStateEvent) => {
      // a sign-in link pasted into this tab: api.ts reloads the page to read it, and it must reach the reload as it is
      if (SIGN_IN_LINK.test(location.hash)) return;
      const hash = location.hash.slice(1);
      const move = moveOn({ here: place.here, expect: place.expect, windowOpen: windowOpen() }, stampOf(e.state), isPage(hash) ? hash : undefined);
      place.expect = undefined;
      switch (move.kind) {
        case "echo":
          place.here = move.here;
          dropGuard();
          return;
        case "consume":
          // a window is open (an editor, the drawer, a question): it closes the way its own buttons would (asking before a
          // draft is lost), and the tab goes back to the entry it was on, the entries ahead kept as they were
          closeTopDialog();
          goBackTo(move.go);
          return;
        case "refuse":
          // an address that names no page: one back undoes it, and the page before is one back away again
          goBackTo(-1);
          return;
        case "typed":
          place.here = move.here;
          write("replace", { n: move.here });
          setPage(move.page);
          return;
        case "moved":
          place.here = move.here;
          // a page the role may not open is shown reserved, as at a reload
          if (move.page) setPage(move.page);
          dropGuard();
          return;
      }
    };
    window.addEventListener("popstate", arrive);
    return () => window.removeEventListener("popstate", arrive);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `setPage` is React's state setter, the same for the app's life
  }, []);
}
