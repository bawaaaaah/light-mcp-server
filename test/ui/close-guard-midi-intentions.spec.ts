import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { SHEET_GUARD_MS } from "../../web/src/preview-first.js";
import { command } from "./command.js";
import { loginWithPin as login, openPage } from "./nav.js";

/**
 * The way out of the MIDI mapping editor (page MIDI) and of the intention editor (Show page), as for the look, group
 * and fader editors (docs/specs/ui-dashboards.md, « Fermeture et brouillon »): « Fermer » (« Annuler » for an intention),
 * the browser's back button and Escape close an untouched draft at once; a changed one asks « Abandonner / Continuer
 * l’édition » first. Nothing is saved by these tests: they only open editors on new items.
 */
const current = (page: Page) => page.locator("nav.pages button[aria-current=page]");
const question = (page: Page, what: string) => page.getByRole("dialog", { name: `Abandonner les modifications de ${what} ?` });

async function discard(page: Page, what: string): Promise<void> {
  await page.waitForTimeout(SHEET_GUARD_MS + 100);
  await question(page, what).getByRole("button", { name: "Abandonner" }).click();
}

interface Kind {
  name: string;
  page: string;
  /** the page's name in the address */
  hash: string;
  what: string;
  open: (page: Page) => Promise<Locator>;
  /** a field the test types in, and the button that closes the editor */
  field: (editor: Locator) => Locator;
  close: (editor: Locator) => Locator;
}

const KINDS: Kind[] = [
  {
    name: "mapping",
    page: "MIDI",
    hash: "midi",
    what: "ce mapping",
    open: async (page) => {
      await page.getByRole("button", { name: "+ Nouveau mapping" }).click();
      const editor = page.getByRole("dialog", { name: "Nouveau mapping" });
      await expect(editor.locator(".mapping-editor")).toBeVisible();
      // what it reads (looks, groups…) has arrived: the draft does not move after this
      await expect(editor.getByRole("button", { name: "Apprendre" })).toBeEnabled();
      return editor;
    },
    field: (editor) => editor.getByPlaceholder("facultatif"),
    close: (editor) => editor.getByRole("button", { name: "Fermer", exact: true }),
  },
  {
    name: "intention",
    page: "Show",
    hash: "show",
    what: "cette intention",
    open: async (page) => {
      await page.getByRole("button", { name: "➕ Nouvelle intention" }).click();
      const editor = page.getByRole("dialog", { name: "Nouvelle intention" });
      await expect(editor.locator(".intention-editor")).toBeVisible();
      return editor;
    },
    field: (editor) => editor.getByLabel("Libellé", { exact: true }),
    close: (editor) => editor.getByRole("button", { name: "Annuler", exact: true }),
  },
  {
    // the same editor, in the personal library section of the Files page
    name: "library intention",
    page: "Fichiers",
    hash: "files",
    what: "cette intention",
    open: async (page) => {
      await page.getByRole("button", { name: "➕ Nouvelle intention" }).click();
      const editor = page.getByRole("dialog", { name: "Nouvelle intention" });
      await expect(editor.locator(".intention-editor")).toBeVisible();
      return editor;
    },
    field: (editor) => editor.getByLabel("Libellé", { exact: true }),
    close: (editor) => editor.getByRole("button", { name: "Annuler", exact: true }),
  },
];

async function signedIn(page: Page, to: string): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page);
  await openPage(page, "Live");
  await openPage(page, to);
  await expect(current(page)).toHaveText(new RegExp(to, "i"));
}

