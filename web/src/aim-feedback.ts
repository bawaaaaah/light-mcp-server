import { metresText } from "./target-status";
import type { Texts } from "./i18n";

type AimTexts = Pick<Texts, "decimalMark" | "sharedSights">;
type AimResult = { fixture: string; error?: string; unplaced?: true; missBy?: number };
export type AimReply = { results: AimResult[]; refused?: string[] };

export const estimatedMiss = (t: AimTexts, metres: number): string =>
  t.sharedSights.quickAimMiss.replace("{value}", metresText(metres, t.decimalMark));

export function aimMisses(t: AimTexts, results: readonly AimResult[], nameOf: (id: string) => string): string[] {
  return results.flatMap(({ fixture, error, missBy }) => error || missBy === undefined ? [] : [`${nameOf(fixture)} · ${estimatedMiss(t, missBy)}`]);
}
