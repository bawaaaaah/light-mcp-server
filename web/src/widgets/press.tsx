import type { ButtonHTMLAttributes, FocusEvent, KeyboardEvent, PointerEvent, ReactElement } from "react";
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

export function pressHandlers(env: Pick<WidgetEnv, "edit" | "confirmed">, mode: ButtonMode, active: boolean, on: () => void, off: () => void, confirm?: string): PressProps {
  const { edit } = env;
  return mode === "momentary"
    ? {
        // a release only lets go of what this button's own press took (`data-held`: by the pointer or by a key): the key
        // that closed an editor and comes up on the button the focus went back to, a right-click that opens a menu,
        // never stops what they did not start
        onPointerDown: (e: PointerEvent<HTMLButtonElement>) => {
          if (edit || e.button !== 0) return;
          e.currentTarget.dataset.held = "pointer";
          e.currentTarget.setPointerCapture?.(e.pointerId); // released outside the button: still released
          on();
        },
        onPointerUp: (e: PointerEvent<HTMLButtonElement>) => !edit && releaseHeld(e.currentTarget, "pointer", off),
        onPointerCancel: (e: PointerEvent<HTMLButtonElement>) => !edit && releaseHeld(e.currentTarget, "pointer", off),
        onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => {
          if (edit || e.repeat || (e.key !== " " && e.key !== "Enter")) return;
          e.currentTarget.dataset.held = "key";
          on();
        },
        onKeyUp: (e: KeyboardEvent<HTMLButtonElement>) => !edit && (e.key === " " || e.key === "Enter") && releaseHeld(e.currentTarget, "key", off),
        // a key held then Tab: the keyup goes to the next control, the button would stay on
        onBlur: (e: FocusEvent<HTMLButtonElement>) => !edit && releaseHeld(e.currentTarget, "key", off),
      }
    : { onClick: () => ((mode === "latch" || mode === "toggle") && active ? off() : env.confirmed(confirm, on)), ...noKeyRepeat };
}

/** Lets go if this button is held by `by` (and says it is not any more); a release of something else does nothing. */
function releaseHeld(button: HTMLButtonElement, by: "pointer" | "key", off: () => void): void {
  if (button.dataset.held !== by) return;
  delete button.dataset.held;
  off();
}

/** « Appuyer encore »: on a button armed by its first press. */
export function ArmedMark({ id, armed }: { id: string; armed: string | null }): ReactElement | null {
  const t = useT();
  return armed === id ? <small className="armed-mark">{t.pressAgain}</small> : null;
}
