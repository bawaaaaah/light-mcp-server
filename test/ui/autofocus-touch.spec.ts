import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { TOUCH_PRIMARY_QUERY } from "../../web/src/touch.js";
import { command } from "./command.js";
import { loginWithPin, openPage } from "./nav.js";

/**
 * A text field that takes the focus as its panel opens (`autoFocus`) does so with a keyboard and a mouse only: with a
 * finger (the shared touch detection of web/src/touch.ts: no hover, or a coarse primary pointer) the on-screen keyboard
 * would open and cover the panel; the focus is then on the panel itself, or stays on the button that opened the field.
 * Every such field is opened twice, in the same window, once per pointer: only the pointer differs.
 */
const PORT = Number(process.env.UI_PORT ?? 8799);

const POINTERS = [
  { name: "finger", touch: true },
  { name: "mouse", touch: false },
] as const;

/** A desktop-sized window, a touch screen or not; signed in as the régisseur unless `signIn` is false. */
async function windowFor(browser: Browser, touch: boolean, signIn = true): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, hasTouch: touch, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
  const page = await context.newPage();
  if (signIn) await loginWithPin(page);
  else await page.goto("/");
  // the premise: the window answers the media query the app asks (no vacuous pass if the emulation changed)
  expect(await page.evaluate((query) => matchMedia(query).matches, TOUCH_PRIMARY_QUERY)).toBe(touch);
  return page;
}

/**
 * With a mouse, the field has the focus; with a finger, `holder` has it (the panel, or the button that opened the field),
 * never the body or a control left disabled, and no text field does. `"body"`: a page just loaded, nothing to hold it.
 */
async function expectFocus(page: Page, field: Locator, touch: boolean, holder: Locator | "body"): Promise<void> {
  await expect(field).toBeVisible();
  if (!touch) {
    await expect(field).toBeFocused();
    return;
  }
  await expect(field).not.toBeFocused();
  if (holder === "body") expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
  else await expect(holder).toBeFocused();
  const typing = await page.evaluate(() => document.activeElement?.matches("input:not([type=checkbox], [type=radio], [type=button], [type=color]), textarea, [contenteditable]") ?? false);
  expect(typing).toBe(false);
}

for (const { name, touch } of POINTERS) {
  test.describe(`autofocus with a ${name}`, () => {
    test("the sign-in token", async ({ browser }) => {
      const page = await windowFor(browser, touch, false);
      await expectFocus(page, page.getByPlaceholder(/Jeton/), touch, "body");
      await page.context().close();
    });

    test("the Show page's new folder bar", async ({ browser }) => {
      const page = await windowFor(browser, touch);
      await openPage(page, "Show", true);
      const open = page.getByRole("button", { name: "📁 Nouveau dossier…" });
      await open.click();
      await expectFocus(page, page.getByRole("combobox", { name: "Nouveau dossier…" }), touch, open);
      await page.context().close();
    });

    test("a folder's menu, renaming it", async ({ browser }) => {
      const page = await windowFor(browser, touch);
      const canvas = (await command<{ id: string }[]>(page.request, "venue.canvas.list"))[0]!.id;
      const id = `af-folder-${name}`;
      await command(page.request, "look.put", { look: { id, name: "Look AF", canvas, technique: { kind: "plat", color: "#ff0000" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 }, tags: ["dossier:Dossier AF"] } });
      try {
        await openPage(page, "Show", true);
        await page.locator("tr.group-row button", { hasText: "Dossier AF" }).click({ button: "right" });
        const menu = page.getByRole("dialog", { name: "Dossier", exact: true });
        await menu.getByRole("button", { name: "Renommer", exact: true }).click();
        await expectFocus(page, menu.getByRole("textbox", { name: "Renommer" }), touch, menu);
      } finally {
        await command(page.request, "look.delete", { id, force: true });
        await page.context().close();
      }
    });

    test("a named position's edit form", async ({ browser }) => {
      const page = await windowFor(browser, touch);
      const id = `af-position-${name}`;
      await command(page.request, "position.preset.put", { position: { id, name: "Position AF", values: { spot: { pan: 0.5, tilt: 0.5 } } } });
      try {
        await openPage(page, "Show", true);
        const row = page.locator(`.position-row[data-position="${id}"]`);
        const open = row.getByRole("button", { name: "Modifier la position Position AF" });
        await open.click();
        const form = row.getByRole("form", { name: "Modifier la position « Position AF »" });
        await expectFocus(page, form.getByRole("textbox", { name: "Nom" }), touch, open);
      } finally {
        await command(page.request, "position.preset.delete", { id, force: true });
        await page.context().close();
      }
    });

    test("a colour preset's edit form", async ({ browser }) => {
      const page = await windowFor(browser, touch);
      const { preset } = await command<{ preset: { id: string } }>(page.request, "colour.preset.put", { preset: { name: "Couleur AF", color: "#2050ff" } });
      try {
        await openPage(page, "Show", true);
        const section = page.locator("section.colours");
        const open = section.getByRole("button", { name: "Modifier la couleur Couleur AF" });
        await open.click();
        const form = section.getByRole("form", { name: "Modifier la couleur « Couleur AF »" });
        await expectFocus(page, form.getByRole("textbox", { name: "Nom" }), touch, open);
      } finally {
        await command(page.request, "colour.preset.delete", { id: preset.id, force: true });
        await page.context().close();
      }
    });

    test("a fixture's menu on the Lieu page", async ({ browser }) => {
      const page = await windowFor(browser, touch);
      await openPage(page, "Lieu");
      await page.locator("tr", { hasText: "Bar 1" }).first().click({ button: "right" });
      const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
      // with a finger the menu itself holds the focus: Tab and Escape stay with it
      await expectFocus(page, menu.getByLabel("Nom", { exact: true }), touch, menu);
      await page.context().close();
    });

    test("a new zone's form on the Lieu plan", async ({ browser }) => {
      const page = await windowFor(browser, touch);
      await openPage(page, "Lieu");
      await page.getByLabel("Dessiner une zone").check();
      const plan = page.locator(".stage-plan svg").first();
      await plan.evaluate((el) => el.scrollIntoView({ block: "center" }));
      const box = (await plan.boundingBox())!;
      await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5, { steps: 6 });
      await page.mouse.up();
      const form = page.getByRole("dialog", { name: "Nouvelle zone" });
      await expectFocus(page, form.getByLabel("Nom de la zone"), touch, form);
      // nothing is created: the window closes with the form open
      await page.context().close();
    });

    test("a new gamepad scene on the Live", async ({ browser }) => {
      const page = await windowFor(browser, touch);
      await openPage(page, "Live");
      await page.getByRole("button", { name: "Manette", exact: true }).click();
      await page.getByRole("button", { name: "Nouvelle scène" }).click();
      await expectFocus(page, page.getByLabel("Nom de la scène"), touch, page.getByRole("region", { name: "Manette" }));
      await page.context().close();
    });
  });
}
