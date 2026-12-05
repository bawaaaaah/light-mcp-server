import { expect, type Browser, type Page } from "@playwright/test";

/** Who signs in, the size of the window and whether it is a touch one (a 375 px touch phone by default, signed in as the administrator; `touch: false` keeps the narrow window with a mouse, a fine pointer). */
export type PhoneOptions = { user?: string; pin?: string; viewport?: { width: number; height: number }; touch?: boolean };

/** A signed-in user on a phone-sized window (a coarse pointer unless `touch: false`), for the audit's small layout defects. */
export async function phone(browser: Browser, { user = "admin", pin = "9999", viewport = { width: 375, height: 812 }, touch = true }: PhoneOptions = {}): Promise<Page> {
  const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, locale: "fr-FR" });
  const page = await context.newPage();
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption(user);
  await page.getByPlaceholder(/PIN/).fill(pin);
  await page.locator("form.pin-login button[type=submit]").click();
  await expect(page.locator("header.top")).toBeVisible();
  return page;
}
