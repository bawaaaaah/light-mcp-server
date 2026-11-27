import { expect, test, type Page } from "@playwright/test";

// A download made in the page (saveBlob) hands the browser a blob URL. Chromium and WebKit read it as soon as the link
// is clicked (even a URL revoked at once downloads), so the long lifetime is only a precaution for Safari on iOS,
// whose "Download?" sheet needs the blob until the tap. These tests pin that lifetime and the release of the link and
// of the URL afterwards; they run in Chromium and in WebKit (the config's two projects).

async function openSongs(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const made: string[] = [];
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (obj: Blob | MediaSource) => { const url = create(obj); made.push(url); return url; };
    (window as unknown as { __blobUrls: string[] }).__blobUrls = made;
  });
  await page.clock.install();
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await page.locator("nav.pages button", { hasText: "Chants" }).click();
}

/** Whether the only blob URL the page made can still be read. */
const readable = (page: Page): Promise<boolean> => page.evaluate(async () => {
  const urls = (window as unknown as { __blobUrls: string[] }).__blobUrls;
  if (urls.length !== 1) throw new Error(`expected one blob URL, got ${urls.length}`);
  return fetch(urls[0]!).then((r) => r.ok, () => false);
});

test("a blob download keeps its URL and hidden link a minute, then lets both go", async ({ page }) => {
  test.slow(); // WebKit starts slowly on a loaded machine
  await openSongs(page);
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 20_000 }), page.getByRole("button", { name: "MIDI Chant test" }).click()]);
  expect(download.suggestedFilename()).toBe("Chant test.mid");
  const link = page.locator("a[download][hidden]");
  await expect(link).toHaveCount(1);
  await page.clock.fastForward(59_000);
  expect(await readable(page)).toBe(true);
  await expect(link).toHaveCount(1);
  await page.clock.fastForward(2_000);
  await expect(link).toHaveCount(0);
  expect(await readable(page)).toBe(false);
});

test("the storyboard's blob URL is let go when it is closed and when the page leaves", async ({ page }) => {
  test.slow(); // WebKit starts slowly on a loaded machine
  await openSongs(page);
  await page.getByRole("button", { name: "Planche Chant test" }).click();
  await expect(page.locator(".board a", { hasText: "SVG" })).toBeVisible();
  expect(await readable(page)).toBe(true);
  await page.locator(".board").getByRole("button", { name: "✕" }).click();
  expect(await readable(page)).toBe(false);
  await page.getByRole("button", { name: "Planche Chant test" }).click();
  await expect(page.locator(".board a", { hasText: "SVG" })).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __blobUrls: string[] }).__blobUrls.splice(0, 1); }); // look at the second URL only
  expect(await readable(page)).toBe(true);
  await page.locator("nav.pages button", { hasText: "Fichiers" }).click();
  expect(await readable(page)).toBe(false);
});
