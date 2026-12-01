import { useEffect } from "react";
import { SIGN_IN_LINK } from "../api";
import type { Page } from "../app-context";
import { PAGES } from "../nav";
import { moveOn, stampOf, type Stamp } from "../page-history";
import { closeTopDialog, watchWindows, windowOpen } from "./useDialogBehaviour";

/** The tab's history as the app wrote it (the rules are in `page-history.ts`): one per document. */
const place = {
  started: false,
  /** The place of the entry shown, and of the entry the app was opened on (back from it leaves the document). */
  here: 0,
  origin: 0,
  /** A traversal of the app's own is under way, back to this place. */
  expect: undefined as number | undefined,
  /** The `hashchange` events still to come after traversals of the app's own: no one else hears of them. */
  hashEchoes: 0,
  /** The address of the entry shown: a traversal that changes it is followed by a `hashchange`. */
  shown: "",
};

const isPage = (name: string): name is Page => PAGES.includes(name as Page);

function write(how: "push" | "replace", stamp: Stamp | null, address?: string): void {
  if (how === "push") history.pushState(stamp, "", address);
  else history.replaceState(stamp, "", address);
  place.shown = location.hash;
}

/** Goes `go` entries back to the entry shown, the arrival being heard as an echo. */
function goBackTo(go: number): void {
  place.expect = place.here;
  history.go(go);
}

/** The guard has done its work once no window is open: back to the entry under it (the same address, the same page). */
function dropGuard(): void {
  if (!stampOf(history.state)?.guard || windowOpen()) return;
  place.expect = place.here - 1;
  history.back();
}

function start(): void {
  if (place.started) return;
  place.started = true;
  // a reload keeps the stamps: the entry it reloaded is where the app opens, and a guard left there is a page again
  const stamp = stampOf(history.state);
  const n = stamp?.n ?? 0;
  if (!stamp || stamp.guard) write("replace", { n });
  place.here = place.origin = n;
  place.shown = location.hash;
  watchWindows((open) => {
    if (open) {
      // only the first entry needs a guard: from any other, back stays in the app and its event closes the window
      if (place.here !== place.origin || place.expect !== undefined || stampOf(history.state)?.guard || SIGN_IN_LINK.test(location.hash)) return;
      place.here += 1;
      write("push", { n: place.here, guard: true });
      return;
    }
    // after the effects of the same commit: a page chosen in the drawer has taken the guard's place by then
    queueMicrotask(dropGuard);
  });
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
    else write("replace", stamp ?? null, `#${page}`);
  }, [page]);

  useEffect(() => {
    start();
    // Every move of the browser in this tab, typed address included, fires `popstate` first (then `hashchange` if the
    // address changed): it is decided here, and the app's own traversals are heard by no one else (an echo is not a move of the user).
    const arrive = (e: PopStateEvent) => {
      // a sign-in link pasted into this tab: api.ts reloads the page to read it, and it must reach the reload as it is
      if (SIGN_IN_LINK.test(location.hash)) return;
      const changed = location.hash !== place.shown;
      place.shown = location.hash;
      const hash = location.hash.slice(1);
      const move = moveOn({ here: place.here, expect: place.expect, windowOpen: windowOpen() }, stampOf(e.state), isPage(hash) ? hash : undefined);
      place.expect = undefined;
      const hush = () => {
        e.stopImmediatePropagation();
        if (changed) place.hashEchoes += 1;
      };
      switch (move.kind) {
        case "echo":
          place.here = move.here;
          hush();
          dropGuard();
          return;
        case "consume":
          // a window is open (an editor, the drawer, a question): it closes the way its own buttons would (asking before a
          // draft is lost), and the tab goes back to the entry it was on, the entries ahead kept as they were
          closeTopDialog();
          hush();
          goBackTo(move.go);
          return;
        case "refuse":
          // an address that names no page: one back undoes it, and the page before is one back away again
          hush();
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
    const heard = (e: HashChangeEvent) => {
      if (SIGN_IN_LINK.test(location.hash) || place.hashEchoes === 0) return;
      place.hashEchoes -= 1;
      e.stopImmediatePropagation();
    };
    // capture: before any other listener of the window
    window.addEventListener("popstate", arrive, true);
    window.addEventListener("hashchange", heard, true);
    return () => {
      window.removeEventListener("popstate", arrive, true);
      window.removeEventListener("hashchange", heard, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `setPage` is React's state setter, the same for the app's life
  }, []);
}
