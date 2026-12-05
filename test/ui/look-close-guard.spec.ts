import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { SHEET_GUARD_MS } from "../../web/src/preview-first.js";
import { command } from "./command.js";
import { loginWithPin as login, openPage } from "./nav.js";
import { pressYes } from "./dialogs.js";

/**
 * The way out of an editor that holds a draft (docs/specs/ui-dashboards.md, « Éditeurs »): « Fermer », the browser's
 * back button and Escape close an untouched draft at once; a changed one asks « Abandonner les modifications de ce
 * look ? » first, « Continuer l’édition » keeping the draft and « Abandonner » closing without saving. The same for the
 * group and fader editors; the canvas editor, which writes every gesture, closes on back without a question.
 * Everything made here is removed at the end.
 */
const LOOK = "guard-look";
const NAME = "Garde de fermeture";
const CANVAS = { id: "guard-canvas", name: "Canevas de garde", cells: 4, render: [0, 1, 2, 3].map((h) => ({ from: h, to: h, targets: [{ fixture: "bar-0", head: h }] })) };

const current = (page: Page) => page.locator("nav.pages button[aria-current=page]");
const question = (page: Page, what = "ce look") => page.getByRole("dialog", { name: `Abandonner les modifications de ${what} ?` });

async function withLook(page: Page, body: () => Promise<void>): Promise<void> {
  await command(page.request, "venue.canvas.put", { canvas: CANVAS, force: true });
  await command(page.request, "look.put", { look: { id: LOOK, name: NAME, canvas: CANVAS.id, technique: { kind: "plat", color: "#ff0000" } } });
  try {
    await body();
  } finally {
    await command(page.request, "look.delete", { id: LOOK, force: true });
    await command(page.request, "venue.canvas.delete", { id: CANVAS.id, force: true });
  }
}

/** The editor of the test look, opened from the Show page once everything it reads has arrived (the canvas listed, the preview drawn). */
async function openEditor(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: `Modifier ${NAME}` }).click();
  const editor = page.getByRole("dialog", { name: NAME });
  await expect(editor.locator(".look-editor")).toBeVisible();
  await expect(editor.locator("select").filter({ has: page.locator(`option[value="${CANVAS.id}"]`) })).toHaveValue(CANVAS.id);
  await expect(editor.getByRole("button", { name: "Visualiser" })).toBeVisible();
  return editor;
}
const notes = (editor: Locator) => editor.getByPlaceholder("Notes");
const savedNotes = async (page: Page) => (await command<{ notes?: string }>(page.request, "look.get", { id: LOOK })).notes;

/** « Abandonner », pressed once the question's double-click guard is over (as a person would). */
async function discard(page: Page, what?: string): Promise<void> {
  await page.waitForTimeout(SHEET_GUARD_MS + 100);
  await question(page, what).getByRole("button", { name: "Abandonner" }).click();
}

async function signedInOnShow(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page);
  await openPage(page, "Live");
  await openPage(page, "Show");
  await expect(current(page)).toHaveText(/Show/);
}

test("a changed look, then « Fermer »: asked; « Continuer l’édition » keeps the draft, « Abandonner » closes without saving", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    const editor = await openEditor(page);
    await notes(editor).fill("brouillon à garder");
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(question(page)).toBeVisible();
    await question(page).getByRole("button", { name: "Continuer l’édition" }).click();
    await expect(question(page)).toBeHidden();
    await expect(editor).toBeVisible();
    await expect(notes(editor)).toHaveValue("brouillon à garder");
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    await discard(page);
    await expect(editor).toBeHidden();
    expect(await savedNotes(page)).toBeUndefined();
  });
});

test("a changed look, then back: asked; « Continuer l’édition » keeps it and back asks again, « Abandonner » closes and leaves no entry", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    const editor = await openEditor(page);
    await notes(editor).fill("brouillon du retour");
    await page.goBack();
    await expect(question(page)).toBeVisible();
    await expect.poll(() => page.url()).toMatch(/#show$/);
    await question(page).getByRole("button", { name: "Continuer l’édition" }).click();
    await expect(question(page)).toBeHidden();
    await expect(notes(editor)).toHaveValue("brouillon du retour");
    await page.goBack();
    await expect(question(page)).toBeVisible();
    await discard(page);
    await expect(editor).toBeHidden();
    await expect(current(page)).toHaveText(/Show/);
    expect(await savedNotes(page)).toBeUndefined();
    // nothing of the window is left in the history: one back is the page before
    await page.goBack();
    await expect(current(page)).toHaveText(/Live/);
  });
});

