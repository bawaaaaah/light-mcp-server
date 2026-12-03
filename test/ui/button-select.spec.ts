import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
import { phone } from "./phone.js";

/**
 * A control is pressed, never read as text (decision of 2026-12-03): no button, menu entry, tab or disclosure has its words
 * selected by a long press, and iOS offers no callout on it; fields and plain text stay selectable. Runs in Chromium and
 * WebKit (both report `user-select`; only iOS knows `-webkit-touch-callout`, read in the style sheet served).
 */

/** The computed `user-select` of every visible element matching `selector`, as « tag «text»: value ». */
const selects = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((els) =>
    els
      .filter((el) => (el as HTMLElement).offsetParent !== null)
      .map((el) => {
        const style = getComputedStyle(el);
        const text = ((el as HTMLElement).innerText || el.getAttribute("aria-label") || "").trim().slice(0, 24);
        return `${el.tagName.toLowerCase()} «${text}»: ${style.userSelect || style.webkitUserSelect}`;
      }),
  );

async function servedControlRule(page: Page): Promise<boolean> {
  const hrefs = await page.evaluate(() => [...document.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]")].map((l) => l.href));
  for (const href of hrefs) {
    const css = await (await page.request.get(href)).text();
    // the rule that starts with `button` and holds the callout
    if (/(^|[,}\s])button,[^{]*\[role=["']?button["']?\][^{]*\{[^}]*-webkit-touch-callout:\s*none/.test(css)) return true;
  }
  return false;
}

test("no button, menu entry, tab or disclosure is selectable text; fields and plain text are", async ({ browser }) => {
  const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
  try {
    for (const name of ["Live", "Lieu", "Show"]) {
      await openPage(page, name, true);
      await page.waitForTimeout(400);
      const controls = await selects(page, "main button, main summary, main [role=button], main [role=tab], header button");
      expect(controls.length, name).toBeGreaterThan(3);
      expect(controls.filter((c) => !c.endsWith(": none")), name).toEqual([]);
      const fields = await selects(page, "main input[type=text], main input:not([type]), main input[type=search], main textarea");
      expect(fields.length, name).toBeGreaterThan(0);
      expect(fields.filter((c) => c.endsWith(": none")), name).toEqual([]);
    }
    // plain text: a heading of the page
    const heading = await selects(page, "main h2");
    expect(heading.length).toBeGreaterThan(0);
    expect(heading.filter((c) => c.endsWith(": none"))).toEqual([]);
    expect(await servedControlRule(page)).toBe(true);
  } finally {
    await page.context().close();
  }
});
