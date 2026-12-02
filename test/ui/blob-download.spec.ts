import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";

// Exports are served by the server since T57 (export.download, then a single-use link answered with
// Content-Disposition): the page makes no blob URL for them, and the bearer token never goes into a URL. The
// storyboard still shows a blob URL made in the page, let go when it closes. These tests run in Chromium and in WebKit
// (the config's two projects). Whether Safari on iOS reads the link again at the tap on its "Download?" sheet (which
// a single-use token would refuse) no test here can show: it is a trial on the device.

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
  await openPage(page, "Chants");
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

test("an export is served by a single-use link: no blob URL, no bearer token in it, the file under its name", async ({ page }) => {
  test.slow(); // WebKit starts slowly on a loaded machine
  await openSongs(page);
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 20_000 }), page.getByRole("button", { name: "MIDI Chant test" }).click()]);
  expect(download.suggestedFilename()).toBe("Chant test.mid");
  const link = download.url();
  expect(link).toMatch(/\/api\/plugins\/light\/public\/download\/[A-Za-z0-9_-]{32}$/);
  const bearer = await page.evaluate(() => sessionStorage.getItem("token"));
  expect(bearer, "signed in: the session token is in this tab").toBeTruthy();
  expect(link).not.toContain(bearer!);
  expect(await page.evaluate(() => (window as unknown as { __blobUrls: string[] }).__blobUrls.length)).toBe(0);
  await expect(page.locator("a[download][hidden]")).toHaveCount(0);
  // used once by the download: the same link again is refused
  expect((await page.request.get(link)).status()).toBe(410);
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
  await openPage(page, "Fichiers");
  expect(await readable(page)).toBe(false);
});

test("a storyboard that arrives after the page left makes no blob URL", async ({ page }) => {
  test.slow(); // WebKit starts slowly on a loaded machine
  await openSongs(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/commands/export.board", async (route) => { await held; await route.continue(); });
  await page.getByRole("button", { name: "Planche Chant test" }).click();
  await openPage(page, "Fichiers");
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
