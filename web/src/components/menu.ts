import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type MouseEvent as ReactMouseEvent, type RefObject, type CSSProperties } from "react";

/**
 * A menu opened where the click was (right-click, or a long press on a touch screen), kept on screen
 * by its real size (it grows with its content, narrows on a phone; taller than the window, it
 * scrolls inside), closed by a click elsewhere or Escape.
 * `above`: the y just over the thing it hangs from (a tooltip): with no room below `at`, it opens
 * above that instead of sliding up over it. `closeOutside` false: a click elsewhere leaves it open (a form whose
 * input would be lost: only its own buttons and Escape close it). `at.before`: the x where what it describes starts on
 * the left: with no room right of `at.x`, it opens to the left of that rather than over it.
 * `fitVisualViewport` also constrains the menu to the visible area during pinch zoom and keyboard resizing.
 */
export function useFloatingMenu<E extends HTMLElement = HTMLDivElement>(
  at: { x: number; y: number; before?: number },
  onClose: () => void,
  above?: number,
  closeOutside = true,
  { fitVisualViewport = false } = {},
): { box: RefObject<E | null>; style: CSSProperties } {
  const box = useRef<E>(null);
  const [size, setSize] = useState({ width: 340, height: 380 });
  // the window's size, only to place the menu again when it changes
  const [, redraw] = useState(0);
  const viewport = fitVisualViewport ? window.visualViewport : null;
  useEffect(() => {
    // a question the menu asked (components/AskConfirm.tsx) is not "outside": answering it must keep the menu
    const away = (e: PointerEvent) => closeOutside && !box.current?.contains(e.target as Node) && !(e.target as Element).closest?.(".ask-confirm, .modal-backdrop:has(.ask-confirm)") && onClose();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("pointerdown", away);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("pointerdown", away);
      window.removeEventListener("keydown", esc);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs after every render on purpose, to follow the content as it grows; setSize only fires when the measured size changed, so it cannot loop
  useLayoutEffect(() => {
    const el = box.current;
    if (el && (el.offsetWidth !== size.width || el.offsetHeight !== size.height)) setSize({ width: el.offsetWidth, height: el.offsetHeight });
  });
  // an entry that grows on its own (a heads or wheel editor unfolding, its list arriving) re-renders itself, not the
  // menu: watch the box's size too, and the window's, so the menu is placed again and stays inside the viewport
  const observer = useRef<ResizeObserver | undefined>(undefined);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const measure = () => setSize((s) => (s.width === el.offsetWidth && s.height === el.offsetHeight ? s : { width: el.offsetWidth, height: el.offsetHeight }));
    const watching = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer.current = watching;
    const resized = () => (measure(), redraw((version) => version + 1));
    window.addEventListener("resize", resized);
    viewport?.addEventListener("resize", resized);
    viewport?.addEventListener("scroll", resized);
    return () => {
      watching?.disconnect();
      observer.current = undefined;
      window.removeEventListener("resize", resized);
      viewport?.removeEventListener("resize", resized);
      viewport?.removeEventListener("scroll", resized);
    };
  }, [viewport]);
  // The observer only reports a size that differs from the last one IT saw, at the end of a frame. The measure after
  // a render (above) can record a size the observer never saw (an entry shrinking then growing back within one
  // frame): the box is then back at the observer's last size, nothing is reported, and the menu stays placed for the
  // smaller size, its bottom outside the window. So each recorded size starts the observation again: observing
  // always reports once, which checks the recorded size against the box as it really is, and corrects it.
  useEffect(() => {
    const el = box.current;
    const watching = observer.current;
    if (!el || !watching) return;
    watching.unobserve(el);
    watching.observe(el);
  }, [size.width, size.height]);
  const x = viewport?.offsetLeft ?? 0;
  const y = viewport?.offsetTop ?? 0;
  const width = viewport?.width ?? document.documentElement.clientWidth;
  const height = viewport?.height ?? window.innerHeight;
  const maxWidth = viewport ? Math.max(0, Math.floor(width) - 16) : undefined;
  const maxHeight = viewport ? Math.max(0, Math.floor(height) - 16) : undefined;
  const menuWidth = Math.min(size.width, maxWidth ?? size.width);
  const menuHeight = Math.min(size.height, maxHeight ?? size.height);
  const left = at.before !== undefined && at.x + menuWidth + 8 > x + width && at.before - menuWidth >= x + 8 ? at.before - menuWidth : Math.max(x + 8, Math.min(at.x, x + width - menuWidth - 8));
  const flip = above !== undefined && at.y + menuHeight + 8 > y + height;
  const top = flip ? Math.max(y + 8, above - menuHeight) : Math.max(y + 8, Math.min(at.y, y + height - menuHeight - 8));
  return { box, style: { left, top, maxWidth, maxHeight } };
}

