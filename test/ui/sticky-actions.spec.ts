import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
import { lookEditorLoaded } from "./look-editor.js";

/**
 * The footer of an editor window (EditorActions) below 1000 px: stuck to the bottom of the window so that « Enregistrer »
 * is in view without scrolling, never covering the field that has the focus, « Supprimer » kept away from the main
 * actions; on a computer nothing moves. SHOTS_DIR: also writes screenshots there (SHOTS_PREFIX names the run).
 */
const id = "sticky-actions-look";
const look = { id, name: "Look des actions collantes", canvas: "sticky-actions-canvas", technique: { kind: "aucune" }, move: { shape: "fixe" } };
const canvas = { id: look.canvas, name: "Un spot", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] };

async function desk(page: Page, name: string, data: unknown): Promise<void> {
  const response = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data });
  expect(response.ok(), `${name}: ${response.status()} ${await response.text()}`).toBe(true);
}

async function openLook(page: Page): Promise<Locator> {
  await desk(page, "venue.canvas.put", { canvas });
  await desk(page, "look.put", { look });
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await openPage(page, "Show");
  await page.getByRole("button", { name: `Modifier ${look.name}` }).click();
  const editor = page.getByRole("dialog", { name: look.name });
  await expect(editor.getByRole("button", { name: "Enregistrer", exact: true })).toBeAttached();
  await lookEditorLoaded(editor);
  return editor;
}

const shot = async (page: Page, name: string): Promise<void> => {
  if (process.env.SHOTS_DIR) {
    mkdirSync(process.env.SHOTS_DIR, { recursive: true });
    await page.screenshot({ path: join(process.env.SHOTS_DIR, `${process.env.SHOTS_PREFIX ?? "after"}-${name}.png`) });
  }
};
const bar = (editor: Locator) => editor.locator(".editor-actions");
async function box(l: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  const b = await l.boundingBox();
  expect(b).not.toBeNull();
  return b!;
}
const bottomOf = (b: { y: number; height: number }) => b.y + b.height;
const scrollState = (page: Page) => page.locator(".modal-backdrop").evaluate((el) => ({ top: el.scrollTop, max: el.scrollHeight - el.clientHeight }));

