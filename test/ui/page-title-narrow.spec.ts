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
    const title = page.locator("header.top .page-title");
    await expect(title).toHaveText(name);
    await expect(title).not.toHaveClass(/title-cut/);
    expect(await title.evaluate((el) => getComputedStyle(el).clipPath)).toBe("none");
    const box = (await title.boundingBox())!;
    expect(box.width).toBeGreaterThan(10);
    await page.context().close();
  });
}

