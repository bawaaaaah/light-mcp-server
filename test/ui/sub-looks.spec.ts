import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
import { lookEditorLoaded } from "./look-editor.js";
import type { SubLook } from "../../src/plugins/light/show/model.js";

const captureDir = process.env.UI_T29_CAPTURE_DIR;
const parent = { id: "t29-ambiance", name: "Ambiance bleu nuit", canvas: "qlc", technique: { kind: "plat", color: "#739cf7" } };
const alternate = { ...parent, id: "t29-scene", name: "Scène principale" };
const child = { ...parent, id: "t29-cercle", name: "Balayage circulaire", technique: { kind: "aucune" }, move: { shape: "cercle" } };

async function desk<T>(page: Page, name: string, data: unknown = {}): Promise<T> {
  const response = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data });
  expect(response.ok(), `${name}: ${response.status()} ${await response.text()}`).toBe(true);
  return ((await response.json()) as { result: T }).result;
}

async function capture(page: Page, name: string): Promise<void> {
  if (!captureDir) return;
  mkdirSync(captureDir, { recursive: true });
  await page.screenshot({ path: join(captureDir, `${name}.png`), animations: "disabled" });
}

async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}

async function clean(page: Page): Promise<void> {
  for (const look of [parent, alternate, child]) await desk(page, "look.delete", { id: look.id, force: true });
}

for (const [device, viewport] of [["desktop", { width: 1400, height: 960 }], ["phone", { width: 375, height: 812 }], ["tablet", { width: 820, height: 1180 }]] as const) {
  test.describe(device, () => {
    test.use({ viewport, hasTouch: device !== "desktop" });
    test("T29: choose a sub-look, edit links, and see its live conflict", async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await login(page);
      await desk(page, "look.put", { look: child });
      await desk(page, "look.put", { look: parent });
      // Also a valid button for Live. Different tempo settings will collide once both are active.
      await desk(page, "look.put", { look: { ...alternate, subLooks: [{ look: child.id, tempo: { mode: "fixed", bpm: 96 } }] } });
      const dashboard = { id: "t29-preview", name: "Sous-looks test", widgets: [parent, alternate, child].map((look, x) => ({ id: `t29-widget-${x}`, kind: "look", x, y: 0, w: 1, h: 1, target: look.id })) };
      await desk(page, "dashboard.put", { dashboard });
      try {
        await openPage(page, "Show");
        await page.getByRole("button", { name: `Modifier ${parent.name}` }).click();
        const section = page.locator(".sub-look-editor");
        await expect(section.locator("summary")).toBeVisible();
        await expect(section.getByRole("button", { name: /Ajouter un sous-look/ })).toBeVisible();
        const add = section.getByRole("button", { name: /Ajouter un sous-look/ });
        await add.click();
        const search = section.getByRole("searchbox", { name: "Rechercher un sous-look" });
        await expect(search).toBeFocused();
        await search.fill("balayage");
        await capture(page, `${device}-recherche`);
        await search.press("Enter");
        await expect(add).toBeFocused();
        await section.getByRole("combobox", { name: "Relance", exact: true }).selectOption("restart");
        await section.getByRole("combobox", { name: "Fondu d'entrée", exact: true }).selectOption("fixed");
        await section.getByRole("spinbutton", { name: "Fondu d'entrée (s)", exact: true }).fill("1.5");
        await section.getByRole("combobox", { name: "Fondu de sortie", exact: true }).selectOption("parent");
        await section.getByRole("combobox", { name: "Tempo", exact: true }).selectOption("relative");
        await section.getByRole("spinbutton", { name: "Multiplicateur (×)", exact: true }).fill("0.5");
        const modal = page.getByRole("dialog", { name: parent.name });
        const scroll = await modal.evaluate((element) => ({ scroll: element.scrollWidth, width: element.clientWidth }));
        expect(scroll.scroll).toBeLessThanOrEqual(scroll.width + 1);
        await section.locator("summary").evaluate((element) => element.scrollIntoView({ block: "start" }));
        await capture(page, `${device}-reglages`);
        await modal.getByRole("button", { name: "Enregistrer", exact: true }).click();
        await expect(modal).toHaveCount(0);
        const saved = await desk<{ subLooks: SubLook[] }>(page, "look.get", { id: parent.id });
        expect(saved.subLooks).toEqual([{ look: child.id, restart: "restart", entryFade: { mode: "fixed", seconds: 1.5 }, exitFade: { mode: "parent" }, tempo: { mode: "relative", multiplier: 0.5 } }]);

        await desk(page, "look.go", { id: parent.id });
        await desk(page, "look.go", { id: alternate.id });
        const warning = page.getByRole("status", { name: "Conflits de sous-looks" });
        await expect(warning).toContainText(/Scène principale.*pilote.*Ambiance bleu nuit/);
        await warning.scrollIntoViewIfNeeded();
        await capture(page, `${device}-conflit-show`);
        const childRow = page.locator(`[data-look="${child.id}"]`);
        await expect(childRow.locator(".sub-look-conflict")).toBeVisible();
        await childRow.locator("button.look").scrollIntoViewIfNeeded();
        await capture(page, `${device}-reperes-show`);
        await openPage(page, "Live");
        await page.getByRole("button", { name: /Sous-looks test/ }).click();
        const childButton = page.locator(".dgrid button.look", { hasText: child.name });
        await expect(childButton).toContainText("Réglages en conflit");
        await expect(childButton).toContainText(alternate.name);
        expect(await childButton.evaluate((button) => {
          const badge = button.querySelector(".sub-look-conflict")?.getBoundingClientRect();
          const tile = button.getBoundingClientRect();
          return Boolean(badge && badge.bottom <= tile.bottom && badge.top >= tile.top && badge.right <= tile.right && badge.left >= tile.left);
        })).toBe(true);
        await expect(warning).toBeVisible();
        await capture(page, `${device}-conflit-live`);
        await desk(page, "look.stop", { id: alternate.id });
        await expect(warning).toHaveCount(0);
        await expect(childButton).toContainText(parent.name);
        expect(errors).toEqual([]);
      } finally {
        await desk(page, "dashboard.delete", { id: dashboard.id });
        await clean(page);
      }
    });
  });
}

