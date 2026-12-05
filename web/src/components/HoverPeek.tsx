/**
 * A look's colours at a glance (docs/specs/ui-dashboards.md): a mouse resting on a look button of
 * the Live shows its preview in a tooltip — the fixtures' codes over their cells, as in its menu.
 * Mouse only: on a touch screen a long press already opens the menu with the same preview.
 *
 * The browser's reports that the pointer came over a button or left it (pointerover and pointerout, from which React
 * makes onPointerEnter and onPointerLeave) are not required: a move over the button is enough to start, and a move
 * anywhere else ends it. Firefox on Windows can lose track of what is under the mouse around its
 * full screen transition, while it still reports every move. And only a scroll that moves the button closes the
 * tooltip: a scroll event elsewhere, or one that put a position back, leaves it where it hangs.
 */
import { useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactElement } from "react";
import { useDomainEvents } from "../hooks/useTopic";
import { clearPeeks, LookPeek } from "./LookPeek";
import { useFloatingMenu } from "./menu";

const HOVER_MS = 400;

interface Peek {
  id: string;
  title: string;
  at: { x: number; y: number };
  /** The y just over the button, where the tooltip goes when there is no room under it. */
  above: number;
}

/** The button the mouse is on, from the first move until it leaves. */
interface Over {
  id: string;
  el: HTMLElement;
  /** Where the button was when the tooltip was placed: a scroll that leaves it there does not close it. */
  rect: { left: number; top: number };
  /** Closed by a click or Escape: not shown again until the mouse leaves the button. */
  dismissed: boolean;
}

export interface HoverPeek {
  /** Whether the tooltip shows this look (its button then drops its native title: one bubble only). */
  shows: (id: string) => boolean;
  /** The handlers for one look button. */
  bind: (id: string, title: string) => {
    onPointerEnter: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerLeave: (e: ReactPointerEvent<HTMLElement>) => void;
    onPointerDownCapture: () => void;
  };
  node: ReactElement | null;
}

export function useHoverPeek(enabled: boolean): HoverPeek {
  const [peek, setPeek] = useState<Peek | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const over = useRef<Over | null>(null);
  // made once: they only touch refs and the state setter
  const { hide, close, dismiss, away } = useMemo(() => {
    const hideTip = () => {
      window.clearTimeout(timer.current);
      setPeek(null);
    };
    /** A move anywhere else than on the button the mouse was on: it left, even if the browser did not say so. */
    const leftByMove = (e: PointerEvent) => {
      if (e.pointerType !== "mouse") return; // a finger elsewhere is not the mouse leaving (and keeps a dismissal)
      const o = over.current;
      if (o && !(e.target instanceof Node && o.el.contains(e.target))) leave();
    };
    /** The mouse left the button (or it is gone): the next move over a button starts again. */
    const leave = () => {
      over.current = null;
      window.removeEventListener("pointermove", leftByMove, true);
      hideTip();
    };
    /** A click or Escape: hidden, and kept so while the mouse stays on that button. */
    const dismissTip = () => {
      if (over.current) over.current.dismissed = true;
      hideTip();
    };
    return { hide: hideTip, close: leave, dismiss: dismissTip, away: leftByMove };
  }, []);
  // what a peek shows changes with the look, its palette or the venue: fetched again then
  useDomainEvents(["looks", "patch", "canvases", "show"], clearPeeks);
  useEffect(() => {
    if (!enabled) close();
    return () => {
      window.clearTimeout(timer.current);
      window.removeEventListener("pointermove", away, true);
    };
  }, [enabled, close, away]);
  useEffect(() => {
    if (!peek) return;
    const moved = () => {
      const o = over.current;
      if (!o) return hide();
      const r = o.el.getBoundingClientRect();
      if (!o.el.isConnected || Math.abs(r.left - o.rect.left) > 1 || Math.abs(r.top - o.rect.top) > 1) close();
    };
    window.addEventListener("scroll", moved, true);
    return () => window.removeEventListener("scroll", moved, true);
  }, [peek, hide, close]);
  /** The mouse over a look button: its tooltip after a rest, unless it is already on its way, shown, or dismissed. */
  const arm = (e: ReactPointerEvent<HTMLElement>, id: string, title: string) => {
    if (!enabled || e.pointerType !== "mouse") return;
    const el = e.currentTarget;
    if (over.current?.el === el && over.current.id === id) return;
    over.current = { id, el, rect: { left: 0, top: 0 }, dismissed: false };
    window.addEventListener("pointermove", away, true);
    hide();
    timer.current = window.setTimeout(() => {
      const o = over.current;
      if (!o || o.el !== el || o.dismissed || !el.isConnected) return;
      const r = el.getBoundingClientRect();
      o.rect = { left: r.left, top: r.top };
      setPeek({ id, title, at: { x: r.left, y: r.bottom + 6 }, above: r.top - 6 });
    }, HOVER_MS);
  };
  return {
    /** Whether the tooltip shows this look (its button then drops its native title: one bubble only). */
    shows: (id: string) => peek?.id === id,
    /** The handlers for one look button. */
    bind: (id: string, title: string) => ({
      onPointerEnter: (e: ReactPointerEvent<HTMLElement>) => arm(e, id, title),
      onPointerMove: (e: ReactPointerEvent<HTMLElement>) => arm(e, id, title),
      // a finger lifting off another button is not the mouse leaving this one (it would forget a dismissal)
      onPointerLeave: (e: ReactPointerEvent<HTMLElement>) => e.pointerType === "mouse" && close(),
      onPointerDownCapture: dismiss,
    }),
    node: peek ? <HoverPeekBox key={peek.id} peek={peek} onClose={dismiss} /> : null,
  };
}

function HoverPeekBox({ peek, onClose }: { peek: Peek; onClose: () => void }) {
  const { box, style } = useFloatingMenu(peek.at, onClose, peek.above);
  return (
    <div ref={box} className="hover-peek" role="tooltip" style={style}>
      <strong>{peek.title}</strong>
      <LookPeek id={peek.id} compact />
    </div>
  );
}
