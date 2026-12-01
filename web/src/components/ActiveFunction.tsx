import { memo, type ReactElement } from "react";
import { activeFunction, type NamedBounds } from "../../../src/plugins/light/venue/active-function.js";
import { useT } from "../i18n-context";

/**
 * The function a channel's value is in (docs/specs/groups-masters.md, « Fonction active »): « Gobo 3 » for a wheel at 37, « Strobe lent »
 * for a strobe, « — » between two ranges. One component for the raw channels grid, the channel faders and the DMX console. A channel
 * without functions (a dimmer, a colour) shows nothing. The label is short and cut by an ellipsis in a narrow place; the full name and
 * the values are in the tooltip and in the text a reader gets. It announces nothing by itself: the slider it sits under says the
 * function in its own `aria-valuetext`, which a screen reader reads when the value moves.
 */
export const ActiveFunction = memo(({ ranges, value, label }: {
  ranges?: readonly NamedBounds[];
  /** The DMX value; none yet (the console before its first frame) reads as no function. */
  value: number | undefined;
  /** The channel it is about, said before the function to assistive tools. */
  label?: string;
}): ReactElement | null => {
  const t = useT();
  if (!ranges?.length) return null;
  const active = value === undefined ? undefined : activeFunction(ranges, value);
  const text = active?.full ?? t.noFunction;
  return (
    <span className="active-function" title={text} data-function={active ? "on" : "none"}>
      <span className="active-function-text" aria-hidden>{active?.short ?? "—"}</span>
      <span className="sr-only">{`${label ? `${label} · ` : ""}${t.rangeName} : ${text}`}</span>
    </span>
  );
});
