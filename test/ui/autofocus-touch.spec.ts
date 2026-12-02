import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { UI_TOKEN } from "./command.js";
import { loginWithPin, openPage } from "./nav.js";

/**
 * A text field that takes the focus as its panel opens (`autoFocus`) does so with a keyboard and a mouse only: with a
 * finger (a coarse primary pointer, web/src/touch.ts) the on-screen keyboard would open and cover the panel. Every such
 * field is opened twice, in the same window, once per pointer: only the pointer differs.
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
  expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(touch);
  return page;
}

/** With a mouse, the field has the focus; with a finger, neither it nor any other text field has it. */
async function expectFocus(page: Page, field: Locator, touch: boolean): Promise<void> {
  await expect(field).toBeVisible();
  if (!touch) {
    await expect(field).toBeFocused();
    return;
  }
  await expect(field).not.toBeFocused();
  const typing = await page.evaluate(() => document.activeElement?.matches("input:not([type=checkbox], [type=radio], [type=button], [type=color]), textarea, [contenteditable]") ?? false);
  expect(typing).toBe(false);
}

/** A command with the master token (the desk). */
async function asDesk(page: Page, name: string, args: unknown = {}): Promise<unknown> {
  const res = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: `Bearer ${UI_TOKEN}` }, data: args });
  expect(res.ok(), `${name}: ${await res.text()}`).toBe(true);
  return ((await res.json()) as { result: unknown }).result;
}

for (const { name, touch } of POINTERS) {
  test.describe(`autofocus with a ${name}`, () => {
    test("the sign-in token", async ({ browser }) => {
      const page = await windowFor(browser, touch, false);
      await expectFocus(page, page.getByPlaceholder(/Jeton/), touch);
      await page.context().close();
    });

    test("the Show page's new folder bar", async ({ browser }) => {
      const page = await windowFor(browser, touch);
      await openPage(page, "Show", true);
      await page.getByRole("button", { name: "📁 Nouveau dossier…" }).click();
      await expectFocus(page, page.getByRole("combobox", { name: "Nouveau dossier…" }), touch);
      await page.context().close();
    });

    test("a folder's menu, renaming it", async ({ browser }) => {
      const page = await windowFor(browser, touch);
      const canvas = ((await asDesk(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
      const id = `af-folder-${name}`;
      await asDesk(page, "look.put", { look: { id, name: "Look AF", canvas, technique: { kind: "plat", color: "#ff0000" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 }, tags: ["dossier:Dossier AF"] } });
      try {
        await openPage(page, "Show", true);
        await page.locator("tr.group-row button", { hasText: "Dossier AF" }).click({ button: "right" });
        const menu = page.getByRole("dialog", { name: "Dossier", exact: true });
        await menu.getByRole("button", { name: "Renommer", exact: true }).click();
        await expectFocus(page, menu.getByRole("textbox", { name: "Renommer" }), touch);
      } finally {
        await asDesk(page, "look.delete", { id, force: true });
        await page.context().close();
      }
    });

    test("a named position's edit form", async ({ browser }) => {
      const page = await windowFor(browser, touch);
      const id = `af-position-${name}`;
      await asDesk(page, "position.preset.put", { position: { id, name: "Position AF", values: { spot: { pan: 0.5, tilt: 0.5 } } } });
      try {
        await openPage(page, "Show", true);
        const row = page.locator(`.position-row[data-position="${id}"]`);
        await row.getByRole("button", { name: "Modifier la position Position AF" }).click();
        const form = row.getByRole("form", { name: "Modifier la position « Position AF »" });
        await expectFocus(page, form.getByRole("textbox", { name: "Nom" }), touch);
      } finally {
        await asDesk(page, "position.preset.delete", { id, force: true });
        await page.context().close();
      }
    });

    test("a colour preset's edit form", async ({ browser }) => {
      const page = await windowFor(browser, touch);
      const { preset } = (await asDesk(page, "colour.preset.put", { preset: { name: "Couleur AF", color: "#2050ff" } })) as { preset: { id: string } };
      try {
        await openPage(page, "Show", true);
        const section = page.locator("section.colours");
        await section.getByRole("button", { name: "Modifier la couleur Couleur AF" }).click();
        const form = section.getByRole("form", { name: "Modifier la couleur « Couleur AF »" });
        await expectFocus(page, form.getByRole("textbox", { name: "Nom" }), touch);
      } finally {
        await asDesk(page, "colour.preset.delete", { id: preset.id, force: true });
        await page.context().close();
      }
    });

    test("a fixture's menu on the Lieu page", async ({ browser }) => {
      const page = await windowFor(browser, touch);
      await openPage(page, "Lieu");
      await page.locator("tr", { hasText: "Bar 1" }).first().click({ button: "right" });
      const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
      await expectFocus(page, menu.getByLabel("Nom", { exact: true }), touch);
      // with a finger the menu itself holds the focus: Tab and Escape stay with it
      if (touch) await expect(menu).toBeFocused();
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
      await expectFocus(page, form.getByLabel("Nom de la zone"), touch);
      if (touch) await expect(form).toBeFocused();
      // nothing is created: the window closes with the form open
      await page.context().close();
    });

    test("a new gamepad scene on the Live", async ({ browser }) => {
      const page = await windowFor(browser, touch);
      await openPage(page, "Live");
      await page.getByRole("button", { name: "Manette", exact: true }).click();
      await page.getByRole("button", { name: "Nouvelle scène" }).click();
      await expectFocus(page, page.getByLabel("Nom de la scène"), touch);
      await page.context().close();
    });
  });
}
