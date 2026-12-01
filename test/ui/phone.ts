import { expect, type Browser, type Page } from "@playwright/test";

/** Who signs in, and the size of the touch window (a 375 px phone by default, signed in as the administrator). */
export type PhoneOptions = { user?: string; pin?: string; viewport?: { width: number; height: number } };

/** A signed-in user on a touch phone (coarse pointer), for the audit's small layout defects. */
export async function phone(browser: Browser, { user = "admin", pin = "9999", viewport = { width: 375, height: 812 } }: PhoneOptions = {}): Promise<Page> {
  const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true, locale: "fr-FR" });
  const page = await context.newPage();
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption(user);
  await page.getByPlaceholder(/PIN/).fill(pin);
  await page.locator("form.pin-login button[type=submit]").click();
  await expect(page.locator("header.top")).toBeVisible();
  return page;
}