test("an untouched look closes without a question by « Fermer », back and Escape, the visualizer opened included", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    let editor = await openEditor(page);
    await editor.getByRole("button", { name: "Visualiser" }).click();
    await expect(editor.getByRole("button", { name: "Visualiser" })).toHaveAttribute("aria-pressed", "true");
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(editor).toBeHidden();
    editor = await openEditor(page);
    await page.goBack();
    await expect(editor).toBeHidden();
    await expect(current(page)).toHaveText(/Show/);
    editor = await openEditor(page);
    await notes(editor).focus();
    await page.keyboard.press("Escape");
    await expect(editor).toBeHidden();
    // new looks, whose canvas the editor picks by itself (the first one, the one of the moving heads, of the ticked fixtures), are no change either
    for (const template of ["colour", "move", "gobo", "dimmer"]) {
      if (template === "colour") await page.getByRole("button", { name: "+ Nouveau look" }).click();
      else {
        await page.getByRole("button", { name: "Autres modèles de look" }).click();
        await page.locator(`[role=menuitem][data-template=${template}]`).click();
      }
      const fresh = page.locator(".modal").filter({ has: page.locator(".look-editor") });
      await expect(fresh.getByRole("button", { name: "Visualiser" })).toBeVisible();
      // the canvases read: the canvas list holds the test canvas, and the look sits on one of them
      const canvasSelect = fresh.locator("select").filter({ has: page.locator(`option[value="${CANVAS.id}"]`) }).first();
      await expect(canvasSelect).toHaveValue(/.+/);
      await fresh.getByRole("button", { name: "Fermer", exact: true }).click();
      await expect(fresh).toBeHidden();
      await expect(question(page)).toHaveCount(0);
    }
  });
});

test("a new movement look moved by the editor to the canvas of the moving heads is no change: « Fermer » asks nothing", async ({ page }) => {
  await signedInOnShow(page);
  // the first canvas listed has no moving head, another has one: the editor moves the new look there by itself
  const spot = { id: "guard-spot", name: "Garde lyre", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] };
  await command(page.request, "venue.canvas.put", { canvas: spot, force: true });
  try {
    type Listed = { id: string; render?: { targets: { fixture: string }[] }[] };
    const onSpot = (c: Listed) => Boolean(c.render?.some((r) => r.targets.some((x) => x.fixture === "spot")));
    const listed = await command<Listed[]>(page.request, "venue.canvas.list");
    expect(onSpot(listed[0]!)).toBe(false);
    const target = listed.find(onSpot)!.id;
    await page.reload();
    await page.locator("header.top").waitFor();
    await page.getByRole("button", { name: "Autres modèles de look" }).click();
    await page.locator("[role=menuitem][data-template=move]").click();
    const fresh = page.locator(".modal").filter({ has: page.locator(".look-editor") });
    await expect(fresh.locator("select").filter({ has: page.locator(`option[value="${spot.id}"]`) }).first()).toHaveValue(target);
    await fresh.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(fresh).toBeHidden();
    await expect(question(page)).toHaveCount(0);
  } finally {
    await command(page.request, "venue.canvas.delete", { id: spot.id, force: true });
  }
});