/** The controls Tab stops at, in order (a radio group's unchecked radios are not stops). */
export function tabStops(box: HTMLElement): HTMLElement[] {
  return [...box.querySelectorAll<HTMLElement>("button, input, select, textarea, [tabindex]")].filter((el) => el.tabIndex >= 0 && !(el as HTMLButtonElement).disabled);
}

/**
 * Puts the focus on `box` itself each time `when` turns true (and on mount when it starts true): a panel whose name field
 * stays without autofocus on a touch screen (`isTouchPrimary`, where it would raise the on-screen keyboard) takes the
 * focus there instead, so that it is not left on the page or on a control that just went away or was disabled. The box
 * needs `tabIndex={-1}`.
 */
export function useBoxFocus(box: RefObject<HTMLElement | null>, when: boolean): void {
  useEffect(() => {
    if (when) box.current?.focus({ preventScroll: true });
  }, [box, when]);
}

/**
 * A floating menu that holds the keyboard while open: Tab and Shift+Tab go round inside it instead of leaving it for
 * the page behind, and the focus goes back to where it was (the row, the plan's fixture or zone) when it closes.
 * `returnFocus`: where the focus goes back instead, read as the menu closes, while it is in the page (a long press on
 * Safari opens the menu before the finger lifts, without focusing what it was opened from). Returns the menu's onKeyDown.
 */
