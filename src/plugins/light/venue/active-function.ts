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
 * The one rule between overlapping ranges, for every place that names the range a value is in (the active function, the ladder of a fader, `functionAt` of
 * heads.ts; the gobo slots of gobo-projection.ts keep their own, older rule: the first declared paints, a tested behaviour of the live preview): the range that starts highest wins (a nested « Gobo shake » 100-120 inside a
 * « Rotation » 0-255 is the one named, and a range chosen by its `min` shows itself), then the narrowest, then the name (code points:
 * the order of the XML decides nothing), then the first declared. A comparator for `sort` (stable): negative when `a` takes precedence.
 */
export const byPrecedence = (a: Bounded & { name?: string }, b: Bounded & { name?: string }): number => {
  const [x, y] = [a.name ?? "", b.name ?? ""];
  return b.min - a.min || a.max - a.min - (b.max - b.min) || (x < y ? -1 : x > y ? 1 : 0);
};

/** The range a DMX value is in, if any, by `byPrecedence`; a value outside every range (NaN included) is in none. */
export function activeRange<T extends Bounded & { name?: string }>(ranges: readonly T[], value: number): T | undefined {
  let best: T | undefined;
  for (const r of ranges) {
    if (!(value >= r.min && value <= r.max)) continue;
    if (!best || byPrecedence(r, best) < 0) best = r;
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