test("a DCA that doses a fader opens untouched: « Fermer » asks nothing, unticking the fader is a change", async ({ page }) => {
  await signedInOnShow(page);
  await command(page.request, "group.put", { group: { id: "guard-dca", name: "Garde DCA", members: { fixtures: ["bar-0", "bar-1"], looks: [], groups: [] }, master: { level: 1, mute: false } } });
  await command(page.request, "fader.put", { fader: { id: "guard-fader", name: "Garde fader", channels: [{ fixture: "bar-0", offset: 0 }], level: 0, dca: "guard-dca" } });
  await command(page.request, "fader.put", { fader: { id: "guard-fader-2", name: "Garde fader deux", channels: [{ fixture: "bar-0", offset: 1 }], level: 0, dca: "guard-dca" } });
  try {
    await page.reload();
    await page.locator("header.top").waitFor();
    await page.getByRole("button", { name: "Modifier Garde DCA" }).click();
    const group = page.getByRole("dialog", { name: "Garde DCA" });
    const dosed = group.locator("fieldset.checklist", { hasText: "Faders de canaux dosés" }).getByLabel("Garde fader", { exact: true });
    await expect(dosed).toBeChecked(); // the faders it doses, read
    await group.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(group).toBeHidden();
    await expect(question(page, "ce groupe")).toHaveCount(0);
    // the first of two dosed faders unticked then ticked again: it comes back last in the list, the same set, no change
    await page.getByRole("button", { name: "Modifier Garde DCA" }).click();
    await dosed.uncheck();
    await dosed.check();
    // the same for a member fixture
    const member = group.locator("fieldset.checklist", { hasText: "Projecteurs" }).locator("label", { hasText: /Bar 0/ }).getByRole("checkbox");
    await member.uncheck();
    await member.check();
    await group.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(group).toBeHidden();
    await expect(question(page, "ce groupe")).toHaveCount(0);
    await page.getByRole("button", { name: "Modifier Garde DCA" }).click();
    await dosed.uncheck();
    await group.getByRole("button", { name: "Fermer", exact: true }).click();
    await discard(page, "ce groupe");
    await expect(group).toBeHidden();
  } finally {
    await command(page.request, "fader.delete", { id: "guard-fader", force: true });
    await command(page.request, "fader.delete", { id: "guard-fader-2", force: true });
    await command(page.request, "group.delete", { id: "guard-dca", force: true });
  }
});

test("Escape on a changed look asks; Escape on the question keeps the draft, a second Escape then « Abandonner » closes it", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    const editor = await openEditor(page);
    await notes(editor).fill("brouillon d’Échap");
    await page.keyboard.press("Escape");
    await expect(question(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(question(page)).toBeHidden();
    await expect(editor).toBeVisible();
    await expect(notes(editor)).toHaveValue("brouillon d’Échap");
    await notes(editor).focus();
    await page.keyboard.press("Escape");
    await discard(page);
    await expect(editor).toBeHidden();
    expect(await savedNotes(page)).toBeUndefined();
  });
});

test("a draft saved with warnings (the editor kept open) is the new reference: « Fermer » then asks nothing", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    // a move alone lights nothing on its own: « Enregistrer et lancer » says so and keeps the editor open
    await command(page.request, "look.put", { look: { id: LOOK, name: NAME, canvas: CANVAS.id, technique: { kind: "aucune" }, move: { shape: "fixe", center: { pan: 0.5, tilt: 0.3 }, size: { pan: 0.25, tilt: 0.2 }, every: { seconds: 2 } } } });
    try {
      const editor = await openEditor(page);
      await notes(editor).fill("enregistré avec un avertissement");
      await editor.getByRole("button", { name: "Enregistrer et lancer" }).click();
      await expect(editor.getByTestId("look-saved-warnings")).toBeVisible();
      expect(await savedNotes(page)).toBe("enregistré avec un avertissement");
      // the editor's own « Fermer », not the notice's
      await editor.locator(".editor-actions").getByRole("button", { name: "Fermer", exact: true }).click();
      await expect(editor).toBeHidden();
      await expect(question(page)).toHaveCount(0);
    } finally {
      await command(page.request, "look.stopall");
    }
  });
});

test("Escape in a popup inside the look editor closes the popup only", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    await command(page.request, "look.put", { look: { id: LOOK, name: NAME, canvas: CANVAS.id, technique: { kind: "pas", steps: [["#ff0000", "#00ff00", "-", "-"]] } } });
    const editor = await openEditor(page);
    await editor.getByRole("button", { name: "Couleurs utilisées" }).click();
    const picker = editor.getByRole("dialog", { name: "Couleurs utilisées" });
    await expect(picker).toBeVisible();
    await expect(picker.getByRole("button", { name: /#ff0000/ })).toBeFocused(); // the focus goes into the picker
    await page.keyboard.press("Escape");
    await expect(picker).toBeHidden();
    await expect(editor).toBeVisible();
    await expect(question(page)).toHaveCount(0);
    // the next Escape is the editor's: untouched, it closes
    await editor.getByRole("button", { name: "Couleurs utilisées" }).focus();
    await page.keyboard.press("Escape");
    await expect(editor).toBeHidden();
  });
});