test("T29: in the movement look opened over a look's editor, Tab and Shift+Tab move through the movement editor's own controls", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 960 });
  await login(page);
  await desk(page, "look.put", { look: parent });
  try {
    await openPage(page, "Show");
    await page.getByRole("button", { name: `Modifier ${parent.name}` }).click();
    await page.getByRole("button", { name: "Nouveau look de mouvement" }).click(); // the sub-looks section is open by default
    await expect(page.getByRole("dialog", { name: "Nouveau look de mouvement" })).toBeVisible();
    // a « mouvement » template takes the focus to its section a frame after it opens: a Tab pressed before would be undone
    await expect(page.getByRole("dialog", { name: "Nouveau look de mouvement" }).locator("h3:focus")).toContainText("Mouvement (lyres)");
    await lookEditorLoaded(page.getByRole("dialog", { name: "Nouveau look de mouvement" }));
    const stops = (action: "index" | "first" | "last") =>
      page.evaluate((what) => {
        const box = document.querySelector('[role=dialog][aria-label="Nouveau look de mouvement"]')!;
        const items = [...box.querySelectorAll<HTMLElement>("input, select, textarea, button, summary, [href], [tabindex]")].filter((el) => el.tabIndex >= 0 && !(el as HTMLButtonElement).disabled && el.getClientRects().length > 0);
        if (what === "first") items[0]!.focus();
        if (what === "last") items[items.length - 1]!.focus();
        return { at: items.indexOf(document.activeElement as HTMLElement), count: items.length };
      }, action);
    const start = await stops("first");
    expect(start.count).toBeGreaterThan(3);
    await page.keyboard.press("Tab");
    const one = await stops("index");
    await page.keyboard.press("Tab");
    const two = await stops("index");
    // two distinct controls of the child, in order (the browser goes from a radio group to the next control, not to its other radio)
    expect(start.at).toBe(0);
    expect(one.at).toBeGreaterThan(start.at);
    expect(two.at).toBeGreaterThan(one.at);
    await stops("last");
    await page.keyboard.press("Tab");
    expect((await stops("index")).at).toBe(0); // the last to the first of the child, not to the parent's
    await page.keyboard.press("Shift+Tab");
    expect((await stops("index")).at).toBe(start.count - 1);
  } finally {
    await page.keyboard.press("Escape").catch(() => undefined);
    await clean(page);
  }
});
