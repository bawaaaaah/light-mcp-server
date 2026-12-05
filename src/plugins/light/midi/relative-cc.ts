/** Encoder protocols use the same 7-bit CC message with different signs and resting values. */
export const RELATIVE_CC_ENCODINGS = ["relative-twos", "relative-offset", "relative-signbit"] as const;
export const CC_ENCODINGS = ["absolute", ...RELATIVE_CC_ENCODINGS] as const;
export type CcEncoding = (typeof CC_ENCODINGS)[number];
export type RelativeCcEncoding = (typeof RELATIVE_CC_ENCODINGS)[number];

/** An unscoped relayed CC goes to both mapping types. A scoped value goes to only one. */
export const CC_SCOPES = ["absolute", "relative"] as const;
export type CcScope = (typeof CC_SCOPES)[number];

/** Fraction of the fixture's full travel per detent. */
export const DEFAULT_RELATIVE_STEP = 1 / 1080;

export function relativeCcDelta(encoding: RelativeCcEncoding, value: number): number {
  switch (encoding) {
    case "relative-twos":
      // Some controls send the reserved midpoint at rest.
      return value === 64 ? 0 : value < 64 ? value : value - 128;
    case "relative-offset":
      return value - 64;
    case "relative-signbit":
      return value < 64 ? value : -(value - 64);
  }
}

export function isRelativeCc(encoding: CcEncoding | undefined): encoding is RelativeCcEncoding {
  return encoding !== undefined && encoding !== "absolute";
}