test("the group and fader editors ask the same before a changed draft is lost", async ({ page }) => {
  await signedInOnShow(page);
  await page.getByRole("button", { name: "+ Nouveau groupe" }).click();
  const group = page.getByRole("dialog", { name: "Nouveau groupe" });
  await expect(group.locator(".group-editor")).toBeVisible();
  // untouched: closed at once
  await group.getByRole("button", { name: "Fermer", exact: true }).click();
  await expect(group).toBeHidden();
  await page.getByRole("button", { name: "+ Nouveau groupe" }).click();
  await group.getByPlaceholder("Notes").fill("groupe en cours");
  await page.goBack();
  await expect(question(page, "ce groupe")).toBeVisible();
  await question(page, "ce groupe").getByRole("button", { name: "Continuer l’édition" }).click();
  await expect(group).toBeVisible();
  await group.getByRole("button", { name: "Fermer", exact: true }).click();
  await discard(page, "ce groupe");
  await expect(group).toBeHidden();

  await page.getByRole("button", { name: "+ Nouveau fader" }).click();
  const fader = page.getByRole("dialog", { name: "Nouveau fader" });
  await expect(fader.locator(".fader-editor")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(fader).toBeHidden();
  await page.getByRole("button", { name: "+ Nouveau fader" }).click();
  await fader.getByPlaceholder("Notes").fill("fader en cours");
  await page.keyboard.press("Escape");
  await discard(page, "ce fader");
  await expect(fader).toBeHidden();
});

test("the look editor opened from a Live widget (« ✎ Avancé ») asks the same on back", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page);
  await openPage(page, "Live");
  const before = await command<{ notes?: string }>(page.request, "look.get", { id: "hole" });
  await page.locator(".dgrid .cell button", { hasText: "hole" }).first().click({ button: "right" });
  await page.getByRole("dialog", { name: "Réglages du widget" }).getByRole("button", { name: "✎ Avancé" }).click();
  const editor = page.getByRole("dialog", { name: "hole" });
  await expect(editor.locator(".look-editor")).toBeVisible();
  await notes(editor).fill("brouillon depuis le Live");
  await page.goBack();
  await expect(question(page)).toBeVisible();
  await discard(page);
  await expect(editor).toBeHidden();
  await expect(page.locator(".dgrid")).toBeVisible(); // still on the Live
  expect((await command<{ notes?: string }>(page.request, "look.get", { id: "hole" })).notes).toBe(before.notes);
});

test("the canvas editor closes on back without a question: every gesture is already written", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page);
  await command(page.request, "venue.canvas.put", { canvas: CANVAS, force: true });
  try {
    await openPage(page, "Lieu");
    await page.getByRole("button", { name: `Éditer ${CANVAS.name}` }).click();
    const dialog = page.getByRole("dialog", { name: new RegExp(`Éditer le canevas · ${CANVAS.name}`) });
    await expect(dialog.getByRole("listbox").getByRole("option")).toHaveCount(4);
    await page.goBack();
    await expect(dialog).toBeHidden();
    await expect(current(page)).toHaveText(/Lieu/);
  } finally {
    await command(page.request, "venue.canvas.delete", { id: CANVAS.id, force: true });
  }
});

test("Escape closes wherever the focus is in the window: on the window itself, on the page after a press on the backdrop", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    const editor = await openEditor(page);
    await notes(editor).fill("brouillon sans focus");
    // a click on the title: the window itself takes the focus (it is no tab stop, but focusable)
    await editor.locator(".look-editor h2").click();
    await expect(editor).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(question(page)).toBeVisible();
    await question(page).getByRole("button", { name: "Continuer l’édition" }).click();
    // a press on the backdrop closes nothing and leaves the focus on the page
    await page.mouse.click(3, 3);
    await expect(editor).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.activeElement === document.body)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(question(page)).toBeVisible();
    await discard(page);
    await expect(editor).toBeHidden();
  });
});

