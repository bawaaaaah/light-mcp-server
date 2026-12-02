// How a definition plan is asked for again with the confirmations ticked on it, shared by the definition editor
// (library.edit, library.edit.restore) and « Remplacer » at import (fixture.definition.add): pure, the request injected.

/** The confirmations of a definition plan, as DefinitionMigrationPreview edits them (its MigrationOptions). */
export interface ReviewOptions {
  modeMap?: Record<string, string>;
  force?: boolean;
  confirmLosses?: boolean;
  confirmShared?: boolean;
  /** The venue settings listed as no longer applying. */
  confirmCorrections?: boolean;
}

/** True when the options carry a confirmation the operator gave on a plan they saw (the mode mapping is not one). */
export const hasConfirmations = (options: ReviewOptions): boolean =>
  Boolean(options.force || options.confirmLosses || options.confirmShared || options.confirmCorrections);

/**
 * Asks for the plan with `options`. Confirmations belong to the report the operator saw (`seen`): when the plan came
 * back for another scope (a patch, show or venue edit in between, even during that dry run), they are dropped and the
 * plan asked again with the mode mapping alone. `request` answers undefined to stop (the caller said why).
 */
export async function requestWithConfirmations<P extends { reviewVersion: string }>(
  request: (options: ReviewOptions) => Promise<P | undefined>,
  options: ReviewOptions,
  seen?: { reviewVersion: string },
): Promise<{ plan: P; options: ReviewOptions } | undefined> {
  const plan = await request(options);
  if (!plan) return undefined;
  if (!hasConfirmations(options) || !seen || seen.reviewVersion === plan.reviewVersion) return { plan, options };
  const mapping: ReviewOptions = { modeMap: options.modeMap };
  const again = await request(mapping);
  return again && { plan: again, options: mapping };
}
