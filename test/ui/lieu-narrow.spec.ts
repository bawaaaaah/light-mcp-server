import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { command } from "./command.js";
import { openPage } from "./nav.js";
import { phone } from "./phone.js";

/**
 * The Lieu page at the narrowest phone width (320 px): the page itself never scrolls sideways. A long unbroken name
 * wraps inside its box, and a select whose options are long shrinks to its field, so nothing pushes the body wider than
 * the window. The test makes its own data (a zone, a canvas and a rule with a 57-character name without a space) and removes it,
 * even when it fails.
 */
const LONG = "x".repeat(53);
const ZONE = { id: "narrow-zone", name: `Zone${LONG}`, type: "stage", polygon: [[-2, 0], [2, 0], [2, 3], [-2, 3]], floorHeight: 0 };
const CANVAS = { id: "narrow-canvas", name: `Canevas${LONG}`, topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "narrow-spot", head: -1 }] }] };
const RULE = { id: "narrow-rule", name: `Regle${LONG}`, level: "venue", scope: {}, target: { attribute: "intensity" }, max: 200, locked: false };

async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}

/**
 * What passes the window's right edge and that no scrolling or clipping ancestor holds: the elements, and also the
 * text nodes (a text running out of its box leaves the box itself inside the window, so only its Range shows it).
 */
const overflowing = (page: Page) =>
  page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const clipped = (el: Element | null): boolean => {
      for (let p = el; p && p !== document.documentElement; p = p.parentElement) {
        const o = getComputedStyle(p).overflowX;
        if (o === "auto" || o === "scroll" || o === "hidden" || o === "clip") return true;
      }
      return false;
    };
    const chain = (el: Element): string => {
      const names: string[] = [];
      for (let p: Element | null = el; p && p !== document.body && names.length < 6; p = p.parentElement) names.push(`${p.tagName.toLowerCase()}${p.id ? `#${p.id}` : ""}.${String(p.className).slice(0, 30)}`);
      return names.join(" < ");
    };
    const found: string[] = [];
    const range = document.createRange();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node && found.length < 8; node = walker.nextNode()) {
      const isText = node.nodeType === Node.TEXT_NODE;
      if (isText && !node.textContent?.trim()) continue;
      if (isText) range.selectNodeContents(node);
      const rect = isText ? range.getBoundingClientRect() : (node as Element).getBoundingClientRect();
      const owner = isText ? node.parentElement : (node as Element);
      if (owner && rect.width > 0 && rect.right > width + 0.5 && !clipped(owner)) found.push(`${isText ? "text in " : ""}${chain(owner)} right=${Math.round(rect.right)}`);
    }
    return found;
  });

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const scroll = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
  const culprits = await overflowing(page);
  expect(scroll.scrollWidth, `past the window: ${culprits.join(" | ")}`).toBeLessThanOrEqual(scroll.clientWidth);
}

/** Opens the Lieu page once the rule form is there (it comes last, after the lists). */
async function openLieu(page: Page): Promise<void> {
  await page.setViewportSize({ width: 320, height: 640 });
  await login(page);
  await openPage(page, "Lieu", true);
  await expect(page.locator(".fields.rule-form select").first()).toBeVisible();
}

/**
 * Makes the data, runs the body, then removes the data. Each removal is a step of its own, so a failed one leaves the
 * others to run. The body's own failure comes first, with the removals that failed added to it; when the body passed, a
 * failed removal fails the test. Nothing is thrown from the `finally`. A deleted canvas stays in « Récemment supprimés »
 * (no command purges it): the server is disposable, so that entry goes with it.
 */
async function withData(page: Page, body: () => Promise<void>): Promise<void> {
  let bodyError: unknown;
  let cleanupFailures: string[] = [];
  try {
    await command(page.request, "stage.zone.put", { zone: ZONE });
    await command(page.request, "venue.canvas.put", { canvas: CANVAS });
    await command(page.request, "rule.put", { where: "venue", rule: RULE });
    await body();
  } catch (error) {
    bodyError = error;
  } finally {
    const steps: [string, () => Promise<unknown>][] = [
      ["remove the canvas", () => command(page.request, "venue.canvas.delete", { id: CANVAS.id, force: true })],
      ["remove the rule", () => command(page.request, "rule.delete", { where: "venue", id: RULE.id })],
      ["remove the zone", () => command(page.request, "stage.zone.delete", { id: ZONE.id, force: true })],
    ];
    const failed: string[] = [];
    for (const [name, step] of steps) await step().catch((error: unknown) => { failed.push(`${name}: ${String(error)}`); });
    cleanupFailures = failed;
  }
  const cleanupNote = cleanupFailures.length ? `cleanup steps that failed: ${cleanupFailures.join("; ")}` : "";
  if (bodyError) {
    const error = bodyError instanceof Error ? bodyError : new Error("the test failed", { cause: bodyError });
    if (cleanupNote) error.message += `\n${cleanupNote}`;
    throw error;
  }
  if (cleanupNote) throw new Error(cleanupNote);
}

test("à 320 px, la page Lieu ne défile pas horizontalement avec un nom de zone et de règle long", async ({ page }) => {
  await withData(page, async () => {
    await openLieu(page);
    await expect(page.locator("li", { hasText: ZONE.name })).toBeVisible();
    await expect(page.locator("li", { hasText: CANVAS.name })).toBeVisible();
    // the form shows before rule.list answers: wait for the long rule's row, or the page could be measured without it
    await expect(page.locator("table.rules tr", { hasText: RULE.name })).toBeVisible();
    await expectNoSidewaysScroll(page);
  });
});

test("à 320 px, la portée « zone » du formulaire de règle reste dans la fenêtre", async ({ page }) => {
  await withData(page, async () => {
    await openLieu(page);
    await page.locator('.fields.rule-form select:has(option[value="zone"])').selectOption("zone");
    const scope = page.locator(".fields.rule-form select").filter({ has: page.locator(`option[value="${ZONE.id}"]`) });
    await expect(scope).toBeVisible();
    await expectNoSidewaysScroll(page);
  });
});

test("sur un téléphone, un nom court du patch tient sur une ligne et la page ne défile pas de côté", async ({ browser }) => {
  for (const width of [402, 320]) {
    const page = await phone(browser, { viewport: { width, height: 874 } });
    try {
      await openPage(page, "Lieu", true);
      const cells = page.locator("table.listing td.patch-name");
      await expect(cells.first()).toBeVisible();
      // one line: the middles of the name's line boxes (and of its badges) stay within one line height
      const lines = await cells.evaluateAll((tds) =>
        tds.map((td) => {
          const range = document.createRange();
          range.selectNodeContents(td);
          const middles = [...range.getClientRects()].filter((r) => r.width > 0).map((r) => r.top + r.height / 2);
          return { text: (td.textContent ?? "").trim(), spread: Math.max(...middles) - Math.min(...middles), line: Number.parseFloat(getComputedStyle(td).lineHeight) || 20 };
        }),
      );
      expect(lines.length).toBeGreaterThan(0);
      for (const l of lines) expect(l.spread, `${width} px · ${l.text}`).toBeLessThan(l.line * 0.75);
      await expectNoSidewaysScroll(page); // the patch table scrolls inside the page
    } finally {
      await page.context().close();
    }
  }
});