test("a held Escape (a repeat) or one ending an input method's composition closes nothing", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    const editor = await openEditor(page);
    await notes(editor).focus();
    for (const init of [{ repeat: true }, { isComposing: true }]) {
      await notes(editor).evaluate((el, more) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...more })), init);
      await page.waitForTimeout(200);
      await expect(editor).toBeVisible();
    }
    await page.keyboard.press("Escape"); // a plain one does
    await expect(editor).toBeHidden();
  });
});

test("tags or weights typed and not yet committed are a change; a blur that changes nothing is none", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    await command(page.request, "look.put", { look: { id: LOOK, name: NAME, canvas: CANVAS.id, technique: { kind: "plat", color: "#ff0000" }, tags: ["dossier:Garde", "chaud"], timing: { order: "weighted", weights: [1, 2] } } });
    const editor = await openEditor(page);
    const tags = editor.getByRole("textbox", { name: "tags" });
    const weights = editor.getByPlaceholder("1, 1, 4…");
    // focused and left as they are: nothing written (the folder tag does not move), nothing asked
    await tags.focus();
    await weights.focus();
    await notes(editor).focus();
    await page.keyboard.press("Escape");
    await expect(editor).toBeHidden();
    await expect(question(page)).toHaveCount(0);
    // typed, still in the field: Escape asks, and « Continuer l’édition » gives the focus back to the field
    const again = await openEditor(page);
    await again.getByRole("textbox", { name: "tags" }).fill("chaud, froid");
    await page.keyboard.press("Escape");
    await expect(question(page)).toBeVisible();
    await question(page).getByRole("button", { name: "Continuer l’édition" }).click();
    await expect(again.getByRole("textbox", { name: "tags" })).toBeFocused();
    await expect(again.getByRole("textbox", { name: "tags" })).toHaveValue("chaud, froid");
    await again.getByRole("textbox", { name: "tags" }).fill("chaud");
    await again.getByPlaceholder("1, 1, 4…").fill("1, 3");
    await page.keyboard.press("Escape");
    await expect(question(page)).toBeVisible();
    await discard(page);
    await expect(again).toBeHidden();
    const saved = await command<{ tags: string[]; timing: { weights?: number[] } }>(page.request, "look.get", { id: LOOK });
    expect(saved.timing.weights).toEqual([1, 2]);
  });
});

test("back with the question open answers it « non »: the draft stays, the editor too", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    const editor = await openEditor(page);
    await notes(editor).fill("brouillon et question");
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(question(page)).toBeVisible();
    await page.goBack();
    await expect(question(page)).toBeHidden();
    await expect(editor).toBeVisible();
    await expect(notes(editor)).toHaveValue("brouillon et question");
    await expect.poll(() => page.url()).toMatch(/#show$/);
    await expect(editor.getByRole("button", { name: "Fermer", exact: true })).toBeFocused(); // back where the question was asked from
  });
});

/** The parent look with a movement look made from it (« Nouveau look de mouvement »), saved and linked in the draft. */
async function withMovementChild(page: Page, childName: string, childId: string): Promise<Locator> {
  const parent = await openEditor(page);
  await parent.getByRole("button", { name: "Nouveau look de mouvement" }).click();
  const child = page.getByRole("dialog", { name: "Nouveau look de mouvement" });
  await child.getByRole("textbox", { name: /^Nom/ }).first().fill(childName);
  await child.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(child).toHaveCount(0);
  await expect(parent.locator(".sub-look-entries")).toContainText(childName);
  expect((await command<{ id: string }[]>(page.request, "look.list")).map((l) => l.id)).toContain(childId);
  return parent;
}

test("Escape and back in the movement look's editor close it alone: the parent editor stays", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    const parent = await openEditor(page);
    for (const way of ["Escape", "Escape from the page", "back"] as const) {
      await parent.getByRole("button", { name: "Nouveau look de mouvement" }).click();
      const child = page.getByRole("dialog", { name: "Nouveau look de mouvement" });
      await expect(child.locator(".look-editor")).toBeVisible();
      // from the page (a press on the backdrop): only the window on top takes the key, not the one under it
      if (way === "Escape from the page") {
        await expect(child.locator(":focus")).toHaveCount(1); // the child took the focus as it opened
        // pressed again if need be: the editor may still move the focus into itself a moment after it opened
        await expect(async () => {
          await page.mouse.click(3, 3);
          await page.waitForTimeout(100);
          expect(await page.evaluate(() => document.activeElement === document.body)).toBe(true);
        }).toPass({ timeout: 5000 });
      }
      if (way === "back") await page.goBack();
      else await page.keyboard.press("Escape");
      await expect(child).toHaveCount(0);
      await expect(parent).toBeVisible();
      await expect(question(page)).toHaveCount(0);
    }
  });
});

