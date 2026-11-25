import { expect, test as base, chromium, firefox, webkit, type BrowserType, type Page } from "@playwright/test";

/**
 * A drag begun in an XY pad must not scroll the page, wherever the mouse goes (the pad holds the pointer by capture)
 * nor under the wheel / trackpad; at rest the wheel over the pad still scrolls the page. Desktop (mouse, no touch),
 * in the three engines. Reads only: nothing is saved on the server except the pad's own position moves (none here:
 * the pointer is pressed at a point the pad already sends to, then released).
 */
const engines: [string, BrowserType][] = [["chromium", chromium], ["webkit", webkit], ["firefox", firefox]];

async function openLongPage(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1200, height: 700 });
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
  await page.evaluate(() => {
    const spacer = document.createElement("div");
    spacer.style.height = "3000px";
    document.body.appendChild(spacer);
    scrollTo(0, 300);
  });
}

for (const [name, type] of engines) {
  base(`${name}: a drag in the XY pad keeps the page still, the wheel at rest still scrolls it`, async ({ baseURL }) => {
    // an engine that cannot start on this machine (Firefox here fails on its profile folder) is skipped, said so
    const browser = await type.launch().catch((e: Error) => {
      base.skip(true, `${name} does not start here: ${e.message.split("\n")[0]}`);
      throw e;
    });
    try {
      const page = await (await browser.newContext({ baseURL, locale: "fr-FR" })).newPage();
      await openLongPage(page);
      const pad = page.locator(".xy .pad").first();
      const box = (await pad.boundingBox())!;
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      const pageY = (): Promise<number> => page.evaluate(() => window.scrollY);
      expect(await pageY()).toBe(300);

      await page.mouse.move(cx, cy);
      await page.mouse.down();
      for (const [tx, ty] of [[cx, box.y - 90], [cx, box.y + box.height + 300], [box.x - 300, cy], [1190, 695]]) {
        for (let i = 1; i <= 6; i++) await page.mouse.move(cx + ((tx - cx) * i) / 6, cy + ((ty - cy) * i) / 6);
        await page.waitForTimeout(150);
        expect(await pageY(), `mouse out at ${tx},${ty}`).toBe(300);
      }
      await page.mouse.wheel(0, 250);
      await page.waitForTimeout(300);
      expect(await pageY(), "wheel during the drag").toBe(300);
      await page.mouse.up();

      // the drag over, the wheel scrolls the page again
      await page.mouse.move(cx, cy);
      await page.mouse.wheel(0, 250);
      await expect.poll(pageY).toBeGreaterThan(300);
    } finally {
      await browser.close();
    }
  });
}
