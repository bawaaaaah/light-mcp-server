import { expect, test, type Page } from "@playwright/test";

// A download made in the page (saveBlob) hands the browser a blob URL. Chromium and WebKit read it as soon as the link
// is clicked (even a URL revoked at once downloads), so the long lifetime is an unverified precaution: Safari on iOS
// may read the blob again at the tap on its "Download?" sheet, which no test here can show. These tests pin that
// lifetime and the release of the link and of the URL afterwards; they run in Chromium and in WebKit (the config's
// two projects).

async function openSongs(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const made: string[] = [];
    const create = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (obj: Blob | MediaSource) => { const url = create(obj); made.push(url); return url; };
    (window as unknown as { __blobUrls: string[] }).__blobUrls = made;
    const revoked: string[] = [];
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url: string) => { revoked.push(url); revoke(url); };
    (window as unknown as { __blobRevoked: string[] }).__blobRevoked = revoked;
  });
  await page.clock.install();
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await page.locator("nav.pages button", { hasText: "Chants" }).click();
  // stop the time before any click: a slow machine must not let the 60 s lifetime start to run out on its own
  await page.clock.pauseAt(new Date(Date.now() + 1000));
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

test("a storyboard that arrives after the page left makes no blob URL to leak", async ({ page }) => {
  test.slow(); // WebKit starts slowly on a loaded machine
  await openSongs(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/commands/export.board", async (route) => { await held; await route.continue(); });
  await page.getByRole("button", { name: "Planche Chant test" }).click();
  await page.locator("nav.pages button", { hasText: "Fichiers" }).click();
  const answered = page.waitForResponse("**/commands/export.board");
  release();
  await (await answered).finished();
  // let the page's own continuations run (a message is a task of its own, after the promise jobs)
  for (let i = 0; i < 3; i++) await page.evaluate(() => new Promise<void>((done) => { const c = new MessageChannel(); c.port1.onmessage = () => done(); c.port2.postMessage(0); }));
  const { made, revoked } = await page.evaluate(() => {
    const w = window as unknown as { __blobUrls: string[]; __blobRevoked: string[] };
    return { made: w.__blobUrls.length, revoked: w.__blobRevoked.length };
  });
  expect(revoked).toBe(made);
});
