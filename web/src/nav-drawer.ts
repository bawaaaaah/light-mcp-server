import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type PointerEvent, type RefObject } from "react";
import { useDialogBehaviour } from "./hooks/useDialogBehaviour";
import { NARROW_QUERY, settleDrawer, swipeClosesDrawer } from "./nav";

const subscribe = (notify: () => void) => {
  const query = window.matchMedia(NARROW_QUERY);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
};
/** Whether the window is narrower than a computer's (phone, tablet in portrait): the page list is a drawer. */
export const useNarrow = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => window.matchMedia(NARROW_QUERY).matches,
    () => false,
  );

export interface Drawer {
  /** Open, and on a narrow screen: what the drawer, its backdrop and the inert page behind react to. */
  open: boolean;
  toggle: () => void;
  close: () => void;
  /** Back to the closed, still state (a lost session, a turn of the screen): shut at once, nothing slides. */
  reset: () => void;
  /** True once the user has toggled it on this screen: only then does it slide (a rotation must not make it sweep across). */
  animate: boolean;
  /** ☰: the focus comes back to it when the drawer closes. */
  opener: RefObject<HTMLButtonElement | null>;
  panel: RefObject<HTMLElement | null>;
  swipe: { onPointerDown: (e: PointerEvent) => void; onPointerUp: (e: PointerEvent) => void; onPointerCancel: () => void };
}

/**
 * The page drawer's behaviour: Escape and a swipe to the left close it, Tab stays inside, the page behind
 * does not scroll, and the focus goes in when it opens and back on ☰ when it closes (the dialog behaviour
 * shared with Modal). The backdrop and the choice of a page call `close`.
 */
export function useDrawer(narrow: boolean): Drawer {
  const [wanted, setWanted] = useState(false);
  const open = settleDrawer(wanted, narrow);
  // a rotation to a computer's width closes it for good: it must not come back with the next portrait
  const [animate, setAnimate] = useState(false);
  useEffect(() => {
    setWanted((w) => settleDrawer(w, narrow));
    setAnimate(false);
  }, [narrow]);
  // a turn of the phone (portrait to landscape, still under the threshold) closes it too: its layout is another one
  useEffect(() => {
    const turned = window.matchMedia("(orientation: portrait)");
    const onTurn = () => {
      setWanted(false);
      setAnimate(false);
    };
    turned.addEventListener("change", onTurn);
    return () => turned.removeEventListener("change", onTurn);
  }, []);
  const opener = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const close = useCallback(() => {
    setAnimate(true);
    setWanted(false);
  }, []);
  const reset = useCallback(() => {
    setWanted(false);
    setAnimate(false);
  }, []);
  const toggle = useCallback(() => {
    setAnimate(true);
    setWanted((o) => !o);
  }, []);
  // the open page first, else the first item
  useDialogBehaviour(panel, {
    active: open,
    onClose: close,
    // nothing to lose: a guard pushed for it would wipe the entries ahead (forward after a back would be gone)
    guard: false,
    returnFocus: () => opener.current,
    initialFocus: () => {
      const first = panel.current?.querySelector<HTMLElement>("[aria-current]") ?? panel.current?.querySelector<HTMLElement>("button, select");
      // the open page may sit below the fold of the drawer's own scroll: bring it to the nearest visible edge
      first?.scrollIntoView({ block: "nearest" });
      return first;
    },
  });
  const start = useRef<{ x: number; y: number } | null>(null);
  const swipe = {
    onPointerDown: (e: PointerEvent) => {
      start.current = { x: e.clientX, y: e.clientY };
    },
    onPointerUp: (e: PointerEvent) => {
      const from = start.current;
      start.current = null;
      if (from && swipeClosesDrawer(e.clientX - from.x, e.clientY - from.y)) setWanted(false);
    },
    onPointerCancel: () => {
      start.current = null;
    },
  };
  return { open, animate, toggle, close, reset, opener, panel, swipe };
}