for (const kind of KINDS) {
  test.describe(`the ${kind.name} editor`, () => {
    test("changed, then close: asked; « Continuer l’édition » keeps the draft, « Abandonner » closes", async ({ page }) => {
      await signedIn(page, kind.page);
      const editor = await kind.open(page);
      await kind.field(editor).fill("brouillon à garder");
      await kind.close(editor).click();
      await expect(question(page, kind.what)).toBeVisible();
      await question(page, kind.what).getByRole("button", { name: "Continuer l’édition" }).click();
      await expect(question(page, kind.what)).toBeHidden();
      await expect(editor).toBeVisible();
      await expect(kind.field(editor)).toHaveValue("brouillon à garder");
      await kind.close(editor).click();
      await discard(page, kind.what);
      await expect(editor).toBeHidden();
    });

    test("changed, then back: asked; « Continuer l’édition » keeps it and back asks again, « Abandonner » closes and leaves no entry", async ({ page }) => {
      await signedIn(page, kind.page);
      const editor = await kind.open(page);
      await kind.field(editor).fill("brouillon du retour");
      await page.goBack();
      await expect(question(page, kind.what)).toBeVisible();
      await expect.poll(() => page.url()).toMatch(new RegExp(`#${kind.hash}$`));
      await question(page, kind.what).getByRole("button", { name: "Continuer l’édition" }).click();
      await expect(question(page, kind.what)).toBeHidden();
      await expect(kind.field(editor)).toHaveValue("brouillon du retour");
      await page.goBack();
      await expect(question(page, kind.what)).toBeVisible();
      await discard(page, kind.what);
      await expect(editor).toBeHidden();
      await expect(current(page)).toHaveText(new RegExp(kind.page, "i"));
      // nothing of the window is left in the history: one back is the page before
      await page.goBack();
      await expect(current(page)).toHaveText(/Live/);
    });

    test("untouched: closes without a question by the button, back and Escape", async ({ page }) => {
      await signedIn(page, kind.page);
      let editor = await kind.open(page);
      await kind.close(editor).click();
      await expect(editor).toBeHidden();
      editor = await kind.open(page);
      await page.goBack();
      await expect(editor).toBeHidden();
      await expect(current(page)).toHaveText(new RegExp(kind.page, "i"));
      editor = await kind.open(page);
      await kind.field(editor).focus();
      await page.keyboard.press("Escape");
      await expect(editor).toBeHidden();
      await expect(question(page, kind.what)).toHaveCount(0);
    });

    test("Escape on a changed draft asks; Escape on the question keeps it, then « Abandonner » closes", async ({ page }) => {
      await signedIn(page, kind.page);
      const editor = await kind.open(page);
      await kind.field(editor).fill("brouillon d’Échap");
      await page.keyboard.press("Escape");
      await expect(question(page, kind.what)).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(question(page, kind.what)).toBeHidden();
      await expect(editor).toBeVisible();
      await expect(kind.field(editor)).toHaveValue("brouillon d’Échap");
      await kind.field(editor).focus();
      await page.keyboard.press("Escape");
      await discard(page, kind.what);
      await expect(editor).toBeHidden();
    });
  });
}

test("intention: a colour typed in its hexadecimal field is a change as soon as it reads; its case or a stray space is not", async ({ page }) => {
  await signedIn(page, "Show");
  const editor = await KINDS[1]!.open(page);
  const hex = editor.getByLabel("Couleur 1, en hexadécimal");
  const first = await hex.inputValue();
  // the same colour in capitals, then with a space: the draft's colour is the same, nothing to lose
  await hex.fill(first.toUpperCase());
  await hex.fill(`${first.toUpperCase()} `);
  // Escape, not the button: a click would blur the field first, and the blur reads it
  await page.keyboard.press("Escape");
  await expect(editor).toBeHidden();
  await expect(question(page, "cette intention")).toHaveCount(0);
  const again = await KINDS[1]!.open(page);
  // another colour, typed and not yet left: it reads at once, the draft differs
  await again.getByLabel("Couleur 1, en hexadécimal").fill("#123456");
  await page.keyboard.press("Escape");
  await expect(question(page, "cette intention")).toBeVisible();
  await discard(page, "cette intention");
  await expect(again).toBeHidden();
});

test("intention: removing the last former label is a change", async ({ page }) => {
  const key = "guard-aliases";
  await command(page.request, "intention.put", { scope: "show", intention: { id: key, label: "Garde des anciens libellés", colors: ["#336699"], energy: "pose", family: "garde", aliases: ["ancien nom"] } });
  try {
    await signedIn(page, "Show");
    await page.getByRole("button", { name: "Modifier · Garde des anciens libellés" }).click();
    const editor = page.getByRole("dialog", { name: "Garde des anciens libellés" });
    await expect(editor.getByRole("button", { name: "Retirer l'ancien libellé « ancien nom »" })).toBeVisible();
    // nothing touched: closes without a question
    await page.keyboard.press("Escape");
    await expect(editor).toBeHidden();
    await page.getByRole("button", { name: "Modifier · Garde des anciens libellés" }).click();
    await editor.getByRole("button", { name: "Retirer l'ancien libellé « ancien nom »" }).click();
    await editor.getByRole("button", { name: "Annuler", exact: true }).click();
    await expect(question(page, "cette intention")).toBeVisible();
    await discard(page, "cette intention");
    await expect(editor).toBeHidden();
  } finally {
    await command(page.request, "intention.delete", { id: key, force: true });
  }
});

test("intention: while the save is under way nothing can be changed or closed; a refused save gives the editor back", async ({ page }) => {
  await signedIn(page, "Show");
  // the save hangs a moment, then fails: nothing is written
  await page.route("**/intention.put", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await route.abort();
  });
  const editor = await KINDS[1]!.open(page);
  await KINDS[1]!.field(editor).fill("Garde d’enregistrement");
  await editor.getByRole("button", { name: "Enregistrer" }).click();
  await expect(editor.getByRole("button", { name: "Annuler", exact: true })).toBeDisabled();
  await expect(KINDS[1]!.field(editor)).toBeDisabled();
  await expect(editor.getByRole("button", { name: "Enregistrer" })).toBeDisabled();
  await expect(editor.getByRole("button", { name: "Annuler", exact: true })).toBeEnabled();
  await expect(KINDS[1]!.field(editor)).toBeEnabled();
  await expect(editor).toBeVisible();
});

