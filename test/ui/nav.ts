import { expect, type Page } from "@playwright/test";

/**
 * Goes to a page by its name in the navigation: straight from the side bar on a computer, through the
 * ☰ drawer below 1000 px (which closes on the choice), or, for a role left with Live and its account,
 * through the « ◉ Live » and « Compte » buttons of the header. Waits for the header, so that it can be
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
        const direct = /^live$/i.test(name) ? page.locator("button.live-button") : page.locator("button.account-direct");
        await direct.click({ timeout: 2000 });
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
