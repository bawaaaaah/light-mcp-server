import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type RefObject, type TouchEvent } from "react";
import { wrappedFocus } from "./focus-trap";

/** Below this width (a phone, a tablet in portrait) the page list lives in a drawer behind a ☰ button. */
export const NARROW_QUERY = "(max-width: 999px)";

const subscribe = (notify: () => void) => {
  const query = window.matchMedia(NARROW_QUERY);
  query.addEventListener("change", notify);
  return () => query.removeEventListener("change", notify);
};
export const useNarrow = (): boolean =>
  useSyncExternalStore(
    subscribe,
    () => window.matchMedia(NARROW_QUERY).matches,
    () => false,
  );

const FOCUSABLE = "button, select, a[href], input, [tabindex]";
/** A swipe to the left at least this long, more horizontal than vertical, closes the drawer. */
const SWIPE_CLOSE_PX = 60;

export interface Drawer {
  /** Open and on a narrow screen: what the drawer, its backdrop and the inert page behind react to. */
  open: boolean;
  toggle: () => void;
  close: () => void;
  /** ☰: the focus comes back to it when the drawer closes. */
  opener: RefObject<HTMLButtonElement | null>;
  panel: RefObject<HTMLElement | null>;
  swipe: { onTouchStart: (e: TouchEvent) => void; onTouchEnd: (e: TouchEvent) => void };
}

/**
 * The page drawer's behaviour: Escape and a swipe to the left close it, Tab stays inside, the page
 * behind does not scroll, and the focus goes in when it opens and back on ☰ when it closes.
 * (The backdrop and the choice of a page call `close`.)
 */
export function useDrawer(narrow: boolean): Drawer {
  const [wanted, setWanted] = useState(false);
  const open = wanted && narrow;
  const opener = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const close = useCallback(() => setWanted(false), []);
  const toggle = useCallback(() => setWanted((o) => !o), []);
  useEffect(() => {
    if (!open) return;
    const before = document.body.style.overflow;
    const burger = opener.current;
    document.body.style.overflow = "hidden";
    const items = () => [...(panel.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length > 0);
    // the open page first, else the first item
    (panel.current?.querySelector<HTMLElement>("[aria-current]") ?? items()[0])?.focus({ preventScroll: true });
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setWanted(false);
        return;
      }
      if (e.key !== "Tab") return;
      const list = items();
      if (!list.length) return;
      const to = list.includes(document.activeElement as HTMLElement) ? wrappedFocus(list, document.activeElement, e.shiftKey) : list[e.shiftKey ? list.length - 1 : 0];
      if (to) {
        e.preventDefault();
        to.focus();
      }
    };
    document.addEventListener("keydown", keys, true);
    return () => {
      document.removeEventListener("keydown", keys, true);
      document.body.style.overflow = before;
      // this cleanup runs once the page behind is no longer inert: ☰ can take the focus
      burger?.focus({ preventScroll: true });
    };
  }, [open]);
  const start = useRef<{ x: number; y: number } | null>(null);
  const swipe = {
    onTouchStart: (e: TouchEvent) => {
      const t = e.touches[0];
      start.current = t ? { x: t.clientX, y: t.clientY } : null;
    },
    onTouchEnd: (e: TouchEvent) => {
      const t = e.changedTouches[0];
      const from = start.current;
      start.current = null;
      if (!t || !from) return;
      const dx = t.clientX - from.x;
      if (dx <= -SWIPE_CLOSE_PX && Math.abs(dx) > 2 * Math.abs(t.clientY - from.y)) setWanted(false);
    },
  };
  return { open, toggle, close, opener, panel, swipe };
}
