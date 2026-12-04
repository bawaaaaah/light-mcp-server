import { useEffect, useRef, type ButtonHTMLAttributes, type KeyboardEvent, type PointerEvent, type ReactElement } from "react";
import { useT } from "../i18n-context";
import { noKeyRepeat } from "../hooks/useArm";
import type { ButtonMode } from "../dashboard-layout";
import type { WidgetEnv } from "./env";

/**
 * Press behaviour of a look or Blackout button (docs/specs/ui-dashboards.md): « Déclencher » always switches on,
 * « Latch » toggles, « Momentané » is on while the button is held. « À confirmer » (`confirm`, the button's id): the
 * first press arms the button for a few seconds, the second fires; only switching on asks, stopping a look or leaving
 * a Blackout is never delayed. Nothing plays while arranging the widgets.
 */
type PressProps = Pick<ButtonHTMLAttributes<HTMLButtonElement>, "onPointerDown" | "onPointerUp" | "onPointerCancel" | "onKeyDown" | "onKeyUp" | "onBlur" | "onClick">;

/** What a button's own press took and still holds: by the pointer or by a key, and how to let it go. */
interface Held {
  by: "pointer" | "key";
  off: () => void;
}

/**
 * The press handlers of one button of a widget. What a momentary press holds is also let go when the widget stops
 * playing without seeing the release: the edit mode starts, or the button leaves (another dashboard, another page).
 */
export function usePressHandlers(env: Pick<WidgetEnv, "edit" | "confirmed">): (mode: ButtonMode, active: boolean, on: () => void, off: () => void, confirm?: string) => PressProps {
  const { edit } = env;
  const held = useRef<Held | null>(null);
  /** Lets go of what is held (by `by`, or by either); a release of something not held does nothing. */
  const release = (by?: Held["by"]): void => {
    const taken = held.current;
    if (!taken || (by && taken.by !== by)) return;
    held.current = null;
    taken.off();
  };
  useEffect(() => {
    if (edit) release(); // `release` only reads the ref
  }, [edit]);
  useEffect(() => () => release(), []); // once, as the widget leaves
  return (mode, active, on, off, confirm) =>
    mode === "momentary"
      ? {
          // a release only lets go of what this button's own press took: the key that closed an editor and comes up on
          // the button the focus went back to, a right-click that opens a menu, never stops what they did not start
          onPointerDown: (e: PointerEvent<HTMLButtonElement>) => {
            if (edit || e.button !== 0) return;
            held.current = { by: "pointer", off };
            e.currentTarget.setPointerCapture?.(e.pointerId); // released outside the button: still released
            on();
          },
          onPointerUp: () => release("pointer"),
          onPointerCancel: () => release("pointer"),
          onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => {
            if (edit || e.repeat || (e.key !== " " && e.key !== "Enter")) return;
            held.current = { by: "key", off };
            on();
          },
          onKeyUp: (e: KeyboardEvent<HTMLButtonElement>) => (e.key === " " || e.key === "Enter") && release("key"),
          // a key held then Tab: the keyup goes to the next control, the button would stay on
          onBlur: () => release("key"),
        }
      : { onClick: () => ((mode === "latch" || mode === "toggle") && active ? off() : env.confirmed(confirm, on)), ...noKeyRepeat };
}

/** « Appuyer encore »: on a button armed by its first press. */
export function ArmedMark({ id, armed }: { id: string; armed: string | null }): ReactElement | null {
  const t = useT();
  return armed === id ? <small className="armed-mark">{t.pressAgain}</small> : null;
}
