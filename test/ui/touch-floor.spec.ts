import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
import { phone } from "./phone.js";

/**
 * The touch floor: under a coarse pointer no visible button, field, select or summary is shorter than 44 px, and a
 * checkbox or radio counts through its label (the whole label is the target). 43.5 absorbs sub-pixel layout.
 * EXCEPTIONS lists what is short on purpose, by selector, with the reason.
 */
const FLOOR = 43.5;
const EXCEPTIONS: { selector: string; why: string }[] = [];

const look = { id: "touch-floor-look", name: "Look du plancher tactile", canvas: "touch-floor-canvas", technique: { kind: "aucune" }, move: { shape: "fixe" } };
const canvas = { id: look.canvas, name: "Plancher tactile", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] };

async function desk(page: Page, name: string, data: unknown): Promise<void> {
  const response = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data });
  expect(response.ok(), `${name}: ${response.status()} ${await response.text()}`).toBe(true);
}

/** The visible controls of `root` shorter than the floor, each described by its tag, name and size. */
async function tooShort(root: Locator): Promise<string[]> {
  return root.evaluate((scope, { floor, exceptions }) => {
    const sel = "button, select, textarea, summary, input:not([type=hidden]):not([type=range]):not([type=color]):not([type=file])";
    const out: string[] = [];
    const seen = new Set<string>();
    for (const el of scope.querySelectorAll<HTMLElement>(sel)) {
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none" || Number(style.opacity) < 0.05) continue;
      if (el.closest("[hidden], [inert], [aria-hidden=true]") || exceptions.some((s) => el.matches(s))) continue;
      const own = el.getBoundingClientRect();
      if (own.width === 0 || own.height === 0) continue;
      const box = el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio") ? (el.closest("label") ?? el).getBoundingClientRect() : own;
      if (box.height >= floor && (box === own || box.width >= floor - 1)) continue; // a box counts through its label: the label is about 44 px wide too (a grid column may be 43.5), not only high
      const text = (el.getAttribute("aria-label") || el.innerText || (el as HTMLInputElement).value || (el as HTMLInputElement).placeholder || "").trim().replace(/\s+/g, " ").slice(0, 36);
      const via = box === own ? "" : ` (label.${(el.closest("label")?.className ?? "").split(" ").join(".")} in ${el.closest("label")?.parentElement?.className ?? ""})`;
      const line = `${el.tagName.toLowerCase()}${el.className && typeof el.className === "string" ? "." + el.className.split(" ")[0] : ""} «${text}» ${box.width.toFixed(1)}x${box.height.toFixed(1)}${via}`;
      if (!seen.has(line)) { seen.add(line); out.push(line); }
    }
    return out;
  }, { floor: FLOOR, exceptions: EXCEPTIONS.map((e) => e.selector) });
}

/** The height of the target of every visible box of `root` (its label when it has one), smallest first. */
const hitHeights = (root: Locator) => root.locator("input[type=checkbox]:visible").evaluateAll((boxes) => boxes.map((el) => (el.closest("label") ?? el).getBoundingClientRect().height).sort((a, b) => a - b));