test("a movement look saved with warnings, then Escape: the parent still links it, no orphan", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    const parent = await openEditor(page);
    await parent.getByRole("button", { name: "Nouveau look de mouvement" }).click();
    const child = page.getByRole("dialog", { name: "Nouveau look de mouvement" });
    await child.getByRole("textbox", { name: /^Nom/ }).first().fill("Garde enfant averti");
    // a move alone lights nothing: « Enregistrer et lancer » says so and keeps the child editor open
    await child.getByRole("button", { name: "Enregistrer et lancer" }).click();
    await expect(child.getByTestId("look-saved-warnings")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(child).toHaveCount(0);
    await expect(parent.locator(".sub-look-entries")).toContainText("Garde enfant averti");
    await command(page.request, "look.stopall");
    // given up, the parent draft deletes the child it made
    await parent.getByRole("button", { name: "Fermer", exact: true }).click();
    await discard(page);
    await expect(parent).toBeHidden();
    await expect.poll(async () => (await command<{ id: string }[]>(page.request, "look.list")).some((l) => l.id === "garde-enfant-averti")).toBe(false);
  });
});

test("a save in progress greys « Fermer »; Escape meanwhile waits for it and the movement look is linked once", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    const parent = await openEditor(page);
    await parent.getByRole("button", { name: "Nouveau look de mouvement" }).click();
    const child = page.getByRole("dialog", { name: "Nouveau look de mouvement" });
    await child.getByRole("textbox", { name: /^Nom/ }).first().fill("Garde enfant lent");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/commands/look.put", async (route) => { await held; await route.continue(); }, { times: 1 });
    await child.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(child.locator(".editor-actions").getByRole("button", { name: "Fermer", exact: true })).toBeDisabled();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    await expect(question(page)).toHaveCount(0); // nothing asked while it saves
    release();
    await expect(child).toHaveCount(0);
    await expect(question(page)).toHaveCount(0);
    await expect(parent.locator(".sub-look-entries")).toContainText("Garde enfant lent");
    const linked = await parent.locator(".sub-look-entries").innerText();
    expect(linked.split("Garde enfant lent").length - 1).toBe(1); // linked once
    await parent.getByRole("button", { name: "Fermer", exact: true }).click();
    await discard(page);
    await expect(parent).toBeHidden();
  });
});

test("after a refused cleanup, « Fermer » leaves unasked only while the draft is the one given up", async ({ page }) => {
  test.slow(); // sign-in, two nested editors and their cleanup: over 30 s on a loaded machine
  await signedInOnShow(page);
  await withLook(page, async () => {
    const parent = await withMovementChild(page, "Garde enfant tenace", "garde-enfant-tenace");
    await page.route("**/commands/look.delete", (route) => route.fulfill({ status: 409, json: { error: "Suppression refusée" } }));
    try {
      await parent.getByRole("button", { name: "Fermer", exact: true }).click();
      await discard(page);
      await expect(parent.getByRole("alert")).toContainText("reste dans le Show");
      // changed again: asked again
      await notes(parent).fill("changé après le refus");
      await parent.getByRole("button", { name: "Fermer", exact: true }).click();
      await expect(question(page)).toBeVisible();
      await discard(page);
      await expect(parent).toBeHidden();
    } finally {
      await page.unroute("**/commands/look.delete");
      await command(page.request, "look.delete", { id: "garde-enfant-tenace", force: true }).catch(() => undefined);
    }
  });
});

