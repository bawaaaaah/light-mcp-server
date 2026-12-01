import { expect, test, type Page } from "@playwright/test";
import { openPage } from "./nav.js";
import { phone } from "./phone.js";

/** A checkbox with a long text keeps the text beside the box on a phone (MIDI, Import). */
test.use({ trace: "off", screenshot: "off" });
test.setTimeout(60_000);

async function sameLine(page: Page, text: RegExp): Promise<void> {
  const label = page.locator("label").filter({ hasText: text }).first();
  await expect(label).toBeVisible();
  const box = (await label.locator("input[type=checkbox]").boundingBox())!;
  // the text's first line, measured on its own text (the last element, or the last text node)
  const words = await label.evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el.lastElementChild?.tagName === "SPAN" ? el.lastElementChild : el.lastChild!);
    const rects = [...r.getClientRects()];
    return { top: Math.min(...rects.map((q) => q.top)), left: Math.min(...rects.map((q) => q.left)) };
  });
  expect(Math.abs(words.top - box.y)).toBeLessThanOrEqual(4); // the text starts on the box's line
  expect(words.left).toBeGreaterThanOrEqual(box.x + box.width - 1); // and beside it, not under it
}

test("375 px: MIDI's « MIDI de ce navigateur » text stays beside its checkbox", async ({ browser }) => {
  const page = await phone(browser);
  await openPage(page, "MIDI", true);
  await sameLine(page, /MIDI de ce navigateur/);
  await page.context().close();
});

test("375 px: Import's « Mesurer aussi la cadence » text stays beside its checkbox", async ({ browser }) => {
  const page = await phone(browser);
  await openPage(page, "Import", true);
  await sameLine(page, /Mesurer aussi la cadence/);
  await page.context().close();
});