export function useMenuFocus(box: RefObject<HTMLElement | null>, returnFocus?: () => HTMLElement | null | undefined): (e: ReactKeyboardEvent) => void {
  const opener = useRef<HTMLElement | SVGElement | null>(document.activeElement instanceof HTMLElement || document.activeElement instanceof SVGElement ? document.activeElement : null);
  const given = useRef(returnFocus);
  given.current = returnFocus;
  useEffect(() => {
    const before = opener.current;
    return () => {
      // StrictMode runs this cleanup between two mounts in dev: the menu is back by the time the microtask runs, then focus stays
      queueMicrotask(() => {
        const named = given.current?.();
        const back = named?.isConnected ? named : before;
        // eslint-disable-next-line react-hooks/exhaustive-deps -- read on purpose after the cleanup: is the menu still (or again) in the page?
        if (!box.current?.isConnected && back?.isConnected) back.focus({ preventScroll: true });
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once; `box` is a stable ref
  }, []);
  return (event) => trapMenuTab(box.current, event);
}

/** Keep Tab within a menu. Callers that own the active trigger restore focus when they close it. */
export function trapMenuTab(box: HTMLElement | null, e: ReactKeyboardEvent): void {
  if (e.key !== "Tab" || !box) return;
  const stops = tabStops(box);
  if (!stops.length) return;
  const [first, last] = [stops[0]!, stops[stops.length - 1]!];
  // the key reaches this handler only from inside the box: the box itself (after a click on its background) goes back to a stop
  if (document.activeElement === box) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  } else if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

/** How long a finger is held still for a long press (a menu, or a carry that waits for it). */
export const LONG_PRESS_MS = 600;

/**
 * How long after a press lifts the click that ends it may still come (its ghost): `holdTouch` waits that long for it, and
 * a carry (usePointerCarry) eats it that long.
 */
export const GHOST_CLICK_MS = 500;

/** The class on <html> while a finger is held by `holdTouch` (styles.css: no selection, no callout anywhere). */
export const TOUCH_HELD_CLASS = "touch-held";

/** A finger press followed by `holdTouch`, until it ends. */
export interface TouchHold {
  /** The long press acted (a menu opened under the finger): the click that ends this press is eaten, wherever it lands. */
  fired: () => void;
  /** The press is over now, with no click to wait for (a drag dropped far from where it began: no click follows). */
  end: () => void;
}

/** The presses `holdTouch` follows, by pointer: <html> keeps TOUCH_HELD_CLASS while there is one. */
const holds = new Map<number, () => void>();

/**
 * Follows one finger (`pointerId`) pressed on what a long press acts on, until its press is over: lifted and its click
 * dispatched (or GHOST_CLICK_MS later when none comes), cancelled (`pointercancel`: the browser took it for a scroll),
 * `end`ed, the same pointer id pressing again, or the page left (blur, hidden). Another finger or a mouse landing or
 * lifting meanwhile leaves it alone (a fader held by the other hand), even once this finger lifted: its own click is
 * still told apart by its pointerId until it comes or the time is out. Held, it is ended by a first finger landing
 * (`isPrimary`: no other finger is down, whatever was left over).
 * While any press is followed, <html> carries TOUCH_HELD_CLASS: iOS selects no text and offers no callout (Copy, Look Up)
 * under the finger, in what it pressed and in what opens under it (a menu, a panel). Once `fired`, the click that ends
 * the press is eaten at the window, before anything under the finger sees it: a menu opened under it gets no choice.
 * That click is the finger's own: a click naming another pointer (a mouse) passes, a key's (detail 0) is ignored
 * altogether, and one naming no pointer (an engine whose click is a plain MouseEvent) is taken as the finger's unless
 * another pointer pressed since it lifted.
 * `touchcancel` is not listened to: it does not say which fingers it cancels, and the engines that cancel a touch also
 * send `pointercancel` for it (Safari on iOS, Chrome).
 * `onEnd` runs once, when the press is over, after its click.
 */
export function holdTouch(pointerId: number, onEnd?: () => void): TouchHold {
  holds.get(pointerId)?.(); // the same pointer pressed again: its last press is over
  const root = document.documentElement;
  const ending = ["pointerup", "pointercancel"];
  let fired = false;
  let lifted = false;
  let done = false;
  let timer: number | undefined;
  const finish = () => {
    if (done) return;
    done = true;
    window.clearTimeout(timer);
    for (const type of ending) window.removeEventListener(type, ended, true);
    window.removeEventListener("click", clicked, true);
    window.removeEventListener("pointerdown", pressed, true);
    window.removeEventListener("blur", finish);
    document.removeEventListener("visibilitychange", hidden);
    if (holds.get(pointerId) === finish) holds.delete(pointerId);
    if (holds.size === 0) root.classList.remove(TOUCH_HELD_CLASS);
    onEnd?.();
  };
  const ended = (e: Event) => {
    if (lifted || (e as PointerEvent).pointerId !== pointerId) return; // another finger
    lifted = true;
    if (e.type !== "pointerup") return finish(); // cancelled: no click follows
    timer = window.setTimeout(finish, GHOST_CLICK_MS);
  };
  /** Another pointer pressed after this finger lifted: a click naming no pointer is then that press's, not this finger's. */
  let pressedSince = false;
  const clicked = (e: MouseEvent) => {
    if (!lifted || e.detail === 0) return; // a key (Enter, Space) is never the finger's ghost, nor does it end the wait
    // the pointer that clicked, when the engine says it (iOS: the finger's id, typed « mouse »; Chrome: typed « touch »)
    const by = (e as Partial<PointerEvent>).pointerId;
    if (typeof by === "number" ? by !== pointerId : pressedSince) return; // another pointer's click: not this finger's
    if (fired) {
      e.stopPropagation();
      e.preventDefault();
    }
    window.clearTimeout(timer);
    timer = window.setTimeout(finish, 0); // once the click has gone everywhere it goes
  };
  const pressed = (e: PointerEvent) => {
    if (e.pointerId === pointerId) return finish(); // the same pointer again (its id reused): this press is over
    // lifted, the finger's own click is still awaited (an identified one is told apart from the new press's); held, a
    // first finger landing means no other finger is down: this press was left over (its release lost)
    if (lifted) pressedSince = true;
    else if (e.isPrimary && e.pointerType === "touch") finish();
  };
  const hidden = () => document.visibilityState === "hidden" && finish();
  holds.set(pointerId, finish);
  root.classList.add(TOUCH_HELD_CLASS);
  for (const type of ending) window.addEventListener(type, ended, true);
  window.addEventListener("click", clicked, true);
  window.addEventListener("pointerdown", pressed, true);
  window.addEventListener("blur", finish);
  document.addEventListener("visibilitychange", hidden);
  return { fired: () => void (fired = true), end: finish };
}

/** One finger's long press under way (`useLongPresses`). */
interface LongPress {
  timer: number;
  x: number;
  y: number;
  fired: boolean;
  hold: TouchHold;
}

/** The long presses of fingers, each on its own (`useLongPresses`). */
export interface LongPresses {
  /** A finger came down (only fingers: the caller checks): held still LONG_PRESS_MS, `fire` runs where it came down. */
  start: (e: ReactPointerEvent, fire: (at: { x: number; y: number }) => void) => void;
  /** A finger moved: past 10 px, its long press is called off (its hold stays until it lifts). */
  move: (e: ReactPointerEvent) => void;
  /** A finger lifted or was cancelled: its long press is over, fired or not (its click is `holdTouch`'s). */
  end: (e: ReactPointerEvent) => void;
  /**
   * A browser that opens a menu on a long press itself (Chrome) sent `contextmenu`: the finger's press (the one it
   * names, or the only one under way when it names no pointer) fired; its timer is dropped. False when it names no
   * finger's press under way (a mouse's right-click).
   */
  browserMenu: (e: ReactMouseEvent) => boolean;
}

/**
 * Long presses of fingers, each followed on its own by its pointerId: a finger lifting or moving calls off its own press
 * only, never another finger's (two rows pressed at once). Each press is held by `holdTouch` (nothing selected under the
 * finger, the click ending a fired press eaten); its entry here ends with the gesture, so nothing is left « fired »
 * to eat a later click or key. The timers are cleared with the component.
 */
export function useLongPresses(): LongPresses {
  const [presses] = useState(() => new Map<number, LongPress>());
  useEffect(() => () => {
    for (const p of presses.values()) window.clearTimeout(p.timer);
    presses.clear();
  }, [presses]);
  const [api] = useState<LongPresses>(() => {
    const drop = (id: number) => {
      const p = presses.get(id);
      if (p) window.clearTimeout(p.timer);
      presses.delete(id);
    };
    return {
      start: (e, fire) => {
        const id = e.pointerId;
        drop(id);
        const at = { x: e.clientX, y: e.clientY };
        // the hold ended another way (the page left, a first finger landing over a lost release): no menu afterwards
        const hold = holdTouch(id, () => presses.get(id) === press && drop(id));
        const press: LongPress = { timer: 0, ...at, fired: false, hold };
        press.timer = window.setTimeout(() => {
          press.fired = true;
          hold.fired();
          fire(at);
        }, LONG_PRESS_MS);
        presses.set(id, press);
      },
      move: (e) => {
        const p = presses.get(e.pointerId);
        if (p && !p.fired && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) drop(e.pointerId);
      },
      end: (e) => drop(e.pointerId),
      browserMenu: (e) => {
        const id = (e.nativeEvent as Partial<PointerEvent>).pointerId;
        // the press it names; only an event naming no pointer falls back on the one press under way (a mouse's
        // right-click names the mouse: it never marks a finger's press)
        const p = typeof id === "number" ? presses.get(id) : presses.size === 1 ? [...presses.values()][0] : undefined;
        if (!p) return false;
        window.clearTimeout(p.timer);
        p.fired = true;
        p.hold.fired();
        return true;
      },
    };
  });
  return api;
}

/** The handlers `useContextMenu` gives one row of the list. */
export interface ContextMenuHandlers {
  onContextMenu: (e: ReactMouseEvent) => void;
  onPointerDown: (e: ReactPointerEvent) => void;
  onPointerMove: (e: ReactPointerEvent) => void;
  onPointerUp: (e: ReactPointerEvent) => void;
  onPointerCancel: (e: ReactPointerEvent) => void;
}

/**
 * Right-click, or a finger held still on a touch screen, opens a menu at that point (`useLongPresses`: each finger on its
 * own, nothing selected under it, the click that ends a long press eaten wherever it lands). For list rows: the
 * dashboards' widgets have their own (edit mode, drag), on the same `useLongPresses` and `holdTouch`.
 */
export function useContextMenu<K>(open: (at: { x: number; y: number }, key: K) => void): (key: K) => ContextMenuHandlers {
  const presses = useLongPresses();
  /** The handlers for one row of the list. */
  return (key: K) => ({
    onContextMenu: (e: ReactMouseEvent) => {
      e.preventDefault();
      presses.browserMenu(e); // a browser's own long press: the finger's release is a ghost
      open({ x: e.clientX, y: e.clientY }, key);
    },
    onPointerDown: (e: ReactPointerEvent) => {
      if (e.pointerType === "touch") presses.start(e, (at) => open(at, key));
    },
    onPointerMove: presses.move,
    onPointerUp: presses.end,
    onPointerCancel: presses.end,
  });
}
