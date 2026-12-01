import { useEffect, useRef, useState, type ReactElement } from "react";
import { activeFunction, type NamedBounds } from "../../../src/plugins/light/venue/active-function.js";
import { createAnnouncer, type Announcer } from "../active-function-announcer";
import { useT } from "../i18n-context";

/** A reader hears the function at most this often while a value is dragged; the last one is always said. */
const ANNOUNCE_MS = 600;

/**
 * The function a channel's value is in (docs/specs/groups-masters.md, « Fonction active »): « Gobo 3 » for a wheel at 37, « Strobe lent »
 * for a strobe, « — » between two ranges. One component for the raw channels grid, the channel faders and the DMX console. A channel
 * without functions (a dimmer, a colour) shows nothing. The label is short and cut by an ellipsis in a narrow place; the full name and
 * the values are in the tooltip and in the text a reader gets. While `moving`, a polite live region says the function, rate limited.
 */
export function ActiveFunction({ ranges, value, moving = false, label }: {
  ranges?: readonly NamedBounds[];
  /** The DMX value; none yet (the console before its first frame) reads as no function. */
  value: number | undefined;
  /** The user is moving the value: only then is the function announced. */
  moving?: boolean;
  /** The channel it is about, said before the function to assistive tools. */
  label?: string;
}): ReactElement | null {
  const t = useT();
  const [announced, setAnnounced] = useState("");
  const announcer = useRef<Announcer>(undefined);
  useEffect(() => {
    announcer.current = createAnnouncer(setAnnounced, ANNOUNCE_MS);
    return () => announcer.current?.cancel();
  }, []);
  const active = ranges?.length && value !== undefined ? activeFunction(ranges, value) : undefined;
  const text = active?.full ?? t.noFunction;
  useEffect(() => {
    if (moving) announcer.current?.push(text);
    else announcer.current?.flush(); // the drag is over: the last function is said, never lost to the rate limit
  }, [moving, text]);
  if (!ranges?.length) return null;
  const said = `${label ? `${label} · ` : ""}${t.rangeName} : ${text}`;
  return (
    <span className="active-function" title={text} data-function={active ? "on" : "none"}>
      <span className="active-function-text" aria-hidden>{active?.short ?? "—"}</span>
      <span className="sr-only">{said}</span>
      <span className="sr-only" aria-live="polite" aria-atomic="true">{announced && `${label ? `${label} · ` : ""}${announced}`}</span>
    </span>
  );
}