test("a version restored with its cleanup refused: Escape leaves unasked, even after a field was changed", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    await command(page.request, "look.put", { look: { id: LOOK, name: NAME, canvas: CANVAS.id, technique: { kind: "plat", color: "#00ff00" } } }); // a version to restore
    const parent = await withMovementChild(page, "Garde enfant restauré", "garde-enfant-restaure");
    await page.route("**/commands/look.delete", (route) => route.fulfill({ status: 409, json: { error: "Suppression refusée" } }));
    try {
      const versions = parent.locator(".versions");
      await versions.getByText("Versions précédentes", { exact: true }).click();
      await versions.getByRole("button", { name: "Restaurer", exact: true }).first().click();
      await pressYes(page.locator(".ask-confirm").getByRole("button").last());
      await expect(parent.getByRole("alert")).toContainText("reste dans le Show");
      await notes(parent).fill("changé après la restauration");
      await page.keyboard.press("Escape");
      await expect(parent).toBeHidden();
      await expect(question(page)).toHaveCount(0);
    } finally {
      await page.unroute("**/commands/look.delete");
      await command(page.request, "look.delete", { id: "garde-enfant-restaure", force: true }).catch(() => undefined);
    }
  });
});

test("from « Abandonner » until the movement look is deleted, another way out asks nothing", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    const parent = await withMovementChild(page, "Garde enfant supprimé", "garde-enfant-supprime");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/commands/look.delete", async (route) => { await held; await route.continue(); }, { times: 1 });
    await parent.getByRole("button", { name: "Fermer", exact: true }).click();
    await discard(page);
    await page.keyboard.press("Escape"); // while the movement look is being deleted
    await page.waitForTimeout(300);
    await expect(question(page)).toHaveCount(0);
    release();
    await expect(parent).toBeHidden();
    await expect.poll(async () => (await command<{ id: string }[]>(page.request, "look.list")).some((l) => l.id === "garde-enfant-supprime")).toBe(false);
  });
});

test("the warnings notice's « Fermer » goes the same way: a draft changed after the save is asked about", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    // a move alone lights nothing on its own: « Enregistrer et lancer » says so and keeps the editor open
    await command(page.request, "look.put", { look: { id: LOOK, name: NAME, canvas: CANVAS.id, technique: { kind: "aucune" }, move: { shape: "fixe", center: { pan: 0.5, tilt: 0.3 }, size: { pan: 0.25, tilt: 0.2 }, every: { seconds: 2 } } } });
    try {
      const editor = await openEditor(page);
      await editor.getByRole("button", { name: "Enregistrer et lancer" }).click();
      await expect(editor.getByTestId("look-saved-warnings")).toBeVisible();
      await notes(editor).fill("changé après l’avertissement");
      await editor.getByTestId("look-saved-close").click();
      await expect(question(page)).toBeVisible();
      await question(page).getByRole("button", { name: "Continuer l’édition" }).click();
      await expect(notes(editor)).toHaveValue("changé après l’avertissement");
      // put back as saved: the notice's « Fermer » closes at once
      await notes(editor).fill("");
      await editor.getByTestId("look-saved-close").click();
      await expect(editor).toBeHidden();
      await expect(question(page)).toHaveCount(0);
    } finally {
      await command(page.request, "look.stopall");
    }
  });
});

test("back while a movement look saves with warnings: once saved, it closes and the parent links it, no orphan", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    const parent = await openEditor(page);
    await parent.getByRole("button", { name: "Nouveau look de mouvement" }).click();
    const child = page.getByRole("dialog", { name: "Nouveau look de mouvement" });
    await child.getByRole("textbox", { name: /^Nom/ }).first().fill("Garde enfant en route");
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/commands/look.put", async (route) => { await held; await route.continue(); }, { times: 1 });
    // « Enregistrer et lancer » on a move alone: saved with a warning, the editor would stay open
    await child.getByRole("button", { name: "Enregistrer et lancer" }).click();
    await expect(child.locator(".editor-actions").getByRole("button", { name: "Fermer", exact: true })).toBeDisabled();
    await page.goBack();
    release();
    await expect(child).toHaveCount(0);
    await expect(question(page)).toHaveCount(0);
    await expect(parent.locator(".sub-look-entries")).toContainText("Garde enfant en route");
    await command(page.request, "look.stopall");
    await parent.getByRole("button", { name: "Fermer", exact: true }).click();
    await discard(page);
    await expect(parent).toBeHidden();
    await expect.poll(async () => (await command<{ id: string }[]>(page.request, "look.list")).some((l) => l.id === "garde-enfant-en-route")).toBe(false);
  });
});

