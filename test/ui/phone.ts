import { expect, type Browser, type Page } from "@playwright/test";

/** A signed-in admin on a 375 px touch phone (coarse pointer), for the audit's small layout defects. */
export async function phone(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true, locale: "fr-FR" });
  const page = await context.newPage();
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("admin");
  await page.getByPlaceholder(/PIN/).fill("9999");
  await page.locator("form.pin-login button[type=submit]").click();
  await expect(page.locator("header.top")).toBeVisible();
  return page;
}
