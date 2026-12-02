import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { loginWithPin as login, openPage } from "./nav.js";

/**
 * The browser's history at its edges: the app opened straight on a page from another site, forward with a window
 * open, an address typed by hand that names no page. Each time, one back must lead where the user came from.
 */
const current = (page: Page) => page.locator("nav.pages button[aria-current=page]");
const hash = (page: Page) => page.evaluate(() => location.hash);

test("opened straight on the library from another site: back asks before a definition draft is lost", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page, "9999");
  // another site, then the app's page by its address: the app has no entry before this one
  await page.goto("about:blank");
  await page.goto("/#library");
  await page.locator("header.top").waitFor();
  await page.getByRole("button", { name: "Nouvelle définition" }).click();
  const editor = page.getByRole("dialog", { name: "Éditeur de définition", exact: true });
  await expect(editor).toBeVisible();
  await editor.getByRole("textbox", { name: "Fabricant" }).fill("Brouillon de retour");
  await page.goBack();
  const question = page.getByRole("dialog", { name: /abandonner les modifications/ });
  await expect(question).toBeVisible();
  await expect(editor).toBeVisible();
  await expect.poll(() => page.url()).toMatch(/#library$/);
  // the draft given up, nothing of the window is left in the history: one back leaves the app
  await question.getByRole("button", { name: "Confirmer" }).focus();
  await page.keyboard.press("Enter");
  await expect(editor).toBeHidden();
  await expect(current(page)).toHaveText(/Bibliothèque/);
  await page.goBack();
  await expect.poll(() => page.url()).toBe("about:blank");
});

/** Opens the definition editor of the library and types a draft into it. */
async function draftDefinition(page: Page) {
  await page.getByRole("button", { name: "Nouvelle définition" }).click();
  const editor = page.getByRole("dialog", { name: "Éditeur de définition", exact: true });
  await expect(editor).toBeVisible();
  await editor.getByRole("textbox", { name: "Fabricant" }).fill("Brouillon de retour");
  return editor;
}
const discardQuestion = (page: Page) => page.getByRole("dialog", { name: /abandonner les modifications/ });

test("a reload on the guard drops it: the draft is still asked about, and one back after it leaves the app", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page, "9999");
  await page.goto("about:blank");
  await page.goto("/#library");
  await page.locator("header.top").waitFor();
  await draftDefinition(page);
  // the reload lands on the guard pushed by the editor
  await page.reload();
  await page.locator("header.top").waitFor();
  const editor = await draftDefinition(page);
  await page.goBack();
  await expect(discardQuestion(page)).toBeVisible();
  await expect(editor).toBeVisible();
  await discardQuestion(page).getByRole("button", { name: "Confirmer" }).focus();
  await page.keyboard.press("Enter");
  await expect(editor).toBeHidden();
  await page.goBack();
  await expect.poll(() => page.url()).toBe("about:blank");
});

test("after a reload further on, the first entry is still guarded", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page, "9999");
  await page.goto("about:blank");
  await page.goto("/#library");
  await page.locator("header.top").waitFor();
  await openPage(page, "Chants");
  await expect(current(page)).toHaveText(/Chants/);
  // the app reloads itself on a show switch or a new version: the entries before keep their places
  await page.reload();
  await page.locator("header.top").waitFor();
  await page.goBack();
  await expect(current(page)).toHaveText(/Bibliothèque/);
  const editor = await draftDefinition(page);
  await page.goBack();
  await expect(discardQuestion(page)).toBeVisible();
  await expect(editor).toBeVisible();
  await expect.poll(() => page.url()).toMatch(/#library$/);
});

test("forward with the drawer open keeps the history as it was: back is Live, forward is still Show", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1000 });
  await login(page);
  await openPage(page, "Chants");
  await openPage(page, "Show", true);
  await expect(current(page)).toHaveText(/Show/);
  await page.goBack();
  await expect(current(page)).toHaveText(/Chants/);
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await expect(drawer).toBeVisible();
  await page.goForward();
  await expect(drawer).toBeHidden();
  await expect.poll(() => hash(page)).toBe("#songs");
  await expect(current(page)).toHaveText(/Chants/);
  await page.goBack();
  await expect(current(page)).toHaveText(/Live/);
  expect(await hash(page)).toBe("#live");
  await page.goForward();
  await expect(current(page)).toHaveText(/Chants/);
  await page.goForward();
  await expect(current(page)).toHaveText(/Show/);
  expect(await hash(page)).toBe("#show");
});

test("back to an entry with no stamp, the drawer open: the drawer closes and the tab goes nowhere else", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1000 });
  await login(page);
  await openPage(page, "Chants");
  await expect(current(page)).toHaveText(/Chants/);
  // what a tab of an older version leaves, or a sign-in link that set the state back to null: an entry with no stamp
  await page.evaluate(() => history.replaceState(null, "", "#songs"));
  await openPage(page, "Show", true);
  await expect(current(page)).toHaveText(/Show/);
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await expect(drawer).toBeVisible();
  // its direction is unknown: no traversal is made from it (one back further would have opened Live)
  await page.goBack();
  await expect(drawer).toBeHidden();
  await expect.poll(() => hash(page)).toBe("#show");
  await expect(current(page)).toHaveText(/Show/);
  // the next back is an ordinary one: the page before
  await page.goBack();
  await expect(current(page)).toHaveText(/Live/);
});

/** The app opened straight on the library from another site: its first entry, where a window gets the guard. */
async function libraryFirst(page: Page) {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page, "9999");
  await page.goto("about:blank");
  await page.goto("/#library");
  await page.locator("header.top").waitFor();
}
const definitionEditor = (page: Page) => page.getByRole("dialog", { name: "Éditeur de définition", exact: true });

