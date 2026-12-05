import type { Browser, Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { TOUCH_PRIMARY_QUERY } from "../../web/src/touch.js";
import { command } from "./command.js";
import { loginWithPin, openPage } from "./nav.js";

/**
 * A text field that takes the focus as its panel opens (`autoFocus`) does so with a keyboard and a mouse only: with a
 * finger (the shared touch detection of web/src/touch.ts: a coarse primary pointer, or one that cannot hover) the
 * on-screen keyboard would open and cover the panel; the focus is then on the panel itself, or stays on the button that
 * opened the field. Every such field is opened twice, in the same window, once per pointer: only the pointer differs.
 * The finger taps, holds and drags (Chromium sends real touch events; WebKit taps for real, and its long press is made
 * of touch pointer events: Playwright has no held touch there). Runs in Chromium and WebKit (Safari's engine, which does
 * not always focus a tapped button).
 */
const PORT = Number(process.env.UI_PORT ?? 8799);

const POINTERS = [
  { name: "finger", touch: true },
  { name: "mouse", touch: false },
] as const;

/** What a text field is: the keyboard opens on its focus. */
const TEXT_FIELD = "input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=color], [type=range]), textarea, [contenteditable]";

/** A desktop-sized window, a touch screen or not; signed in as the régisseur unless `signIn` is false. */
async function windowFor(browser: Browser, touch: boolean, signIn = true): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, hasTouch: touch, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
  // every focus a text field ever gets, from the first script on: a field focused for an instant (then the panel) has
  // already opened the keyboard, and the focus at the end would not tell
  await context.addInitScript((selector) => {
    const seen: string[] = [];
    (globalThis as { textFocus?: string[] }).textFocus = seen;
    window.addEventListener("focusin", (e) => {
      if (e.target instanceof Element && e.target.matches(selector)) seen.push(e.target.outerHTML.slice(0, 120));
    }, true);
  }, TEXT_FIELD);
  const page = await context.newPage();
  if (signIn) await loginWithPin(page);
  else await page.goto("/");
  // the premise: the window answers the media query the app asks (no vacuous pass if the emulation changed)
  expect(await page.evaluate((query) => matchMedia(query).matches, TOUCH_PRIMARY_QUERY)).toBe(touch);
  return page;
}

/** Forgets the text fields focused so far (the PIN typed at the sign-in): only what the action under test does counts. */
async function forgetTextFocus(page: Page): Promise<void> {
  await page.evaluate(() => void ((globalThis as { textFocus?: string[] }).textFocus!.length = 0));
}

/** A press: a tap with a finger, a click with a mouse. */
async function press(target: Locator, touch: boolean): Promise<void> {
  if (touch) await target.tap();
  else await target.click();
}

/** A row's menu: a finger held still on it (600 ms opens it), or a right-click. */
async function openMenu(page: Page, target: Locator, touch: boolean): Promise<void> {
  if (!touch) return target.click({ button: "right" });
  await target.scrollIntoViewIfNeeded();
  const box = (await target.boundingBox())!;
  const at = { x: Math.round(box.x + Math.min(20, box.width / 2)), y: Math.round(box.y + box.height / 2) };
  if (page.context().browser()?.browserType().name() === "chromium") {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
    await page.waitForTimeout(800);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } else {
    const event = { pointerType: "touch", clientX: at.x, clientY: at.y, isPrimary: true, button: 0 };
    await target.dispatchEvent("pointerdown", event);
    await page.waitForTimeout(800);
    await target.dispatchEvent("pointerup", event);
  }
}

