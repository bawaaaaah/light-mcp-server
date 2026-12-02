/** The media query of `isTouchPrimary`: no hover, or a coarse primary pointer (the UI tests check their windows with it). */
export const TOUCH_PRIMARY_QUERY = "(hover: none), (pointer: coarse)";

/**
 * Whether the primary pointer of this device is a touch screen: the user points with a finger (a
 * phone, a tablet). A laptop with a mouse and a touch screen answers false: the mouse stays the
 * primary pointer there. The media query is injectable, so this runs without a browser.
 *
 * Also what decides an autofocused text field (`autoFocus={!isTouchPrimary()}`): with a finger, the on-screen keyboard
 * would open as the panel opens and cover it; with a keyboard and a mouse, the focus saves a click. The primary pointer,
 * not `any-pointer`: a laptop with a touch screen is used with its keyboard and keeps the autofocus, while the 44 px
 * targets of the style sheet follow `any-pointer` (a touch screen is there to be pressed whatever the main pointer).
 */
export function isTouchPrimary(match?: (query: string) => { matches: boolean }): boolean {
  // globalThis, not window: the server's typecheck compiles the tests that import this file
  const ask = match ?? (globalThis as { matchMedia?: (query: string) => { matches: boolean } }).matchMedia?.bind(globalThis);
  return ask ? ask(TOUCH_PRIMARY_QUERY).matches : false;
}


/** Whether the system is asked for less motion (a setting some people make for their health): the freeze of fast previews is then on by default. */
export function prefersReducedMotion(match?: (query: string) => { matches: boolean }): boolean {
  const ask = match ?? (globalThis as { matchMedia?: (query: string) => { matches: boolean } }).matchMedia?.bind(globalThis);
  return ask ? ask("(prefers-reduced-motion: reduce)").matches : false;
}
