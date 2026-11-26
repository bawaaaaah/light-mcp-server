import { expect, type Page } from "@playwright/test";

/**
 * Goes to a page by its name in the navigation: straight from the side bar on a computer, through the
 * ☰ drawer below 1000 px (which closes on the choice). Waits for the header, so that it can be called
 * right after the sign-in, and retries if the window was just resized under it.
 */
export async function openPage(page: Page, name: string, exact = false): Promise<void> {
  await page.locator("header.top").waitFor();
  await expect(async () => {
    const tab = page.locator("nav.pages").getByRole("button", { name, exact }).first();
    const burger = page.locator("button.menu-button");
    if (!(await tab.isVisible()) && (await burger.isVisible())) await burger.click({ timeout: 2000 });
    await tab.click({ timeout: 2000 });
  }).toPass({ timeout: 15_000 });
}
