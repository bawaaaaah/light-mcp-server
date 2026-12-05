/** The heads an XY pad controls, as the server's `Target` says them (`fixtures` or `group`; neither: every head). */
export type PadTarget = { fixtures?: string[]; group?: string };

/**
 * A head given but not known yet (an empty id, as the guided calibration has before its list is read) controls no head:
 * `fixtures: []`, never the empty target, which the server reads as every head. Otherwise a head, else a group, else
 * every head (a Live widget without a group, on purpose).
 */
export const padTarget = (fixture: string | undefined, group: string | undefined): PadTarget =>
  fixture !== undefined ? { fixtures: fixture ? [fixture] : [] } : group ? { group } : {};

/** A pad that names its heads and has none: nothing to hand back or send home, so nothing is sent. */
export const controlsNoHead = (target: PadTarget): boolean => target.fixtures !== undefined && target.fixtures.length === 0;