for (const [width, height] of [[375, 812], [520, 700], [820, 760], [812, 375]] as const) {
  test.describe(`${width}x${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: true });

    test("Enregistrer is in view without scrolling and the bar ends at the bottom of the screen", async ({ page }) => {
      const editor = await openLook(page);
      await shot(page, `${width}-top`);
      const save = await box(editor.getByRole("button", { name: "Enregistrer", exact: true }));
      expect(save.y).toBeGreaterThanOrEqual(0);
      expect(bottomOf(save)).toBeLessThanOrEqual(height);
      const state = await scrollState(page);
      expect(state.top).toBe(0);
      expect(state.max, "the window is long: it is the bar that is stuck").toBeGreaterThan(100);
      expect(Math.abs(bottomOf(await box(bar(editor))) - height), "to the pixel").toBeLessThan(1);
    });

    if (width <= 640) {
      test("the bar covers the whole width of the window", async ({ page }) => {
        const editor = await openLook(page);
        const card = await box(page.locator(".modal"));
        const b = await box(bar(editor));
        expect(Math.abs(b.x - card.x)).toBeLessThan(1);
        expect(Math.abs(b.width - card.width)).toBeLessThan(1);
      });
    }

    if (width === 820) {
      test("the card keeps its rounded bottom corners", async ({ page }) => {
        await openLook(page);
        await expect(page.locator(".modal")).toHaveCSS("border-bottom-left-radius", "12px");
      });
    }

    if (width === 375) {
      test("the editor panel gives up its background on a phone (no strip down the sides)", async ({ page }) => {
        await openLook(page);
        await expect(page.locator(".modal > .look-editor")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      });
    }

    if (height === 375) {
      test("held sideways, the reserve stays under half of the screen", async ({ page }) => {
        const editor = await openLook(page);
        const reserve = await page.locator(".modal-backdrop").evaluate((el) => parseFloat(getComputedStyle(el).scrollPaddingBottom));
        expect(reserve).toBeLessThanOrEqual(0.45 * height + 0.5);
        expect(await box(bar(editor))).toBeTruthy();
      });
    }

    test("Tab from the last field to Enregistrer does not move the window", async ({ page, browserName }) => {
      test.skip(browserName === "webkit", "WebKit on a Mac does not Tab onto buttons");
      const editor = await openLook(page);
      await editor.getByPlaceholder("Notes").focus();
      await expect.poll(async () => (await scrollState(page)).top).toBeGreaterThan(0);
      const before = (await scrollState(page)).top;
      const save = editor.getByRole("button", { name: "Enregistrer", exact: true });
      for (let i = 0; i < 4 && !(await save.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
      await expect(save).toBeFocused();
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
      expect(Math.abs((await scrollState(page)).top - before)).toBeLessThanOrEqual(2);
    });

    test("Supprimer is on the line of Fermer, well apart, and does not run to the edge", async ({ page }) => {
      const editor = await openLook(page);
      const b = await box(bar(editor));
      const close = await box(editor.getByRole("button", { name: "Fermer", exact: true }));
      const del = await box(editor.getByRole("button", { name: "Supprimer", exact: true }));
      expect(Math.abs(del.y - close.y), "same line").toBeLessThan(4);
      expect(del.x - (close.x + close.width), "apart").toBeGreaterThanOrEqual(24);
      expect(del.width).toBeLessThan(b.width / 2);
      expect(b.x + b.width - (del.x + del.width), "off the edge").toBeGreaterThanOrEqual(8);
    });

    test("the first field the bar covers is brought above it by a keyboard focus", async ({ page }) => {
      const editor = await openLook(page);
      expect((await scrollState(page)).top).toBe(0);
      // by geometry, at rest: the first field (in the page order) whose box reaches the top of the bar
      const probed = await page.evaluate(() => {
        const barTop = document.querySelector(".modal .editor-actions")!.getBoundingClientRect().top;
        const fields = [...document.querySelectorAll<HTMLInputElement>(".modal input, .modal select, .modal textarea")].filter((el) => !el.closest(".editor-actions") && !el.hasAttribute("disabled"));
        const hit = fields.find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.bottom > barTop && el.type !== "hidden";
        });
        hit?.setAttribute("data-probe", "1");
        return Boolean(hit);
      });
      expect(probed, "a field reaches the bar at rest").toBe(true);
      const field = editor.locator("[data-probe]");
      await field.focus(); // the browser scrolls it into view, keeping the bar's room (scroll-padding)
      await expect.poll(async () => (await scrollState(page)).top).toBeGreaterThan(0);
      await shot(page, `${width}-focus-covered`);
      const b = await box(bar(editor));
      expect(Math.abs(bottomOf(b) - height), "the bar is stuck").toBeLessThan(1);
      expect(bottomOf(await box(field))).toBeLessThanOrEqual(b.y + 0.5);
    });
  });
}

test.describe("375 px: a long error", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true });
  async function refused(page: Page): Promise<Locator> {
    const editor = await openLook(page);
    await page.route("**/commands/look.put", (route) => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "Refus du serveur : ".repeat(14) }) }));
    // a tap at the button, as a thumb does: Playwright's own click would first scroll the button out of the bar's scroll-padding
    const save = await box(editor.getByRole("button", { name: "Enregistrer", exact: true }));
    await page.touchscreen.tap(save.x + save.width / 2, save.y + save.height / 2);
    await expect(editor.locator(".editor-actions .error")).toBeVisible();
    return editor;
  }

  test("the window does not jump when the error appears", async ({ page }) => {
    await refused(page);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    expect((await scrollState(page)).top).toBe(0);
  });

  test("Tab reaches the message, the arrow keys scroll it, and focusing it does not dismiss it", async ({ page, browserName }) => {
    test.skip(browserName === "webkit", "WebKit on a Mac does not Tab onto buttons, nor scroll a focused box with the arrows");
    const editor = await refused(page);
    const error = editor.locator(".editor-actions .error");
    // explicit, not left to the browser: Chromium and Firefox make a scroller focusable by themselves, Safari does not
    await expect(error).toHaveAttribute("tabindex", "0");
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).focus();
    for (let i = 0; i < 8 && !(await error.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
    await expect(error).toBeFocused();
    expect(await error.evaluate((el) => el.scrollTop)).toBe(0);
    await page.keyboard.press("ArrowDown");
    await expect.poll(() => error.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await expect(error).toBeVisible();
  });

  test("the whole message stays reachable: it scrolls in place", async ({ page }) => {
    const editor = await refused(page);
    const error = editor.locator(".editor-actions .error");
    const m = await error.evaluate((el) => ({ scroll: el.scrollHeight, client: el.clientHeight, overflow: getComputedStyle(el).overflowY }));
    expect(m.scroll).toBeGreaterThan(m.client);
    expect(m.overflow).toBe("auto");
    expect(await error.textContent()).toContain("Refus du serveur : ".repeat(14).trim());
  });

  test("the bar keeps its reserve and the focused field stays visible", async ({ page }) => {
    const editor = await refused(page);
    await shot(page, "375-error");
    const b = await box(bar(editor));
    expect(b.height, "within the reserve of the window").toBeLessThanOrEqual(176); // 11rem: the window's scroll-padding-bottom
    expect(Math.abs(bottomOf(b) - 812)).toBeLessThan(1);
    const field = editor.getByLabel(/Fondu de sortie/);
    await field.focus();
    await expect.poll(async () => bottomOf(await box(field))).toBeLessThanOrEqual(b.y + 0.5);
    expect((await box(field)).y).toBeGreaterThanOrEqual(0);
  });
});

test.describe("1280 px: nothing changes", () => {
  test.use({ viewport: { width: 1280, height: 500 } });
  test("the bar keeps its place in the flow", async ({ page }) => {
    const editor = await openLook(page);
    await shot(page, "1280-top");
    await expect(bar(editor)).toHaveCSS("position", "static");
    const save = await box(editor.getByRole("button", { name: "Enregistrer", exact: true }));
    expect(save.y, "below the fold, as before").toBeGreaterThan(500);
    await expect(editor.getByRole("button", { name: "Supprimer", exact: true })).toHaveCSS("margin-left", "0px");
  });
});
