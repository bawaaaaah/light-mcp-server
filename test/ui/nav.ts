import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Goes to a page by its name in the navigation: straight from the side bar on a computer, through the
 * ☰ drawer below 1000 px (which closes on the choice), or, for a role left with Live and its account,
 * through the fixed « ◉ Live » and the header's « Compte ». Waits for the header, so that it can be
 * called right after the sign-in, and retries if the window was just resized under it.
 */
export async function openPage(page: Page, name: string, exact = false): Promise<void> {
  await page.locator("header.top").waitFor();
  await expect(async () => {
    const tab = page.locator("nav.pages").getByRole("button", { name, exact }).first();
    const burger = page.locator("button.menu-button");
    if (!(await tab.isVisible())) {
      if (await page.locator("button.account-direct").isVisible()) {
        // no drawer for this role: the two pages are one tap away in the header
        if (/^live$/i.test(name)) {
          if (await page.locator("button.live-fab").count()) await page.locator("button.live-fab").click({ timeout: 2000 });
        } else await page.locator("button.account-direct").click({ timeout: 2000 });
        return;
      }
      if (await burger.isVisible()) await burger.click({ timeout: 2000 });
    }
    await tab.click({ timeout: 2000 });
  }).toPass({ timeout: 15_000 });
}

/**
 * Lets the layout follow a resize: the app switches between the side bar and the drawer on the media query's
 * change event, which comes a frame after the window's new size. Measure after this, not right after `setViewportSize`.
 */
export async function afterResize(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

/** PINs set by test/ui/server.ts, and the user each one belongs to. */
export const PIN_USERS: Record<string, string> = { "1234": "regisseur", "9999": "admin", "5678": "benevole", "1357": "lecture" };

/** Signs in with a PIN from the sign-in screen and waits for the header. */
export async function loginWithPin(page: Page, pin = "1234"): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption(PIN_USERS[pin]!);
  await page.getByPlaceholder(/PIN/).fill(pin);
  await page.locator("form.pin-login button[type=submit]").click();
  await page.locator("header.top").waitFor();
}

/** The bar's « Outils » toggle of a dashboard being edited (exact: « Épingler les outils » holds the word too). */
export const editToolsToggle = (page: Page): Locator => page.locator(".dash-top .bar").getByRole("button", { name: "Outils", exact: true });

/**
 * Opens the edit tools of a dashboard being edited (its name, settings and palette), which a short window folds at the
 * start of edit mode (web/src/edit-tools.ts): for a spec about what they hold, not about folding them.
 */
export async function openEditTools(page: Page): Promise<void> {
  const toggle = editToolsToggle(page);
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  // what sticks at the top grew: let the page's measure of it (--live-top, a ResizeObserver) follow before a spec reads it
  const covered = () => page.evaluate(() => getComputedStyle(document.documentElement).scrollPaddingTop);
  let last = "";
  await expect.poll(async () => {
    await afterResize(page);
    const now = await covered();
    const still = now === last;
    last = now;
    return still;
  }).toBe(true);
}

/** Points of a fixture's drawing tried in turn, as fractions of its box. */
const CENTRE_FIRST = [[0.5, 0.5], [0.85, 0.85], [0.15, 0.15]] as const;
/** Off the centre only, where a head's beam arrow starts and takes the click. */
export const OFF_CENTRE = [[0.85, 0.85], [0.15, 0.85], [0.85, 0.15], [0.15, 0.15]] as const;

/**
 * Opens the fixture panel by a click on a fixture's drawing on a stage plan. The box is measured again at each try:
 * right after a page opens or a window is resized, the plan may not be drawn at its final size yet.
 */
export async function openFixturePanel(page: Page, body: Locator, spots: readonly (readonly [number, number])[] = CENTRE_FIRST): Promise<void> {
  const panel = page.locator(".fixture-panel");
  let tries = 0;
  await expect(async () => {
    if (!(await panel.isVisible())) {
      const [fx, fy] = spots[tries++ % spots.length]!;
      const box = (await body.boundingBox())!;
      await body.click({ position: { x: box.width * fx, y: box.height * fy }, timeout: 1500 });
    }
    await expect(panel).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
}
