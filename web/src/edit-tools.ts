/**
 * The edit tools of a dashboard (its name, settings and palette) fold away under the bar's « Outils » toggle so that the
 * grid gets the room (docs/specs/ui-dashboards.md). Until the user chooses, they start folded when the tools would take
 * more than this share of the window's height, open otherwise. The rule decides, not the device: an iPad either way up
 * and a phone fold them; a 1440 x 900 desktop window keeps them open with a few looks (about 36 %), not with thirty.
 */
export const TOOLS_OPEN_MAX_SHARE = 0.4;

/**
 * Whether the edit tools start open, the user having chosen nothing on this device: `block` is the height of the bar and
 * of the tools laid out open, in px, `viewport` the window's height. A window with no height (not laid out) keeps them open.
 */
export function toolsStartOpen(block: number, viewport: number, share = TOOLS_OPEN_MAX_SHARE): boolean {
  if (!(viewport > 0)) return true;
  return block <= viewport * share;
}

/** Whether the tools are open: the choice kept on this device (null: none made yet), else what the window decided. */
export function toolsOpen(choice: boolean | null, auto: boolean): boolean {
  return choice ?? auto;
}