/**
 * With a mouse, the field has the focus. With a finger, no text field ever had it, and `holder` has it at the end (the
 * panel, or the button that opened the field), never the body or a control left disabled. `"body"`: a page just loaded,
 * nothing to hold it.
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
  expect(await page.evaluate(() => (globalThis as { textFocus?: string[] }).textFocus)).toEqual([]);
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
      await forgetTextFocus(page);
      const open = page.getByRole("button", { name: "📁 Nouveau dossier…" });
      await press(open, touch);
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
        await forgetTextFocus(page);
        await openMenu(page, page.locator("tr.group-row button", { hasText: "Dossier AF" }), touch);
        const menu = page.getByRole("dialog", { name: "Dossier", exact: true });
        await press(menu.getByRole("button", { name: "Renommer", exact: true }), touch);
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
        await forgetTextFocus(page);
        const row = page.locator(`.position-row[data-position="${id}"]`);
        const open = row.getByRole("button", { name: "Modifier la position Position AF" });
        await press(open, touch);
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
        await forgetTextFocus(page);
        const section = page.locator("section.colours");
        const open = section.getByRole("button", { name: "Modifier la couleur Couleur AF" });
        await press(open, touch);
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
      await forgetTextFocus(page);
      await openMenu(page, page.locator("tr", { hasText: "Bar 1" }).first(), touch);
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
      const at = (x: number, y: number) => ({ x: Math.round(box.x + box.width * x), y: Math.round(box.y + box.height * y) });
      await forgetTextFocus(page);
      if (touch) {
        // a polygon tapped corner by corner, closed by a tap on its first corner (real taps in both engines)
        await press(page.getByRole("group", { name: "Forme à dessiner" }).getByRole("button", { name: "Polygone" }), touch);
        for (const [x, y] of [[0.3, 0.3], [0.5, 0.3], [0.4, 0.5]] as const) await page.touchscreen.tap(at(x, y).x, at(x, y).y);
        await expect(page.locator(".stage-plan .draw-corner")).toHaveCount(3);
        await page.touchscreen.tap(at(0.3, 0.3).x, at(0.3, 0.3).y);
      } else {
        await page.mouse.move(at(0.3, 0.3).x, at(0.3, 0.3).y);
        await page.mouse.down();
        await page.mouse.move(at(0.5, 0.5).x, at(0.5, 0.5).y, { steps: 6 });
        await page.mouse.up();
      }
      const form = page.getByRole("dialog", { name: "Nouvelle zone" });
      await expectFocus(page, form.getByLabel("Nom de la zone"), touch, form);
      // nothing is created: the window closes with the form open
      await page.context().close();
    });

    test("a new gamepad scene on the Live", async ({ browser }) => {
      const page = await windowFor(browser, touch);
      await openPage(page, "Live");
      await forgetTextFocus(page);
      await press(page.getByRole("button", { name: "Manette", exact: true }), touch);
      await press(page.getByRole("button", { name: "Nouvelle scène" }), touch);
      await expectFocus(page, page.getByLabel("Nom de la scène"), touch, page.getByRole("region", { name: "Manette" }));
      await page.context().close();
    });
  });
}

/** A look in the folder « Dossier AF », put on the server for a test and deleted after it. */
async function withFolder(page: Page, id: string, run: () => Promise<void>): Promise<void> {
  const canvas = (await command<{ id: string }[]>(page.request, "venue.canvas.list"))[0]!.id;
  await command(page.request, "look.put", { look: { id, name: "Look AF", canvas, technique: { kind: "plat", color: "#ff0000" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 }, tags: ["dossier:Dossier AF"] } });
  try {
    await run();
  } finally {
    await command(page.request, "look.delete", { id, force: true });
  }
}

test("the folder menu holds the focus as it opens: Tab and Shift+Tab go round its actions, then its name field", async ({ browser }) => {
  const page = await windowFor(browser, false);
  await withFolder(page, "af-folder-tab", async () => {
    await openPage(page, "Show", true);
    await page.locator("tr.group-row button", { hasText: "Dossier AF" }).click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Dossier", exact: true });
    const inside = () => menu.evaluate((box) => box.contains(document.activeElement));
    // before any action is chosen: the menu has the focus, Tab goes to its first action, Shift+Tab from there to its last
    await expect(menu).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(menu.getByRole("button", { name: "Renommer", exact: true })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    expect(await inside()).toBe(true);
    await expect(menu.getByRole("button", { name: "Renommer", exact: true })).not.toBeFocused();
    // an action chosen: backwards from its first stop, forwards from its last, the focus stays in
    await menu.getByRole("button", { name: "Renommer", exact: true }).click();
    const field = menu.getByRole("textbox", { name: "Renommer" });
    await expect(field).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    expect(await inside()).toBe(true);
    await page.keyboard.press("Tab");
    await expect(field).toBeFocused();
  });
  await page.context().close();
});

test("a folder menu opened by a long press gives the focus back to its folder, not to what had it before", async ({ browser }) => {
  const page = await windowFor(browser, true);
  await withFolder(page, "af-folder-back", async () => {
    await openPage(page, "Show", true);
    // another control had the focus; the finger held on the folder does not move it there (Safari)
    const other = page.getByRole("button", { name: "📁 Nouveau dossier…" });
    await other.focus();
    const folder = page.locator("tr.group-row button", { hasText: "Dossier AF" });
    await openMenu(page, folder, true);
    const menu = page.getByRole("dialog", { name: "Dossier", exact: true });
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(folder).toBeFocused();
  });
  await page.context().close();
});