test("a window opened again while the guard is going gets a guard again: back closes it and stays in the app", async ({ page }) => {
  await libraryFirst(page);
  await page.getByRole("button", { name: "Nouvelle définition" }).click();
  await expect(definitionEditor(page)).toBeVisible();
  // the editor opens again right after the guard's traversal has started, before it arrives
  await page.evaluate(() => {
    const go = history.go.bind(history);
    history.go = (delta?: number) => {
      history.go = go;
      go(delta);
      [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Nouvelle définition")!.click();
    };
  });
  // closed with nothing typed: no question, the last window goes and so does the guard
  await page.keyboard.press("Escape");
  await expect(definitionEditor(page)).toBeVisible();
  await expect.poll(() => page.evaluate(() => (history.state as { guard?: boolean } | null)?.guard === true)).toBe(true);
  await page.goBack();
  await expect(definitionEditor(page)).toBeHidden();
  await expect(current(page)).toHaveText(/Bibliothèque/);
  await expect.poll(() => page.url()).toMatch(/#library$/);
});

test("a page chosen while a window on the first entry closes takes the guard's place: back is that entry, forward the page", async ({ page }) => {
  await libraryFirst(page);
  await page.getByRole("button", { name: "Nouvelle définition" }).click();
  await expect(definitionEditor(page)).toBeVisible();
  // another page while the editor is open (the navigation pressed in the DOM, the editor being over it): the editor goes with the library
  await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>("nav.pages button")].find((b) => /Chants/.test(b.textContent ?? ""))!.click());
  await expect(current(page)).toHaveText(/Chants/);
  await expect(definitionEditor(page)).toBeHidden();
  await page.goBack();
  await expect(current(page)).toHaveText(/Bibliothèque/);
  await page.goForward();
  await expect(current(page)).toHaveText(/Chants/);
  expect(await hash(page)).toBe("#songs");
  await page.goBack();
  await expect(current(page)).toHaveText(/Bibliothèque/);
  await page.goBack();
  await expect.poll(() => page.url()).toBe("about:blank");
});

test("the drawer opened on the first entry pushes no guard: forward after a back is still there", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1000 });
  await login(page);
  await openPage(page, "Chants");
  await expect(current(page)).toHaveText(/Chants/);
  await page.goBack();
  await expect(current(page)).toHaveText(/Live/);
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await page.getByRole("button", { name: "Ouvrir le menu" }).click();
  await expect(drawer).toBeVisible();
  // forward with the drawer open closes it, as back does, and the page stays
  await page.goForward();
  await expect(drawer).toBeHidden();
  await expect(current(page)).toHaveText(/Live/);
  await expect.poll(() => hash(page)).toBe("#live");
  // the entry ahead was kept
  await page.goForward();
  await expect(current(page)).toHaveText(/Chants/);
  expect(await hash(page)).toBe("#songs");
});

test("a long press on back to a first entry with no stamp, a draft open: the question comes, and the next back keeps the draft", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await login(page, "9999");
  await page.goto("about:blank");
  await page.goto("/#library");
  await page.locator("header.top").waitFor();
  // the first entry of the app as a tab of an older version left it: no stamp
  await page.evaluate(() => history.replaceState(null, "", "#library"));
  await openPage(page, "Chants");
  await expect(current(page)).toHaveText(/Chants/);
  await openPage(page, "Bibliothèque", true);
  const editor = await draftDefinition(page);
  // a long press on back: two entries at once, onto the entry with no stamp
  await page.evaluate(() => history.go(-2));
  await expect(discardQuestion(page)).toBeVisible();
  await expect(editor).toBeVisible();
  // that entry is adopted as the first of a new series: the window left open there is guarded
  await page.goBack();
  await expect(discardQuestion(page)).toBeHidden();
  await expect(editor).toBeVisible();
  await expect(editor.getByRole("textbox", { name: "Fabricant" })).toHaveValue("Brouillon de retour");
  await expect.poll(() => page.url()).toMatch(/#library$/);
});

test("an address that names no page leaves no entry behind: one back is the page before", async ({ page }) => {
  await login(page);
  await openPage(page, "Chants");
  await expect(current(page)).toHaveText(/Chants/);
  await openPage(page, "Réglages");
  await expect(page.locator("main")).toContainText("Sortie DMX");
  await page.evaluate(() => (location.hash = "#nowhere"));
  await expect.poll(() => hash(page)).toBe("#settings");
  await expect(current(page)).toHaveText(/Réglages/);
  await page.goBack();
  await expect(current(page)).toHaveText(/Chants/);
  expect(await hash(page)).toBe("#songs");
});

test("an address that names no page, typed after a back: one back is still the page before", async ({ page }) => {
  await login(page);
  // the new entry is told by the Navigation API (the history keeps its length when entries ahead are replaced)
  test.skip(!(await page.evaluate(() => "navigation" in window)), "no Navigation API in this browser: the fallback can only read the history's length");
  await openPage(page, "Chants");
  await expect(current(page)).toHaveText(/Chants/);
  await openPage(page, "Réglages");
  await expect(page.locator("main")).toContainText("Sortie DMX");
  await page.goBack();
  await expect(current(page)).toHaveText(/Chants/);
  await page.evaluate(() => (location.hash = "#nowhere"));
  await expect.poll(() => hash(page)).toBe("#songs");
  await expect(current(page)).toHaveText(/Chants/);
  await page.goBack();
  await expect(current(page)).toHaveText(/Live/);
  expect(await hash(page)).toBe("#live");
});
