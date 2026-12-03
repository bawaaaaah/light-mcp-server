/**
 * The edit tools of a dashboard (its name, settings and palette) fold away under the bar's « Outils » toggle so that the
 * grid gets the room (docs/specs/ui-dashboards.md, decision validated by the user on 2026-12-03). Until the user chooses,
 * a computer (a fine primary pointer) opens them; a touch screen (tablet, phone) folds them when, open, the bar and the
 * tools would take more than this share of the window's height, and opens them otherwise.
 */
export const TOOLS_OPEN_MAX_SHARE = 0.4;

/**
 * Whether the edit tools start open, the user having chosen nothing on this device: `touch` says whether the primary
 * pointer is a finger (touch.ts, `isTouchPrimary`), `block` is the height of the bar and of the tools laid out open, in
 * px, `viewport` the window's height. A computer always opens them; so does a window with no height (not laid out).
 */
export function toolsStartOpen(touch: boolean, block: number, viewport: number, share = TOOLS_OPEN_MAX_SHARE): boolean {
  if (!touch || !(viewport > 0)) return true;
  return block <= viewport * share;
}

/** Whether the tools are open: the choice kept on this device (null: none made yet), else what the window decided. */
export function toolsOpen(choice: boolean | null, auto: boolean): boolean {
  return choice ?? auto;
}
