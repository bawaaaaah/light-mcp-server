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
    // settles, with whether the answer was a success, once the page has read export.board's answer: what follows in the
    // page is promise jobs only
    let boardRead!: (ok: boolean) => void;
    (window as unknown as { __boardRead: Promise<boolean> }).__boardRead = new Promise<boolean>((done) => { boardRead = done; });
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called back with its Response as `this`
    const json: (this: Response) => Promise<unknown> = Response.prototype.json;
    Response.prototype.json = async function (this: Response): Promise<unknown> {
      const body = await json.call(this);
      if (this.url.includes("/commands/export.board")) boardRead(this.ok);
      return body;
    };
  });
  await page.clock.install();
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await page.locator("nav.pages button", { hasText: "Chants" }).click();
  // an earlier spec leaves an empty setlist selected on the test server (no command deselects one): show every song
  await page.getByLabel("Setlist", { exact: true }).selectOption("");
  await expect(page.getByRole("button", { name: "Planche Chant test" })).toBeVisible();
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
  await page.locator(".board").getByRole("button", { name: /^(Fermer l[ae] (planche|tableau)|Close the storyboard)$/ }).click();
  expect(await readable(page)).toBe(false);
  await page.getByRole("button", { name: "Planche Chant test" }).click();
  await expect(page.locator(".board a", { hasText: "SVG" })).toBeVisible();
  await page.evaluate(() => { (window as unknown as { __blobUrls: string[] }).__blobUrls.splice(0, 1); }); // look at the second URL only
  expect(await readable(page)).toBe(true);
  await page.locator("nav.pages button", { hasText: "Fichiers" }).click();
  expect(await readable(page)).toBe(false);
});

test("a storyboard that arrives after the page left makes no blob URL", async ({ page }) => {
  test.slow(); // WebKit starts slowly on a loaded machine
  await openSongs(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/commands/export.board", async (route) => { await held; await route.continue(); });
  await page.getByRole("button", { name: "Planche Chant test" }).click();
  await page.locator("nav.pages button", { hasText: "Fichiers" }).click();
  release();
  // the answer is read, then a task of its own runs after every promise job it started (showBoard's included)
  const { ok, made } = await page.evaluate(async () => {
    const w = window as unknown as { __boardRead: Promise<boolean>; __blobUrls: string[] };
    const answeredOk = await w.__boardRead;
    await new Promise<void>((done) => { const c = new MessageChannel(); c.port1.onmessage = () => done(); c.port2.postMessage(0); });
    return { ok: answeredOk, made: w.__blobUrls.length };
  });
  expect(ok, "export.board answered with an error: the page would skip the board whatever the guard").toBe(true);
  expect(made).toBe(0);
});
