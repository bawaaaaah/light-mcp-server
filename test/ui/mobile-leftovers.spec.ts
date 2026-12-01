import { expect, test, type Page } from "@playwright/test";
import { openPage } from "./nav.js";

/**
 * What a phone leaves behind in the navigation and the sign-in screen: the back button and a typed address,
 * the sign-in boxes' width, the keyboard that opens by itself, the fields that make iOS zoom.
 */
const PIN_USERS: Record<string, string> = { "1234": "regisseur", "5678": "benevole", "9999": "admin" };

async function login(page: Page, pin = "1234"): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption(PIN_USERS[pin]!);
  await page.getByPlaceholder(/PIN/).fill(pin);
  await page.locator("form.pin-login button[type=submit]").click();
  await expect(page.locator("header.top")).toBeVisible();
}
const current = (page: Page) => page.locator("nav.pages button[aria-current=page]");

test("the back button and a typed address open the page the address names, never one the role may not open", async ({ page }) => {
  await login(page);
  await openPage(page, "Chants");
  await expect(current(page)).toHaveText(/Chants/);
  await openPage(page, "Show", true);
  await expect(current(page)).toHaveText(/Show/);
  await page.goBack();
  expect(page.url()).toContain("#songs");
  await expect(current(page)).toHaveText(/Chants/);
  // an address typed by hand
  await page.evaluate(() => (location.hash = "#settings"));
  await expect(current(page)).toHaveText(/Réglages/);
  // an unknown hash changes nothing
  await page.evaluate(() => (location.hash = "#nowhere"));
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
  await expect(current(page)).toHaveText(/Réglages/);
});

test("a hash forbidden to the role is ignored", async ({ page }) => {
  await login(page, "5678");
  await page.evaluate(() => (location.hash = "#show"));
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
  // followed, the page would be said reserved to this role; ignored, it stays where it was
  await expect(page.locator("section.reserved-page")).toHaveCount(0);
});

const focused = (page: Page) => page.evaluate(() => document.activeElement?.tagName ?? "");

test("with a mouse, the token field has the focus at load", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("form.token-login input")).toBeFocused();
});

test.describe("touch screen", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("no field has the focus at load, so the keyboard stays closed", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("form.token-login")).toBeVisible();
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    await page.waitForTimeout(300);
    expect(await focused(page)).toBe("BODY");
  });
});

/** The text fields of the page that are on screen: a checkbox, a slider or a button has no text for iOS to zoom on. */
async function smallFields(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const textual = (el: Element) => !(el instanceof HTMLInputElement) || !["checkbox", "radio", "range", "color", "file", "button", "submit", "reset", "image", "hidden"].includes(el.type);
    return [...document.querySelectorAll("input, select, textarea")]
      .filter((el) => textual(el) && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden")
      .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16)
      .map((el) => `${el.tagName.toLowerCase()}${el instanceof HTMLInputElement ? `[${el.type}]` : ""}.${el.className} ${getComputedStyle(el).fontSize}`);
  });
}

test.describe("touch tablet, 820 x 1180", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 820, height: 1180 } });
  for (const name of ["Live", "Show", "Lieu", "MIDI", "Chants", "Réglages"]) {
    test(`${name}: no field on screen is under 16 px, so iOS does not zoom on focus`, async ({ page }) => {
      test.setTimeout(60_000);
      await login(page, "9999");
      await openPage(page, name, name === "Live");
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(500);
      expect(await smallFields(page)).toEqual([]);
    });
  }
});

test("the sign-in screen fits a 375 px phone: no sideways scroll, forms inside their box", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await page.goto("/");
  await expect(page.locator("form.token-login")).toBeVisible();
  const m = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
    box: document.querySelector(".login")!.getBoundingClientRect().width,
    forms: [...document.querySelectorAll(".login form")].map((f) => f.getBoundingClientRect().width),
  }));
  expect(m.scroll).toBeLessThanOrEqual(m.client);
  for (const w of m.forms) expect(w).toBeLessThanOrEqual(m.box + 0.5);
});
