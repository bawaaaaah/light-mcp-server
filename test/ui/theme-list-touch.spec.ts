import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
import { phone } from "./phone.js";

/** Under a finger the theme list (Show, song editor) has no inner scroll and its chip × is 44 px. */
test.use({ trace: "off", screenshot: "off" });
test.setTimeout(60_000);

async function checkThemeList(page: Page): Promise<void> {
  const list = page.locator(".theme-picker .theme-list").first();
  await expect(list.locator("button").first()).toBeVisible();
  await list.locator("button").first().click(); // a chosen one: its chip, with its ×
  const cross = page.locator(".theme-picker .chip button").first();
  await expect(cross).toBeVisible();
  const box = (await cross.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  // no inner scroll: the page scrolls, so a row of chips is never cut in two by a box's edge
  const { scrollHeight, clientHeight } = await list.evaluate((el) => ({ scrollHeight: el.scrollHeight, clientHeight: el.clientHeight }));
  expect(scrollHeight).toBeLessThanOrEqual(clientHeight);
  // and it is the rule that says so: no cap, nothing clipped or scrolled
  expect(await list.evaluate((el) => ({ maxHeight: getComputedStyle(el).maxHeight, overflowY: getComputedStyle(el).overflowY }))).toEqual({ maxHeight: "none", overflowY: "visible" });
}

test("touch: Show's theme list has no inner scroll and its chip × is 44 px", async ({ browser }) => {
  const page = await phone(browser);
  await openPage(page, "Show", true);
  await page.getByRole("heading", { name: "Créer un look par intention" }).scrollIntoViewIfNeeded();
  await checkThemeList(page);
  await page.context().close();
});

test("touch: the song editor's theme list has no inner scroll and its chip × is 44 px", async ({ browser }) => {
  const page = await phone(browser);
  await openPage(page, "Chants", true);
  await page.getByRole("button", { name: /Nouveau chant/ }).click();
  await checkThemeList(page);
  await page.context().close();
});
