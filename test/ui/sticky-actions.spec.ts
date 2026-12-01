import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { openPage } from "./nav.js";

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

for (const [width, height] of [[375, 812], [520, 700], [820, 760]] as const) {
  test.describe(`${width} px`, () => {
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

    test("a keyboard focus in the middle of the window stays above the bar", async ({ page }) => {
      const editor = await openLook(page);
      const field = editor.getByLabel(/Fondu de sortie/);
      await field.focus(); // from the top: the browser scrolls it into view, keeping the bar's room (scroll-padding)
      await expect.poll(async () => (await scrollState(page)).top).toBeGreaterThan(0);
      const state = await scrollState(page);
      expect(state.top, "in the middle, not at the end").toBeLessThan(state.max - 50);
      await shot(page, `${width}-focus-middle`);
      const b = await box(bar(editor));
      expect(Math.abs(bottomOf(b) - height), "the bar is stuck").toBeLessThan(1);
      expect(bottomOf(await box(field))).toBeLessThanOrEqual(b.y + 0.5);
    });
  });
}

test.describe("375 px: a long error", () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true });
  test("the bar keeps its reserve and the focused field stays visible", async ({ page }) => {
    const editor = await openLook(page);
    await page.route("**/commands/look.put", (route) => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "Refus du serveur : ".repeat(14) }) }));
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor.locator(".editor-actions .error")).toBeVisible();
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
