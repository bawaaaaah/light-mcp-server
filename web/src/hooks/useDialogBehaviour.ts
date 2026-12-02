import { useEffect, useRef, type RefObject } from "react";
import { DialogStack } from "../dialog-stack";
import { wrappedFocus } from "../focus-trap";

/**
 * Where a window sits among the windows that hold it (a Modal opened from within another Modal), made when it renders:
 * React runs the effects of a window opened in the same render as its parent first, so the stack is told who holds whom.
 */
export interface DialogLayer {
  readonly parent?: DialogLayer;
}
/** Whether `layer` is held, at any depth, by `holder`. */
function heldBy(layer: DialogLayer | undefined, holder: DialogLayer): boolean {
  for (let at = layer?.parent; at; at = at.parent) if (at === holder) return true;
  return false;
}

/**
 * Where the focus goes back when a window closes: what had it when the window opened (`opener`), else the caller's
 * `fallback` (what opened it is gone: a menu that closed itself); or, for a window opened in the same render as the window
 * that holds it, `into` that window, on its first control usable at that moment.
 */
interface Restore {
  opener: HTMLElement | null;
  fallback: () => HTMLElement | null | undefined;
  into?: HTMLElement;
}
/** An open overlay: its way back, whether it may lose something, who holds it, and where the focus goes back when it closes. */
interface Open {
  back: () => void;
  guard: boolean;
  layer?: DialogLayer;
  restore: Restore;
  /** its outermost element, the one painted over the page (a child of the body for a portal) */
  painted: () => Element | null | undefined;
}
/** The overlays open now: an editor can open another over itself, and only the top one answers the keyboard. */
const dialogs = new DialogStack<Open>();
/**
 * The keys a window has answered. Each window listens at the document; the one on top closing on Escape is gone from
 * the stack before the next listener runs (React commits between two listeners), and the one under it, on top by
 * then, must not take the same key.
 */
const answered = new WeakSet<KeyboardEvent>();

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

