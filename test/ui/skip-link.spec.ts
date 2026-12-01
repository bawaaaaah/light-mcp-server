import { expect, test } from "@playwright/test";
import { loginWithPin } from "./nav.js";

/** The skip link: the first Tab of the page reaches « Aller au contenu », Enter puts the focus on the page itself (main). */
test("the first Tab reaches the skip link, Enter moves the focus to main", async ({ page }) => {
  await loginWithPin(page, "9999");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const link = page.getByRole("link", { name: "Aller au contenu" });
  await expect(link).toBeAttached();
  await page.keyboard.press("Tab");
  await expect(link).toBeFocused();
  const box = (await link.boundingBox())!;
  expect(box.y + box.height, "on screen once focused").toBeGreaterThan(0);
  const hash = await page.evaluate(() => location.hash);
  await page.keyboard.press("Enter");
  await expect(page.locator("main")).toBeFocused();
  expect(await page.evaluate(() => location.hash), "the router's address is not touched").toBe(hash);
});

test("the skip link is out of sight until it has the focus, and is worded in English too", async ({ page }) => {
  await loginWithPin(page, "9999");
  const link = page.getByRole("link", { name: "Aller au contenu" });
  const resting = (await link.boundingBox())!;
  expect(resting.y + resting.height, "off screen at rest").toBeLessThanOrEqual(0);
  await page.getByLabel("Langue").selectOption("en");
  const english = page.getByRole("link", { name: "Skip to content" });
  await expect(english).toBeAttached();
  await expect(page.getByRole("link", { name: "Aller au contenu" })).toHaveCount(0);
});

test("main carries the id the skip link points at", async ({ page }) => {
  await loginWithPin(page, "9999");
  await expect(page.locator("main#main")).toHaveAttribute("tabindex", "-1");
  await expect(page.getByRole("link", { name: "Aller au contenu" })).toHaveAttribute("href", "#main");
});
