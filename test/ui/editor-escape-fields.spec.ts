import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { command } from "./command.js";
import { loginWithPin as login, openPage } from "./nav.js";

/**
 * Escape in the fields of an editor (docs/specs/ui-dashboards.md, « Fermeture et brouillon »), in Chromium and WebKit:
 * a search field that is not empty is emptied and the editor stays; the folder field (with its list of suggestions)
 * and the folder list give Escape to the editor, which closes an untouched draft and asks about a changed one.
 */
const question = (page: Page, what: string) => page.getByRole("dialog", { name: `Abandonner les modifications de ${what} ?` });
const LOOK = "guard-fields";
const NAME = "Garde des champs";

async function onShow(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page);
  await openPage(page, "Show");
}

test("a search field that is not empty: Escape empties it, the editor stays; the next Escape closes it", async ({ page }) => {
  await onShow(page);
  await page.getByRole("button", { name: "+ Nouveau fader de canaux" }).click();
  const fader = page.getByRole("dialog", { name: "Nouveau fader de canaux" });
  const search = fader.getByRole("searchbox", { name: "Chercher (nom ou adresse)" });
  await search.fill("bar");
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  await expect(fader).toBeVisible();
  await expect(question(page, "ce fader")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(fader).toBeHidden();

});

test("the folder field (with suggestions) and the folder list give Escape to the editor", async ({ page }) => {
  await onShow(page);
  await command(page.request, "look.put", { look: { id: LOOK, name: NAME, canvas: "qlc", technique: { kind: "plat", color: "#ff0000" }, tags: ["dossier:Garde"] } });
  try {
    await page.reload();
    await page.locator("header.top").waitFor();
    const editor = page.getByRole("dialog", { name: NAME });
    const open = async () => {
      await page.getByRole("button", { name: `Modifier ${NAME}` }).click();
      await expect(editor.getByRole("button", { name: "Visualiser" })).toBeVisible();
    };
    // untouched: from the folder list, then from the folder field, Escape closes
    await open();
    await editor.getByRole("combobox", { name: "Choisir un dossier" }).focus();
    await page.keyboard.press("Escape");
    await expect(editor).toBeHidden();
    await open();
    await editor.getByRole("combobox", { name: "Dossier", exact: true }).focus();
    await page.keyboard.press("Escape");
    await expect(editor).toBeHidden();
    // a folder typed (the suggestions may be open): nothing is lost, Escape asks, « Continuer » gives the field back
    await open();
    const folder = editor.getByRole("combobox", { name: "Dossier", exact: true });
    await folder.fill("Gar");
    await page.keyboard.press("Escape");
    await expect(question(page, "ce look")).toBeVisible();
    await question(page, "ce look").getByRole("button", { name: "Continuer l’édition" }).click();
    await expect(folder).toBeFocused();
    await expect(folder).toHaveValue("Gar");
  } finally {
    await command(page.request, "look.delete", { id: LOOK, force: true });
  }
});