test("a glide being typed (a unit picked, not committed) is a change: back asks", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    await command(page.request, "look.put", { look: { id: LOOK, name: NAME, canvas: CANVAS.id, technique: { kind: "plat", color: "#ff0000" }, move: { shape: "fixe", center: { pan: 0.5, tilt: 0.3 }, size: { pan: 0.25, tilt: 0.2 }, every: { seconds: 2 } } } });
    const editor = await openEditor(page);
    const glide = editor.getByRole("combobox", { name: "Temps de déplacement", exact: true });
    await glide.selectOption("seconds"); // a draft: committed on blur or Enter only
    await page.goBack();
    await expect(question(page)).toBeVisible();
    await discard(page);
    await expect(editor).toBeHidden();
    expect((await command<{ move?: { fade?: unknown } }>(page.request, "look.get", { id: LOOK })).move?.fade).toBeUndefined();
  });
});

test("tags typed as their blur reads them: « chaud, » is « chaud », no question", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    await command(page.request, "look.put", { look: { id: LOOK, name: NAME, canvas: CANVAS.id, technique: { kind: "plat", color: "#ff0000" }, tags: ["chaud"] } });
    const editor = await openEditor(page);
    await editor.getByRole("textbox", { name: "tags" }).fill("chaud, ");
    await page.keyboard.press("Escape");
    await expect(editor).toBeHidden();
    await expect(question(page)).toHaveCount(0);
  });
});

test("a group without a DCA: faders ticked under a DCA unticked again are no change, as a save would write none", async ({ page }) => {
  await signedInOnShow(page);
  await command(page.request, "group.put", { group: { id: "guard-plain", name: "Garde simple", members: { fixtures: ["bar-0"], looks: [], groups: [] } } });
  await command(page.request, "fader.put", { fader: { id: "guard-fader-3", name: "Garde fader trois", channels: [{ fixture: "bar-0", offset: 2 }], level: 0 } });
  try {
    await page.reload();
    await page.locator("header.top").waitFor();
    await page.getByRole("button", { name: "Modifier Garde simple" }).click();
    const group = page.getByRole("dialog", { name: "Garde simple" });
    const dca = group.getByRole("checkbox", { name: "DCA", exact: true });
    await dca.check();
    await group.locator("fieldset.checklist", { hasText: "Faders de canaux dosés" }).getByLabel("Garde fader trois", { exact: true }).check();
    await dca.uncheck();
    await group.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(group).toBeHidden();
    await expect(question(page, "ce groupe")).toHaveCount(0);
  } finally {
    await command(page.request, "fader.delete", { id: "guard-fader-3", force: true });
    await command(page.request, "group.delete", { id: "guard-plain", force: true });
  }
});

test("« Dupliquer » after a save that kept the editor open saves a copy, never over the original", async ({ page }) => {
  await signedInOnShow(page);
  await withLook(page, async () => {
    // a move alone lights nothing on its own: « Enregistrer et lancer » says so and keeps the editor open
    await command(page.request, "look.put", { look: { id: LOOK, name: NAME, canvas: CANVAS.id, technique: { kind: "aucune" }, move: { shape: "fixe", center: { pan: 0.5, tilt: 0.3 }, size: { pan: 0.25, tilt: 0.2 }, every: { seconds: 2 } } } });
    const copies = async () => (await command<{ id: string; name: string }[]>(page.request, "look.list")).filter((l) => l.name.startsWith(NAME) && l.id !== LOOK);
    try {
      const editor = await openEditor(page);
      await editor.getByRole("button", { name: "Enregistrer et lancer" }).click();
      await expect(editor.getByTestId("look-saved-warnings")).toBeVisible();
      await editor.getByRole("button", { name: "Dupliquer", exact: true }).click();
      await expect(editor.getByTestId("look-saved-warnings")).toBeHidden();
      await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
      await expect.poll(async () => (await copies()).map((l) => l.name)).toEqual([`${NAME} (copie)`]);
      expect((await command<{ name: string }>(page.request, "look.get", { id: LOOK })).name).toBe(NAME);
    } finally {
      await command(page.request, "look.stopall");
      for (const copy of await copies()) await command(page.request, "look.delete", { id: copy.id, force: true });
    }
  });
});
