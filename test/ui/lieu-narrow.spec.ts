import { expect, test, type Page } from "@playwright/test";
import { afterResize, openPage } from "./nav.js";

/**
 * The Lieu page at the narrowest phone width (320 px): the page itself never scrolls sideways. A wide table or a long
 * unbroken label scrolls inside its own container, it does not push the body wider than the window.
 */
async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}

/** The elements whose right edge passes the window and that no scrolling ancestor clips. */
const overflowing = (page: Page) =>
  page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const clipped = (el: Element): boolean => {
      for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
        const o = getComputedStyle(p).overflowX;
        if (o === "auto" || o === "scroll" || o === "hidden" || o === "clip") return true;
      }
      return false;
    };
    return Array.from(document.body.querySelectorAll("*"))
      .filter((el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().right > width + 0.5 && !clipped(el))
      .slice(0, 8)
      .map((el) => {
        const chain: string[] = [];
        for (let p: Element | null = el; p && p !== document.body && chain.length < 6; p = p.parentElement) chain.push(`${p.tagName.toLowerCase()}${p.id ? `#${p.id}` : ""}.${String(p.className).slice(0, 30)}`);
        return `${chain.join(" < ")} right=${Math.round(el.getBoundingClientRect().right)}`;
      });
  });

test("à 320 px, la page Lieu ne défile pas horizontalement", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await login(page);
  await openPage(page, "Lieu", true);
  await expect(page.getByRole("heading", { name: /Patch/ })).toBeVisible();
  await afterResize(page);
  const scroll = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
  const culprits = await overflowing(page);
  expect(scroll.scrollWidth, `elements past the window: ${culprits.join(" | ")}`).toBeLessThanOrEqual(scroll.clientWidth);
});