/** The mapping editor, listening for an input (« Apprendre » pressed, its request sent). */
async function listening(page: Page): Promise<Locator> {
  await signedIn(page, "MIDI");
  const editor = await KINDS[0]!.open(page);
  return listen(page, editor);
}
async function listen(page: Page, editor: Locator): Promise<Locator> {
  const requested = page.waitForRequest((r) => r.url().endsWith("/midi.learn"));
  await editor.getByRole("button", { name: "Apprendre" }).click();
  await requested;
  await expect(editor.getByRole("button", { name: "Arrêter l'écoute" })).toBeVisible();
  return editor;
}
const heardNumber = (editor: Locator) => editor.getByLabel("Note / CC");
const play = (page: Page, number: number) => command(page.request, "midi.in", { port: "Web MIDI · Guard", bytes: [0xb4, number, 99] });

test("mapping: Escape while listening stops the listening and nothing else; the next Escape closes the untouched editor", async ({ page }) => {
  const editor = await listening(page);
  await page.keyboard.press("Escape");
  await expect(editor).toBeVisible();
  await expect(editor.getByRole("button", { name: "Apprendre" })).toBeVisible();
  await expect(question(page, "ce mapping")).toHaveCount(0);
  // stopped: what a controller plays now is not taken, and no error is shown
  await play(page, 33);
  await page.waitForTimeout(500);
  await expect(heardNumber(editor)).toHaveValue("36");
  await expect(editor.locator(".error")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(editor).toBeHidden();
});

test("mapping: « Arrêter l’écoute » stops it, and a listening goes on to take what is played, a change", async ({ page }) => {
  const editor = await listening(page);
  await editor.getByRole("button", { name: "Arrêter l'écoute" }).click();
  await expect(editor.getByRole("button", { name: "Apprendre" })).toBeEnabled();
  await listen(page, editor);
  await expect(async () => {
    await play(page, 33);
    await expect(heardNumber(editor)).toHaveValue("33", { timeout: 300 });
  }).toPass({ timeout: 6000 });
  await page.keyboard.press("Escape");
  await expect(question(page, "ce mapping")).toBeVisible();
  await discard(page, "ce mapping");
  await expect(editor).toBeHidden();
});

test("mapping: the browser's back while listening stops it, then closes an untouched editor or asks about a changed one", async ({ page }) => {
  let editor = await listening(page);
  await page.goBack();
  await expect(editor).toBeHidden();
  await expect(question(page, "ce mapping")).toHaveCount(0);
  editor = await KINDS[0]!.open(page);
  await KINDS[0]!.field(editor).fill("brouillon");
  await listen(page, editor);
  await page.goBack();
  await expect(question(page, "ce mapping")).toBeVisible();
  await question(page, "ce mapping").getByRole("button", { name: "Continuer l’édition" }).click();
  await expect(editor.getByRole("button", { name: "Apprendre" })).toBeEnabled();
  await expect(KINDS[0]!.field(editor)).toHaveValue("brouillon");
});

test("mapping: « Fermer » while listening stops it and goes straight to the guard", async ({ page }) => {
  let editor = await listening(page);
  await KINDS[0]!.close(editor).click();
  await expect(editor).toBeHidden();
  editor = await KINDS[0]!.open(page);
  await KINDS[0]!.field(editor).fill("brouillon");
  await listen(page, editor);
  await KINDS[0]!.close(editor).click();
  await expect(question(page, "ce mapping")).toBeVisible();
  await expect(editor.getByRole("button", { name: "Apprendre" })).toBeEnabled();
});

test("mapping: a listening that ends with no message says so and gives the editor back", async ({ page }) => {
  await signedIn(page, "MIDI");
  await page.route("**/midi.learn", (route) => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "aucun message MIDI reçu" }) }));
  const editor = await KINDS[0]!.open(page);
  await editor.getByRole("button", { name: "Apprendre" }).click();
  await expect(editor.getByText("aucun message MIDI reçu")).toBeVisible();
  await expect(editor.getByRole("button", { name: "Apprendre" })).toBeEnabled();
  await expect(KINDS[0]!.field(editor)).toBeEnabled();
});

test("mapping: while the save is under way nothing can be changed, listened or closed; a refused save gives the editor back", async ({ page }) => {
  await signedIn(page, "MIDI");
  await page.route("**/midi.mapping.put", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await route.abort();
  });
  const editor = await KINDS[0]!.open(page);
  // a target for the default « look » action, so that the save is sent
  const target = editor.getByLabel("Cible");
  await target.selectOption({ index: 1 });
  await editor.getByRole("button", { name: "Enregistrer" }).click();
  await expect(KINDS[0]!.close(editor)).toBeDisabled();
  await expect(editor.getByRole("button", { name: "Apprendre" })).toBeDisabled();
  await expect(KINDS[0]!.field(editor)).toBeDisabled();
  await expect(editor.getByLabel("Canal")).toBeDisabled();
  await expect(target).toBeDisabled();
  await expect(KINDS[0]!.close(editor)).toBeEnabled();
  await expect(KINDS[0]!.field(editor)).toBeEnabled();
  await expect(editor).toBeVisible();
});
