import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { openPage } from "./nav.js";

/**
 * The footer of an editor window (EditorActions) below 1000 px: stuck to the bottom of the window so that « Enregistrer »
 * is in view without scrolling, never covering the last field, « Supprimer » kept away from the main actions; on a
 * computer nothing moves. SHOTS_DIR: also writes screenshots there (for a before/after comparison).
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
const toBottom = (page: Page) => page.locator(".modal-backdrop").evaluate((el) => void (el.scrollTop = el.scrollHeight));
const bar = (editor: Locator) => editor.locator(".editor-actions");
const box = async (l: Locator) => (await l.boundingBox())!;

for (const [width, height] of [[375, 812], [820, 1180]] as const) {
  test.describe(`${width} px`, () => {
    test.use({ viewport: { width, height }, hasTouch: true });

    test("Enregistrer is in view without scrolling, Supprimer apart from the main actions", async ({ page }) => {
      const editor = await openLook(page);
      await shot(page, `${width}-top`);
      const save = await box(editor.getByRole("button", { name: "Enregistrer", exact: true }));
      expect(save.y).toBeGreaterThanOrEqual(0);
      expect(save.y + save.height).toBeLessThanOrEqual(height);
      expect(await page.locator(".modal-backdrop").evaluate((el) => el.scrollTop)).toBe(0);
      expect(await page.locator(".modal-backdrop").evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(100); // the window is long: it is the bar that is stuck
      const close = await box(editor.getByRole("button", { name: "Fermer", exact: true }));
      const del = await box(editor.getByRole("button", { name: "Supprimer", exact: true }));
      const sameLine = Math.abs(del.y - close.y) < 4;
      expect(!sameLine || del.x - (close.x + close.width) >= 24, "Supprimer is on its own line or well away from Fermer").toBe(true);
    });

    test("scrolled to the end, and on a keyboard focus, the last field is not under the bar", async ({ page }) => {
      const editor = await openLook(page);
      const notes = editor.getByPlaceholder("Notes");
      await notes.focus(); // from the top: the browser scrolls it into view, keeping the bar's room (scroll-padding)
      await page.waitForTimeout(150);
      await shot(page, `${width}-focus-last`);
      expect((await box(notes)).y + (await box(notes)).height).toBeLessThanOrEqual((await box(bar(editor))).y + 0.5);
      await toBottom(page);
      await shot(page, `${width}-bottom`);
      expect((await box(notes)).y + (await box(notes)).height).toBeLessThanOrEqual((await box(bar(editor))).y + 0.5);
    });
  });
}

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
