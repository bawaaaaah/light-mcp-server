// The function a DMX value is in (T12): the capability of a channel cut into functions that a byte falls in, and how it is worded.
// Pure and without any import at run time: the interface embeds it (web/src/fader-functions.ts, web/src/components/ActiveFunction.tsx),
// as it does for the other shared venue modules. One rule for every place that names « the range a value is in ».

/** What a range needs to be found: the inclusive bounds. */
export interface Bounded {
  min: number;
  max: number;
}
export interface NamedBounds extends Bounded {
  name: string;
}

/**
 * The range a DMX value is in, if any. Overlapping ranges: the one that starts lowest wins (the order a fader's ladder lists them
 * in), then the narrowest, then the first declared (only identical bounds tie): the answer does not depend on the order of the definition otherwise.
 * A value outside every range (NaN included) is in none.
 */
export function activeRange<T extends Bounded>(ranges: readonly T[], value: number): T | undefined {
  let best: T | undefined;
  for (const r of ranges) {
    if (!(value >= r.min && value <= r.max)) continue;
    if (!best || r.min < best.min || (r.min === best.min && r.max - r.min < best.max - best.min)) best = r;
  }
  return best;
}

/** What the active function says: `short` for a narrow place (the name, or its values when it has none), `full` for the tooltip and assistive tools. */
export interface ActiveFunctionText {
  range: NamedBounds;
  short: string;
  full: string;
}

const tidy = (s: string): string => s.replace(/\s+/g, " ").trim();

/** The wording of a range: « Gobo 3 », and « Gobo 3 (32–47) » in full; an unnamed range is its values alone. */
export function functionText(range: NamedBounds): ActiveFunctionText {
  const values = `${range.min}–${range.max}`;
  const name = tidy(range.name);
  return { range, short: name || values, full: name ? `${name} (${values})` : values };
}

/** The active function of a channel at a value: undefined when the value is in no range (the caller shows « — »). */
export const activeFunction = (ranges: readonly NamedBounds[], value: number): ActiveFunctionText | undefined => {
  const range = activeRange(ranges, value);
  return range && functionText(range);
};
