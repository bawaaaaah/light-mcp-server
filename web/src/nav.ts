import type { Texts } from "./i18n.js";

export type Page = "live" | "songs" | "show" | "venue" | "library" | "console" | "midi" | "osc" | "import" | "notes" | "files" | "connect" | "settings" | "account";

/** The pages by what one does there; the side bar (computer) and the drawer (phone, tablet in portrait) show these groups. */
export const GROUPS: [keyof Texts, Page[]][] = [
  ["navPlay", ["live", "songs"]],
  ["navDesign", ["show", "venue", "library", "console"]],
  ["navConnect", ["midi", "osc", "connect"]],
  ["navData", ["import", "files", "notes"]],
  ["navSystem", ["settings", "account"]],
];
export const PAGES: Page[] = GROUPS.flatMap(([, pages]) => pages);

/**
 * Below this width the side bar becomes a drawer behind a ☰ button. The one place the threshold is written: the
 * app reads it with matchMedia and puts the `narrow` class on its root, the style sheet follows that class.
 */
export const NARROW_MAX_WIDTH = 999;
export const NARROW_QUERY = `(max-width: ${NARROW_MAX_WIDTH}px)`;

/** A swipe to the left at least this long (px), twice as horizontal as vertical, closes the drawer. */
export const SWIPE_CLOSE_PX = 60;
export const swipeClosesDrawer = (dx: number, dy: number): boolean => dx <= -SWIPE_CLOSE_PX && Math.abs(dx) > 2 * Math.abs(dy);

/** The drawer is open only on a narrow screen: a wish left over from before a rotation must not reopen it. */
export const settleDrawer = (wanted: boolean, narrow: boolean): boolean => wanted && narrow;

/**
 * A role left with nothing but Live and its account (a volunteer) gets a « Compte » button in place of ☰: a drawer
 * holding two pages is not worth a tap. Its language and sign-out then sit at the foot of the account page.
 */
export const directAccount = (allowed: readonly Page[]): boolean => allowed.includes("account") && allowed.every((p) => p === "live" || p === "account");

/** Taps from `from` to reach `to`: one for Live (« ◉ Live ») and for a direct account, two through ☰ and the drawer. */
export function drawerTaps(allowed: readonly Page[], to: Page, from: Page): number {
  if (from === to) return 0;
  return to === "live" || (to === "account" && directAccount(allowed)) ? 1 : 2;
}
