import { readFileSync } from "node:fs";
import { chromium, expect, test, webkit, type BrowserType } from "@playwright/test";

// A download made in the page (saveBlob) hands the browser a blob URL, which it reads when the download really
// starts: on a slow device that is long after the click. Revoking the URL a second later cancelled the download
// (`download.saveAs: canceled`). The browsers here start it fast, so the failure is pinned by the URL's lifetime:
// it must still be readable well after the old 1 s, and let go of when the page goes away.
for (const [name, type] of [["chromium", chromium], ["webkit", webkit]] as [string, BrowserType][]) {
  test(`blob download keeps its URL until the page leaves (${name})`, async ({ baseURL }) => {
    const browser = await type.launch();
    try {
      const context = await browser.newContext({ baseURL, locale: "fr-FR" });
      const page = await context.newPage();
      await page.addInitScript(() => {
        const made: string[] = [];
        const create = URL.createObjectURL.bind(URL);
        URL.createObjectURL = (obj: Blob | MediaSource) => { const url = create(obj); made.push(url); return url; };
        (window as unknown as { __blobUrls: string[] }).__blobUrls = made;
      });
      await page.goto("/");
      await page.locator("form.pin-login select").selectOption("regisseur");
      await page.getByPlaceholder(/PIN/).fill("1234");
      await page.locator("form.pin-login button").click();
      await page.locator("nav.pages button", { hasText: "Chants" }).click();
      const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "MIDI Chant test" }).click()]);
      expect(download.suggestedFilename()).toBe("Chant test.mid");
      expect(readFileSync((await download.path())!).subarray(0, 4).toString()).toBe("MThd");
      const readable = (): Promise<boolean> => page.evaluate(async () => {
        const urls = (window as unknown as { __blobUrls: string[] }).__blobUrls;
        if (urls.length !== 1) throw new Error(`expected one blob URL, got ${urls.length}`);
        return fetch(urls[0]!).then((r) => r.ok, () => false);
      });
      await page.waitForTimeout(3000); // the old code let go of the URL after 1 s
      expect(await readable()).toBe(true);
      await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
      expect(await readable()).toBe(false);
    } finally {
      await browser.close();
    }
  });
}
