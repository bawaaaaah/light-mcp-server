import { useEffect, useRef } from "react";
import { SIGN_IN_LINK } from "../api";
import type { Page } from "../app-context";
import { isPage } from "../nav";
import { awaitedEcho, entryAdded, guardAfterArrival, guardToDrop, moveOn, needsGuard, stampOf, startAt, type Stamp } from "../page-history";
import { closeTopDialog, guardedWindowOpen, watchWindows, windowOpen } from "./useDialogBehaviour";

/** The tab's history as the app wrote it (the rules are in `page-history.ts`): one per document. */
const place = {
  started: false,
  /** The place of the entry shown (0: the first entry the app stamped, back from it leaves the document), and its series. */
  here: 0,
  series: "",
  /** A traversal of the app's own is under way, back to this place (since `at`). */
  expect: undefined as { n: number; at: number } | undefined,
  /** The history's length at the last look: grown on an arrival, the entry was just typed (without the Navigation API). */
  length: 0,
  /** The kind of the last navigation the Navigation API told of (`push`, `traverse`…), read and cleared on each arrival. */
  navigated: undefined as string | undefined,
};

/** The browser's Navigation API, where it has one: only its `navigate` event is used. */
const navigationApi = (): EventTarget | undefined => (window as { navigation?: EventTarget }).navigation;

/** A series no other tab or older page of this tab has drawn (`crypto.randomUUID` needs a secure context, a LAN address is not one). */
const newSeries = (): string => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

function write(how: "push" | "replace", stamp: Stamp, address?: string): void {
  if (how === "push") history.pushState(stamp, "", address);
  else history.replaceState(stamp, "", address);
  place.length = history.length;
}

const stampHere = (more: Partial<Stamp> = {}): Stamp => ({ n: place.here, s: place.series, ...more });

/** Goes `go` entries back, to the entry of place `to`, its arrival being heard as an echo. */
function travel(go: number, to: number): void {
  place.expect = { n: to, at: performance.now() };
  history.go(go);
}

/** The guard has done its work once no window is open: back to the entry under it (the same address, the same page). */
function dropGuard(): void {
  if (!guardToDrop(stampOf(history.state), windowOpen())) return;
  travel(-1, place.here - 1);
}

/** After an arrival that leaves the page where it is: the guard pushed again under a window still open, else dropped. */
function settleGuard(): void {
  if (guardAfterArrival(windowOpen()) === "ensure") ensureGuard();
  else dropGuard();
}

/** A window that may lose something open on the first entry: the guard is pushed over it, so that back has an entry of the app to come back from. */
function ensureGuard(): void {
  const awaiting = awaitedEcho(place.expect, performance.now()) !== undefined;
  if (!needsGuard({ here: place.here, atStake: guardedWindowOpen(), onGuard: stampOf(history.state)?.guard === true, awaiting, signIn: SIGN_IN_LINK.test(location.hash) })) return;
  place.here += 1;
  write("push", stampHere({ guard: true }));
}

function start(): void {
  if (place.started) return;
  place.started = true;
  // a reload keeps the stamps: the entry it reloaded is where the app opens, and the first entry stays the first
  const at = startAt(history.state, newSeries());
  place.here = at.here;
  place.series = at.series;
  if (at.write) write("replace", at.write);
  place.length = history.length;
  // `navigate` comes before the `popstate` of the same move: it says whether the entry is a new one or a traversal
  navigationApi()?.addEventListener("navigate", (e) => {
    place.navigated = (e as Event & { navigationType?: string }).navigationType;
  });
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
  const shown = useRef(page);
  shown.current = page;
  useEffect(() => {
    start();
    const hash = location.hash.slice(1);
    if (hash === page) return;
    const stamp = stampOf(history.state);
    // a page chosen as the window that pushed the guard closes (the drawer): it takes the guard's place, nothing to drop
    if (stamp?.guard) write("replace", { n: stamp.n, s: stamp.s }, `#${page}`);
    else if (isPage(hash)) {
      place.here += 1;
      write("push", stampHere(), `#${page}`);
    }
    // an address with no page (the first visit, or a stray one) is given its page in place: a new entry would make the first back do nothing
    else history.replaceState(history.state, "", `#${page}`);
  }, [page]);

  useEffect(() => {
    start();
    // Every move of the browser in this tab, typed address included, fires `popstate` (before `hashchange` when the
    // address changes): it is decided here.
    const arrive = (e: PopStateEvent) => {
      const navigated = place.navigated;
      place.navigated = undefined;
      // a sign-in link pasted into this tab: api.ts reloads the page to read it, and it must reach the reload as it is
      if (SIGN_IN_LINK.test(location.hash)) return;
      const hash = location.hash.slice(1);
      const added = entryAdded({ api: navigationApi() !== undefined, type: navigated }, history.length > place.length);
      place.length = history.length;
      const expect = awaitedEcho(place.expect, performance.now());
      place.expect = undefined;
      const move = moveOn({ here: place.here, series: place.series, expect, windowOpen: windowOpen(), added }, stampOf(e.state), isPage(hash) ? hash : undefined);
      switch (move.kind) {
        case "echo":
          place.here = move.here;
          // a window opened again while the guard was going (back on the first entry): it needs the guard again
          settleGuard();
          return;
        case "consume":
          // a window is open (an editor, the drawer, a question): it closes the way its own buttons would (asking before a
          // draft is lost), and the tab goes back to the entry it was on, the entries ahead kept as they were
          closeTopDialog();
          travel(move.go, place.here);
          return;
        case "refuse":
          // an address that names no page: one back undoes it, and the page before is one back away again
          travel(-1, place.here);
          return;
        case "typed":
          place.here = move.here;
          write("replace", stampHere());
          setPage(move.page);
          return;
        case "moved":
          place.here = move.here;
          // a page the role may not open is shown reserved, as at a reload
          if (move.page) setPage(move.page);
          dropGuard();
          return;
        case "adopt":
          // how far the tab went is unknown: no traversal from here, the entry becomes the one shown (its series, or a new one)
          if (move.stamp) {
            place.here = move.stamp.n;
            place.series = move.stamp.s;
          } else {
            place.here = 0;
            place.series = newSeries();
            write("replace", stampHere());
          }
          if (windowOpen()) {
            // the window closes in the page's stead (asking before a draft is lost): the page stays, and so does its address
            closeTopDialog();
            history.replaceState(history.state, "", `#${shown.current}`);
          } else if (move.page) setPage(move.page);
          else history.replaceState(history.state, "", `#${shown.current}`);
          // an entry adopted with no stamp is the first of its series: a window left open there needs the guard
          settleGuard();
          return;
      }
    };
    window.addEventListener("popstate", arrive);
    return () => window.removeEventListener("popstate", arrive);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `setPage` is React's state setter, the same for the app's life
  }, []);
}
