import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
import { phone } from "./phone.js";

/**
 * A control is pressed, never read as text (decision of 2026-12-03): no control (a button, a menu entry, a tab) has its words
 * selected by a long press, and iOS offers no callout on it; fields, plain text, information chips and disclosures stay selectable. Runs in Chromium and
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

test("no control (button, menu entry, tab) is selectable text; fields, plain text, information chips and disclosures are", async ({ browser }) => {
  const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
  try {
    for (const name of ["Live", "Lieu", "Show"]) {
      await openPage(page, name, true);
      await page.waitForTimeout(400);
      const controls = await selects(page, "main button, main [role=button], main [role=tab], header button");
      expect(controls.length, name).toBeGreaterThan(3);
      expect(controls.filter((c) => !c.endsWith(": none")), name).toEqual([]);
      const fields = await selects(page, "main input[type=text], main input:not([type]), main input[type=search], main textarea");
      expect(fields.length, name).toBeGreaterThan(0);
      expect(fields.filter((c) => c.endsWith(": none")), name).toEqual([]);
    }
    // a disclosure of the page (« Récemment supprimés »...) carries words people copy: selectable
    const summaries = await selects(page, "main summary");
    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries.filter((c) => c.endsWith(": none"))).toEqual([]);
    // plain text: a heading of the page
    const heading = await selects(page, "main h2");
    expect(heading.length).toBeGreaterThan(0);
    expect(heading.filter((c) => c.endsWith(": none"))).toEqual([]);
    // real menu entries: the levels of « Figer les lyres »
    await page.getByTestId("motion-lock-bar").getByRole("button", { name: "Niveau du verrou des lyres" }).click();
    const levels = await selects(page, "[role=menu] [role=menuitemradio]");
    expect(levels.length).toBeGreaterThan(1);
    expect(levels.filter((c) => !c.endsWith(": none"))).toEqual([]);
    await page.keyboard.press("Escape");
    // each family as the rule names it, and what it leaves out (an information chip, a disclosure), put in the page
    // each one under a key of its own (`data-family`), read one by one
    const families = await page.evaluate(() => {
      const host = document.createElement("div");
      host.innerHTML =
        '<button data-family="button">b</button><div role="button" data-family="role-button">b</div>' +
        '<div role="menuitem" data-family="menuitem">m</div><div role="menuitemradio" data-family="menuitemradio">r</div>' +
        '<div role="menuitemcheckbox" data-family="menuitemcheckbox">c</div><div role="tab" data-family="tab">t</div>' +
        '<input type="button" value="i" data-family="input-button"><input type="submit" value="s" data-family="input-submit">' +
        '<span class="chip" data-family="chip">info</span><details><summary data-family="summary">hôte</summary></details>' +
        '<div contenteditable="true" data-family="editable">e</div>';
      document.querySelector("main")!.append(host);
      const out: Record<string, string> = {};
      for (const el of host.querySelectorAll<HTMLElement>("[data-family]")) {
        const style = getComputedStyle(el);
        out[el.dataset.family!] = style.userSelect || style.webkitUserSelect;
      }
      host.remove();
      return out;
    });
    for (const family of ["button", "role-button", "menuitem", "menuitemradio", "menuitemcheckbox", "tab", "input-button", "input-submit"]) expect(families[family], family).toBe("none");
    for (const family of ["chip", "summary", "editable"]) {
      expect(families[family], family).toBeDefined();
      expect(families[family], family).not.toBe("none");
    }
    expect(await servedControlRule(page)).toBe(true);
  } finally {
    await page.context().close();
  }
});
