import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
import { phone } from "./phone.js";

/** The page's name in the narrow header must not be hidden when it fits whole (« MIDI » is about 31 px). */
test.use({ trace: "off", screenshot: "off" });
test.setTimeout(60_000);

for (const name of ["Lieu", "MIDI", "OSC"]) {
  test(`375 px: the page's name « ${name} » is shown whole, not cut`, async ({ browser }) => {
    const page = await phone(browser);
    await openPage(page, name, true);
    await expect(page.locator("header.top button.menu-button")).toBeVisible(); // the header has settled (always there, whether a show is open or not)
    const title = page.locator("header.top .page-title");
    await expect(title).toHaveText(name);
    // a positive state, awaited: the word fits whole (nothing truncated) and nothing hides it
    await expect(async () => {
      const state = await title.evaluate((el) => ({ over: el.scrollWidth - el.clientWidth, clip: getComputedStyle(el).clipPath, width: el.getBoundingClientRect().width }));
      expect(state.over).toBeLessThanOrEqual(1);
      expect(state.clip).toBe("none");
      expect(state.width).toBeGreaterThan(10);
    }).toPass({ timeout: 5_000 });
    await page.context().close();
  });
}

/** The page-title forced to its text's own width, less `short` px (it would otherwise take what the header leaves). */
async function forceWidth(page: Page, short: number): Promise<void> {
  await page.locator("header.top .page-title").evaluate((el, less) => {
    const text = document.createRange();
    text.selectNodeContents(el);
    el.style.flex = "none";
    el.style.width = `${Math.ceil(text.getBoundingClientRect().width * 64) / 64 - less}px`; // to 1/64 px, what the layout keeps
  }, short);
}

test("375 px: a word wider than its room by half a pixel is hidden, one that just fits is shown", async ({ browser }) => {
  const page = await phone(browser);
  await openPage(page, "MIDI", true);
  const title = page.locator("header.top .page-title");
  await expect(title).toHaveText("MIDI");
  await expect(title).not.toHaveClass(/title-cut/);
  await forceWidth(page, 0.5); // half a pixel short: the ellipsis would eat a part of a letter
  await expect(title).toHaveClass(/title-cut/);
  await forceWidth(page, 0); // exactly its width: whole, shown
  await expect(title).not.toHaveClass(/title-cut/);
  await page.context().close();
});
