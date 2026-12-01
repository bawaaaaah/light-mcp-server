import { expect, test } from "@playwright/test";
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
