import type { Texts } from "./i18n.js";

export interface LookLaunch {
  warnings?: string[];
  /** Said once, apart from the conflicts the lists already show: « n'éclaire pas seul » (look.go). */
  notes?: string[];
  subLooks?: { skipped: { id: string; reason: string }[] };
}

/** Everything a launch said: the editor reads all of it. */
export function launchMessages(result: LookLaunch, texts: Texts["subLooks"]): string[] {
  return (result.warnings ?? []).concat(launchNotes(result, texts));
}

/** What the lists do not already say (their marks and `SubLookWarnings` show the conflicts): the notes and the skipped sub-looks. */
export function launchNotes(result: LookLaunch, texts: Texts["subLooks"]): string[] {
  return (result.notes ?? []).concat((result.subLooks?.skipped ?? []).map(({ id, reason }) => texts.skipped.replace("{id}", () => id).replace("{reason}", () => reason)));
}