test.describe("touch floor", () => {
  test("no control of Show, Chants, Réglages and MIDI is shorter than 44 px under a finger", async ({ browser }) => {
    const page = await phone(browser);
    try {
      for (const name of ["Show", "Chants", "Réglages", "MIDI"]) {
        await openPage(page, name, true);
        await page.waitForTimeout(500);
        if (process.env.UI_SHOTS_DIR) await page.screenshot({ path: `${process.env.UI_SHOTS_DIR}/${process.env.UI_SHOTS_PREFIX ?? "touch"}-${name}.png` }); // UI_SHOTS_DIR: also writes screenshots there
        expect(await tooShort(page.locator("main")), name).toEqual([]);
      }
    } finally { await page.context().close(); }
  });

  test("no control of Lieu, Bibliothèque, Import, Notes and Live is shorter than 44 px under a finger", async ({ browser }) => {
    const page = await phone(browser);
    try {
      for (const name of ["Lieu", "Bibliothèque", "Import", "Notes", "Live"]) {
        await openPage(page, name, true);
        await page.waitForTimeout(700);
        expect(await tooShort(page.locator("main")), name).toEqual([]);
      }
    } finally { await page.context().close(); }
  });

  test("the canvas editor of Lieu has no control under 44 px", async ({ browser }) => {
    const page = await phone(browser);
    try {
      await desk(page, "venue.canvas.put", { canvas });
      await openPage(page, "Lieu", true);
      await page.getByRole("button", { name: `Éditer ${canvas.name}` }).click();
      const editor = page.locator(".canvas-editor").first();
      await expect(editor).toBeVisible();
      expect(await tooShort(editor)).toEqual([]);
    } finally { await page.context().close(); }
  });

  test("the close box of a page message is a 44 px target", async ({ browser }) => {
    const page = await phone(browser);
    try {
      await openPage(page, "Lieu", true);
      // the toast appears after an action: the same markup is put in place (PageMessage.tsx), the rule is what is measured
      const size = await page.evaluate(() => {
        const toast = document.createElement("div");
        toast.className = "page-message info";
        toast.innerHTML = '<span>Fait</span><button type="button" class="ghost" aria-label="Fermer">✕</button>';
        document.body.append(toast);
        const box = toast.querySelector("button")!.getBoundingClientRect();
        toast.remove();
        return { w: box.width, h: box.height };
      });
      expect(size.h).toBeGreaterThanOrEqual(FLOOR);
      expect(size.w).toBeGreaterThanOrEqual(FLOOR);
    } finally { await page.context().close(); }
  });

  test("a label mixing text and inline elements keeps flowing as text, and is 44 px high", async ({ browser }) => {
    const page = await phone(browser);
    try {
      await openPage(page, "Show", true);
      const measured = await page.evaluate(() => {
        const host = document.createElement("div");
        host.style.cssText = "position:fixed;top:0;left:0;width:200px;background:#fff;z-index:99999";
        host.innerHTML =
          '<label id="aij-plain"><input type="checkbox"> texte simple</label><br>' +
          '<label id="aij-mixed"><input type="checkbox"> début <strong>au milieu</strong> et la fin du texte qui revient à la ligne</label>';
        document.body.append(host);
        const read = (id: string) => {
          const el = document.getElementById(id)!;
          return { display: getComputedStyle(el).display, height: el.getBoundingClientRect().height };
        };
        const out = { plain: read("aij-plain"), mixed: read("aij-mixed") };
        host.remove();
        return out;
      });
      expect(measured.plain.display).toBe("inline-flex");
      expect(measured.mixed.display, "not cut into flex items").toBe("inline-block");
      expect(measured.plain.height).toBeGreaterThanOrEqual(FLOOR);
      expect(measured.mixed.height).toBeGreaterThanOrEqual(FLOOR);
    } finally { await page.context().close(); }
  });

  test("the look editor has no control under 44 px, the Attaque slider included", async ({ browser }) => {
    const page = await phone(browser);
    try {
      await desk(page, "venue.canvas.put", { canvas });
      await desk(page, "look.put", { look });
      await openPage(page, "Show", true);
      await page.getByRole("button", { name: `Modifier ${look.name}` }).click();
      const editor = page.getByRole("dialog", { name: look.name });
      await expect(editor).toBeVisible();
      expect(await tooShort(editor)).toEqual([]);
      // the sections that open on a tick: the movement, and the raw channels grid with its fixture choice
      await editor.getByRole("checkbox", { name: /^Mouvement/ }).check();
      await editor.getByRole("checkbox", { name: /^Canaux bruts/ }).check();
      await expect(editor.locator(".raw-channels").first()).toBeVisible();
      expect(await tooShort(editor), "movement and raw channels open").toEqual([]);
      for (const name of [/^Mouvement/, /^Canaux bruts/, /^Une valeur par projecteur/]) {
        const box = editor.getByRole("checkbox", { name });
        if (await box.count()) expect(await box.first().evaluate((el) => (el.closest("label") ?? el).getBoundingClientRect().height), String(name)).toBeGreaterThanOrEqual(FLOOR);
      }
      // « Tous » / « Aucun » look like buttons: a border and a size, not bare text
      for (const name of ["Tous", "Aucun"]) {
        const shown = await editor.locator(".raw-fixtures").getByRole("button", { name, exact: true }).evaluate((el) => {
          const style = getComputedStyle(el);
          return { border: parseFloat(style.borderTopWidth), bg: style.backgroundColor, h: el.getBoundingClientRect().height };
        });
        expect(shown.border, `${name} border`).toBeGreaterThanOrEqual(1);
        expect(shown.h, `${name} height`).toBeGreaterThanOrEqual(FLOOR);
      }
      const attack = editor.locator('label:has(> input[type="range"]):has-text("Attaque")');
      expect((await attack.locator("input").boundingBox())!.height).toBeGreaterThanOrEqual(FLOOR);
    } finally { await page.context().close(); }
  });

  test("the fixture checkboxes of the fader and group editors are 44 px targets", async ({ browser }) => {
    const page = await phone(browser);
    try {
      await openPage(page, "Show", true);
      await page.getByRole("button", { name: "+ Nouveau fader de canaux" }).click();
      const faderEditor = page.getByRole("dialog").last();
      await expect(faderEditor.locator('input[type="checkbox"]').first()).toBeVisible();
      expect((await hitHeights(faderEditor))[0]).toBeGreaterThanOrEqual(FLOOR);
      await faderEditor.getByRole("button", { name: "Fermer", exact: true }).click();
      await page.getByRole("button", { name: /Modifier Master/ }).first().click();
      const groupEditor = page.getByRole("dialog").last();
      await expect(groupEditor.locator('input[type="checkbox"]').first()).toBeVisible();
      expect((await hitHeights(groupEditor))[0]).toBeGreaterThanOrEqual(FLOOR);
    } finally { await page.context().close(); }
  });

  test("a cell of the rights matrix is one 44 px target, its label included", async ({ browser }) => {
    const page = await phone(browser);
    try {
      await openPage(page, "Réglages", true);
      const box = page.locator(".roles-table td.check input[type=checkbox]:not(:disabled)").first();
      await box.scrollIntoViewIfNeeded();
      const geometry = await box.evaluate((el) => {
        const tdRect = el.closest("td")!.getBoundingClientRect();
        const label = el.closest("label")?.getBoundingClientRect();
        return { cellW: tdRect.width, labelW: label?.width ?? 0, labelH: label?.height ?? 0 };
      });
      expect(geometry.labelH).toBeGreaterThanOrEqual(FLOOR);
      expect(geometry.labelW).toBeGreaterThanOrEqual(Math.min(geometry.cellW, 44) - 0.5);
      // the label covers the whole cell: a tap near its edge toggles the right, and the cell is 44 px each way
      const cell = (await box.locator("xpath=ancestor::td").boundingBox())!;
      expect(cell.height).toBeGreaterThanOrEqual(FLOOR);
      expect(cell.width).toBeGreaterThanOrEqual(FLOOR);
      const before = await box.isChecked();
      await page.touchscreen.tap(cell.x + 2, cell.y + 2);
      await expect.poll(() => box.isChecked()).toBe(!before);
      await page.touchscreen.tap(cell.x + cell.width - 2, cell.y + cell.height - 2); // and the opposite corner puts it back
      await expect.poll(() => box.isChecked()).toBe(before);
    } finally { await page.context().close(); }
  });

  test("the dashboard edit bar's sign buttons (↶ ↷ 📌 ✔ ✕) and « Outils » are 44 × 44 on a tablet", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
    try {
      await page.getByRole("button", { name: "Modifier la disposition" }).click();
      const bar = page.locator(".dashboards .bar");
      const sizes: Record<string, { w: number; h: number }> = {};
      for (const name of ["Outils", "Défaire", "Rétablir", "Épingler les outils", "Enregistrer", "Quitter sans enregistrer"]) {
        const box = (await bar.getByRole("button", { name, exact: true }).boundingBox())!;
        sizes[name] = { w: Math.round(box.width * 10) / 10, h: Math.round(box.height * 10) / 10 };
      }
      for (const [name, { w, h }] of Object.entries(sizes)) {
        expect(w, `${name} ${w}x${h}`).toBeGreaterThanOrEqual(FLOOR);
        expect(h, `${name} ${w}x${h}`).toBeGreaterThanOrEqual(FLOOR);
      }
    } finally { await page.context().close(); }
  });
});