/** The controls of `box` a Tab can reach now: in the tab order, enabled and drawn. */
const tabStops = (box: HTMLElement | null | undefined): HTMLElement[] =>
  [...(box?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length > 0);

/** Gives the focus back as `restore` says. */
function giveFocusBack(restore: Restore): void {
  if (restore.into) {
    if (!restore.into.isConnected) return;
    // its first control usable now (one disabled or hidden since it opened takes no focus), else the window itself
    (tabStops(restore.into)[0] ?? restore.into).focus({ preventScroll: true });
    return;
  }
  const opener = restore.opener;
  if (opener && opener !== document.body && opener.isConnected) opener.focus({ preventScroll: true });
  else {
    // the opener left the page before the dialog did: the caller's fallback, or the first control inside it
    const target = restore.fallback();
    const control = target?.matches(FOCUSABLE) ? target : target?.querySelector<HTMLElement>(FOCUSABLE);
    control?.focus({ preventScroll: true });
  }
}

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
 * draft asks there. `onEscape` is the Escape of a window without `onClose` (an editor that asks before it loses a draft),
 * for the window on top only and wherever the focus is (in the window, on the window itself, on the page after a press on
 * the backdrop). It comes last, after what is open inside has had the key (`escapeIsTheWindows`). Neither binds the backdrop.
 */
export function useDialogBehaviour(
  box: RefObject<HTMLElement | null>,
  { active = true, onClose, onBack, onEscape, initialFocus, returnFocus, guard = true, layer }: { active?: boolean; /** its place among the windows that hold it: a window opened in the same render as one it holds goes under it */ layer?: DialogLayer; onClose?: () => void; /** the browser's back button only, in place of `onClose` */ onBack?: () => void; /** Escape in a window without `onClose`; true when it took the key */ onEscape?: () => boolean; /** false: nothing to lose (the drawer), back on the first entry may leave the app and no history entry is pushed for it */ guard?: boolean; initialFocus?: () => HTMLElement | null | undefined; /** where the focus goes back when its opener is gone; its first control when it is no control itself (a table row) */ returnFocus?: () => HTMLElement | null | undefined },
): void {
  const close = useRef(onClose);
  close.current = onClose;
  const back = useRef(onBack);
  back.current = onBack;
  const escape = useRef(onEscape);
  escape.current = onEscape;
  const first = useRef(initialFocus);
  first.current = initialFocus;
  const fallback = useRef(returnFocus);
  fallback.current = returnFocus;
  useEffect(() => {
    if (!active) return;
    const painted = () => box.current?.closest("body > *");
    // the window as it opened: on an unmount React has let go of the ref before this effect's clean-up runs
    const element = box.current;
    const ownFallback = () => fallback.current?.();
    const me: Open = { back: () => (back.current ?? close.current)?.(), guard, layer, restore: { opener: document.activeElement as HTMLElement | null, fallback: ownFallback }, painted };
    const placed = dialogs.push(me, layer && ((other) => heldBy(other.layer, layer)));
    if (placed.first) pageOverflow = document.body.style.overflow;
    if (guard) windowsWatcher?.(true);
    document.body.style.overflow = "hidden";
    const start = first.current?.() ?? box.current?.querySelector<HTMLElement>("input, select, textarea, button");
    const above = placed.above;
    if (above) {
      // a window it holds opened in the same render and came first: that one stays on top, with the focus. What opened them
      // is this window's to give back (with its own fallback), and the window on top gives the focus back into this one
      me.restore = { opener: above.restore.opener, fallback: ownFallback };
      if (element) above.restore = { ...above.restore, into: element };
      // and it is painted over this one: portals are put in the body child first
      const mine = painted();
      const theirs = above.painted();
      if (mine && theirs && mine !== theirs && theirs.compareDocumentPosition(mine) & Node.DOCUMENT_POSITION_FOLLOWING) theirs.before(mine);
    } else start?.focus({ preventScroll: true });
    // a quick choice owns the keyboard wherever the focus is (a press on the backdrop sends it to the page): at the document, before
    // the page behind sees a key (the digits switch dashboards there)
    const keys = (e: KeyboardEvent) => {
      if (answered.has(e) || !dialogs.isTop(me)) return; // another window is over this one, or was when the key came: it takes the keys
      // without a way out, only the Tab trap applies: Escape and the page's own keys are not ours to take
      if (!close.current && e.key !== "Tab") return;
      // Keys from inside must reach controls such as trees and radio groups before their propagation stops.
      if (e.key !== "Escape" && e.key !== "Tab" && e.target instanceof Node && box.current?.contains(e.target)) return;
      // an editor's own Tab handlers (a picker that wraps inside it) still get the key: only a way-out dialog owns it
      if (close.current) e.stopPropagation();
      answered.add(e);
      if (e.key === "Escape") {
        close.current?.();
        return;
      }
      if (e.key !== "Tab") return;
      // the focus goes round inside the dialog, and comes back into it when it was outside
      const items = tabStops(box.current);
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
    // the editor's Escape, in the bubbling phase at the document: after the controls inside (a field giving its value back,
    // a picker emptying its search) have stopped it or marked it handled
    const escapeKey = (e: KeyboardEvent) => {
      if (close.current || !escape.current || !dialogs.isTop(me) || !escapeIsTheWindows(e, box.current)) return;
      // a search field that is not empty is emptied, the window stays (WebKit does not empty it on its own)
      if (e.target instanceof HTMLInputElement && e.target.type === "search" && e.target.value !== "") {
        e.preventDefault();
        emptyField(e.target);
        return;
      }
      if (!escape.current()) return;
      e.preventDefault();
      e.stopPropagation();
    };
    document.addEventListener("keydown", keys, true);
    document.addEventListener("keydown", escapeKey);
    return () => {
      document.removeEventListener("keydown", keys, true);
      document.removeEventListener("keydown", escapeKey);
      const gone = dialogs.remove(me);
      if (gone.last) {
        document.body.style.overflow = pageOverflow;
        windowsWatcher?.(false);
      }
      // under another window, the focus stays where it is; but the window right over it, when it was to give the focus back
      // into this one, now gives it back as this one would have, fallback included (a window that held it, opened in the same
      // render, closing first: its parent closing, or React's StrictMode taking the effects down and up again)
      if (!gone.wasTop) {
        const over = gone.above;
        if (over && element && over.restore.into === element) over.restore = me.restore;
        return;
      }
      giveFocusBack(me.restore);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the refs are read once per opening; `active` is what restarts it
  }, [active]);
}

/** A popup opened from a window (a floating picker, a menu, a colour list): its own Escape closes it, not the window. */
const POPUP = '[role="dialog"], [role="menu"], [role="listbox"]';

/**
 * Whether an Escape is the window's own (`box`): not one already handled, held down (a repeat) or ending an input method's
 * composition; not one inside a popup other than the window.
 */
export function escapeIsTheWindows(e: KeyboardEvent, box: HTMLElement | null): boolean {
  if (e.key !== "Escape" || e.defaultPrevented || e.repeat || e.isComposing) return false;
  const target = e.target instanceof Element ? e.target : null;
  const popup = target?.closest(POPUP);
  return !popup || popup === box;
}

/** Empties a field as typing would (React's `onChange` hears it): the value set through the element's own setter, then `input`. */
function emptyField(field: HTMLInputElement): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "");
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
