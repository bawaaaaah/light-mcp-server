import { useEffect, useRef, type RefObject } from "react";
import { DialogStack } from "../dialog-stack";
import { wrappedFocus } from "../focus-trap";

/** The overlays open now: an editor can open another over itself, and only the top one answers the keyboard. */
const dialogs = new DialogStack<{ back: () => void; guard: boolean }>();

/**
 * The browser's back button, with a window open: the window is what goes, not the page under it. Calls the way back of
 * the window on top: its `onBack` (an editor that asks before it loses a draft), else its `onClose`, else nothing (then
 * nothing is lost and nothing closes). Returns whether a window was open, i.e. whether back was answered.
 */
export function closeTopDialog(): boolean {
  const top = dialogs.top();
  if (!top) return false;
  top.back();
  return true;
}
/** A window is open (the stack is not empty). */
export const windowOpen = (): boolean => dialogs.top() !== undefined;

/** A window that may lose something is open (a draft, a question): back on the first entry must not leave the app under it. */
export const guardedWindowOpen = (): boolean => dialogs.some((d) => d.guard);

/** Told when a window that may lose something opens, and when the last window closes (the page history's guard, `usePageHistory`). */
let windowsWatcher: ((open: boolean) => void) | undefined;
export function watchWindows(watcher: (open: boolean) => void): void {
  windowsWatcher = watcher;
}
/** The page's scroll lock as it was before the first overlay opened, put back when the last one closes. */
let pageOverflow = "";

const FOCUSABLE = "input, select, textarea, button, summary, [href], [tabindex]";

/**
 * What an overlay owns while it is open, shared by the editors' Modal and the page drawer: the page behind
 * does not scroll; the focus goes in (`initialFocus`, else the first field); with `onClose`, Escape closes it
 * and Tab goes round inside it, wherever the focus is; and the focus goes back to what had it when the overlay
 * opened once it closes (`returnFocus` when that is gone: a menu that closed itself, or nothing but the body).
 *
 * Without `onClose` (an editor closes by its own buttons) Escape is left alone, but Tab still goes round inside
 * (a dialog that says `aria-modal` keeps the keyboard in), with the scroll lock, the first focus and the focus
 * given back, as for a quick choice.
 *
 * `onBack` answers the browser's back button only (`closeTopDialog`), in place of `onClose`: an editor that may lose a
 * draft asks there, and binds neither Escape nor the backdrop through it (its own Escape knows what is open inside it).
 */
export function useDialogBehaviour(
  box: RefObject<HTMLElement | null>,
  { active = true, onClose, onBack, initialFocus, returnFocus, guard = true }: { active?: boolean; onClose?: () => void; /** the browser's back button only, in place of `onClose` */ onBack?: () => void; /** false: nothing to lose (the drawer), back on the first entry may leave the app and no history entry is pushed for it */ guard?: boolean; initialFocus?: () => HTMLElement | null | undefined; /** where the focus goes back when its opener is gone; its first control when it is no control itself (a table row) */ returnFocus?: () => HTMLElement | null | undefined },
): void {
  const close = useRef(onClose);
  close.current = onClose;
  const back = useRef(onBack);
  back.current = onBack;
  const first = useRef(initialFocus);
  first.current = initialFocus;
  const fallback = useRef(returnFocus);
  fallback.current = returnFocus;
  useEffect(() => {
    if (!active) return;
    const opener = document.activeElement as HTMLElement | null;
    const me = { back: () => (back.current ?? close.current)?.(), guard };
    if (dialogs.push(me).first) pageOverflow = document.body.style.overflow;
    if (guard) windowsWatcher?.(true);
    document.body.style.overflow = "hidden";
    (first.current?.() ?? box.current?.querySelector<HTMLElement>("input, select, textarea, button"))?.focus({ preventScroll: true });
    // a quick choice owns the keyboard wherever the focus is (a press on the backdrop sends it to the page): at the document, before
    // the page behind sees a key (the digits switch dashboards there)
    const keys = (e: KeyboardEvent) => {
      if (!dialogs.isTop(me)) return; // another window is over this one: it takes the keys
      // without a way out, only the Tab trap applies: Escape and the page's own keys are not ours to take
      if (!close.current && e.key !== "Tab") return;
      // Keys from inside must reach controls such as trees and radio groups before their propagation stops.
      if (e.key !== "Escape" && e.key !== "Tab" && e.target instanceof Node && box.current?.contains(e.target)) return;
      // an editor's own Tab handlers (a picker that wraps inside it) still get the key: only a way-out dialog owns it
      if (close.current) e.stopPropagation();
      if (e.key === "Escape") {
        close.current?.();
        return;
      }
      if (e.key !== "Tab") return;
      // the focus goes round inside the dialog, and comes back into it when it was outside
      const items = [...(box.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length > 0);
      if (!items.length) return;
      const focused = document.activeElement as HTMLElement | null;
      // inside the window but on something that is not a tab stop (a section focused on purpose, the window itself):
      // the browser goes on from there, unless no control lies the way the key goes, then the focus goes round
      if (focused && box.current?.contains(focused) && !items.includes(focused)) {
        const way = e.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
        if (items.some((item) => focused.compareDocumentPosition(item) & way)) return;
        const around = items[e.shiftKey ? items.length - 1 : 0];
        if (around) {
          e.preventDefault();
          around.focus();
        }
        return;
      }
      const to = items.includes(focused as HTMLElement) ? wrappedFocus(items, focused, e.shiftKey) : items[e.shiftKey ? items.length - 1 : 0];
      if (to) {
        e.preventDefault();
        to.focus();
      }
    };
    document.addEventListener("keydown", keys, true);
    return () => {
      document.removeEventListener("keydown", keys, true);
      const gone = dialogs.remove(me);
      if (gone.last) {
        document.body.style.overflow = pageOverflow;
        windowsWatcher?.(false);
      }
      // under another window that closed first, the focus stays where that one left it
      if (!gone.wasTop) return;
      if (opener && opener !== document.body && opener.isConnected) opener.focus({ preventScroll: true });
      else {
        // the opener left the page before the dialog did: the caller's fallback, or the first control inside it
        const target = fallback.current?.();
        const control = target?.matches(FOCUSABLE) ? target : target?.querySelector<HTMLElement>(FOCUSABLE);
        control?.focus({ preventScroll: true });
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the refs are read once per opening; `active` is what restarts it
  }, [active]);
}
