import type { Page } from "@playwright/test";

/**
 * Goes to a page by its name in the navigation: straight from the side bar on a computer, through the
 * ☰ drawer below 1000 px (it closes on the choice).
 */
export async function openPage(page: Page, name: string, exact = false): Promise<void> {
  const burger = page.locator("button.menu-button");
  if (await burger.isVisible()) await burger.click();
  await page.locator("nav.pages").getByRole("button", { name, exact }).first().click();
}
