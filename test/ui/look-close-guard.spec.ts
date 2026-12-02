import { expect, test, type Locator, type Page } from "@playwright/test";
import { SHEET_GUARD_MS } from "../../web/src/preview-first.js";
import { command } from "./command.js";
import { loginWithPin as login, openPage } from "./nav.js";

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
      await page.waitForTimeout(300); // the canvases and the heads read, the canvas adapted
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
  await command(page.request, "group.put", { group: { id: "guard-dca", name: "Garde DCA", members: { fixtures: ["bar-0"], looks: [], groups: [] }, master: { level: 1, mute: false } } });
  await command(page.request, "fader.put", { fader: { id: "guard-fader", name: "Garde fader", channels: [{ fixture: "bar-0", offset: 0 }], level: 0, dca: "guard-dca" } });
  try {
    await page.reload();
    await page.locator("header.top").waitFor();
    await page.getByRole("button", { name: "Modifier Garde DCA" }).click();
    const group = page.getByRole("dialog", { name: "Garde DCA" });
    const dosed = group.locator("fieldset.checklist", { hasText: "Faders de canaux dosés" }).getByLabel("Garde fader");
    await expect(dosed).toBeChecked(); // the faders it doses, read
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
