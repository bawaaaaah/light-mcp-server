import { expect, test, type Page } from "@playwright/test";
import { command } from "./command.js";
import { afterResize, loginWithPin as login, openPage } from "./nav.js";

/**
 * What a phone leaves behind in the navigation and the sign-in screen: the back button and a typed address,
 * the sign-in boxes' width, the keyboard that opens by itself, the fields that make iOS zoom.
 */
const current = (page: Page) => page.locator("nav.pages button[aria-current=page]");
const hash = (page: Page) => page.evaluate(() => location.hash);

test("the back button and a typed address open the page the address names", async ({ page }) => {
  await login(page);
  await openPage(page, "Chants");
  await expect(current(page)).toHaveText(/Chants/);
  await openPage(page, "Show", true);
  await expect(current(page)).toHaveText(/Show/);
  await expect(page.locator("main")).toContainText("Instantanés");
  await page.goBack();
  await expect(current(page)).toHaveText(/Chants/);
  await expect(page.locator("main")).not.toContainText("Instantanés");
  expect(await hash(page)).toBe("#songs");
  // an address typed by hand
  await page.evaluate(() => (location.hash = "#settings"));
  await expect(current(page)).toHaveText(/Réglages/);
  await expect(page.locator("main")).toContainText("Sortie DMX");
});

test("an address that names no page is put right, and the page is not stuck after it", async ({ page }) => {
  await login(page);
  await openPage(page, "Réglages");
  await expect(page.locator("main")).toContainText("Sortie DMX");
  await page.evaluate(() => (location.hash = "#nowhere"));
  // the address comes back to the page that stays: that is the marker, not a pause
  await expect.poll(() => hash(page)).toBe("#settings");
  await expect(current(page)).toHaveText(/Réglages/);
  await page.evaluate(() => (location.hash = "#songs"));
  await expect(current(page)).toHaveText(/Chants/);
});

test("a page the role may not open is shown reserved, as at a reload", async ({ page }) => {
  await login(page, "5678");
  await page.evaluate(() => (location.hash = "#show"));
  const reserved = page.locator("section.reserved-page");
  await expect(reserved).toBeVisible();
  const said = await reserved.innerText();
  expect(await hash(page)).toBe("#show");
  await page.reload();
  await expect(reserved).toBeVisible();
  expect(await reserved.innerText()).toBe(said);
});

test("the first page opens in place: back from the second is the first, one more leaves the app", async ({ page }) => {
  await page.goto("about:blank");
  await login(page);
  await openPage(page, "Chants");
  await expect(current(page)).toHaveText(/Chants/);
  await page.goBack();
  await expect(current(page)).toHaveText(/Live/);
  // no stray entry for the empty address: the next back goes to what was before the app
  await page.goBack();
  await expect.poll(() => page.url()).toBe("about:blank");
});

test.describe("back with a window open", () => {
  const drawer = (page: Page) => page.getByRole("dialog", { name: "Navigation" });

  test("closes the drawer and leaves the page where it is", async ({ page }) => {
    await page.setViewportSize({ width: 820, height: 1000 });
    await login(page);
    await openPage(page, "Chants");
    await expect(current(page)).toHaveText(/Chants/);
    await page.getByRole("button", { name: "Ouvrir le menu" }).click();
    await expect(drawer(page)).toBeVisible();
    await page.goBack();
    await expect(drawer(page)).toBeHidden();
    await expect(current(page)).toHaveText(/Chants/);
    expect(await hash(page)).toBe("#songs");
  });

  test("keeps a look editor open with its draft: nothing is lost behind the page", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page);
    await openPage(page, "Chants");
    await openPage(page, "Show", true);
    await page.getByRole("button", { name: "+ Nouveau look" }).click();
    const editor = page.getByRole("dialog");
    await expect(editor).toBeVisible();
    const name = editor.getByRole("textbox").first();
    await name.fill("Brouillon de retour");
    await page.goBack();
    // the window answers first: it stays, with what was typed, and the address names the page that stays
    await expect(editor).toBeVisible();
    await expect(name).toHaveValue("Brouillon de retour");
    await expect(current(page)).toHaveText(/Show/);
    expect(await hash(page)).toBe("#show");
  });

  test("asks before a definition draft is lost", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, "9999");
    await openPage(page, "Chants");
    await openPage(page, "Bibliothèque", true);
    await page.getByRole("button", { name: "Nouvelle définition" }).click();
    const editor = page.getByRole("dialog", { name: "Éditeur de définition", exact: true });
    await expect(editor).toBeVisible();
    await editor.getByRole("textbox", { name: "Fabricant" }).fill("Brouillon de retour");
    await page.goBack();
    await expect(page.getByRole("dialog", { name: /abandonner les modifications/ })).toBeVisible();
    await expect(editor).toBeVisible();
    expect(await hash(page)).toBe("#library");
  });

  test("a second back answers « no » to the question: the confirmation closes, the editor stays", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await login(page, "9999");
    await openPage(page, "Chants");
    await openPage(page, "Bibliothèque", true);
    await page.getByRole("button", { name: "Nouvelle définition" }).click();
    const editor = page.getByRole("dialog", { name: "Éditeur de définition", exact: true });
    await editor.getByRole("textbox", { name: "Fabricant" }).fill("Brouillon de retour");
    const question = page.getByRole("dialog", { name: /abandonner les modifications/ });
    await page.goBack();
    await expect(question).toBeVisible();
    await page.goBack();
    await expect(question).toBeHidden();
    await expect(editor).toBeVisible();
    await expect(editor.getByRole("textbox", { name: "Fabricant" })).toHaveValue("Brouillon de retour");
    await expect(current(page)).toHaveText(/Bibliothèque/);
    expect(await hash(page)).toBe("#library");
  });

  test("forward with a window open closes it too, and the page stays", async ({ page }) => {
    await page.setViewportSize({ width: 820, height: 1000 });
    await login(page);
    await openPage(page, "Chants");
    await openPage(page, "Show", true);
    await page.goBack();
    await expect(current(page)).toHaveText(/Chants/);
    await page.getByRole("button", { name: "Ouvrir le menu" }).click();
    await expect(drawer(page)).toBeVisible();
    await page.goForward();
    await expect(drawer(page)).toBeHidden();
    await expect(current(page)).toHaveText(/Chants/);
    expect(await hash(page)).toBe("#songs");
  });
});

test("a sign-in link pasted into a tab that is open signs in as its user", async ({ page }) => {
  await login(page, "9999");
  await expect(page.locator(".role")).toHaveText("Administrateur du lieu");
  // the page must not touch the address while api.ts reloads to read the link: its writes are logged where a reload keeps them
  await page.evaluate(() => {
    const write = history.replaceState.bind(history);
    history.replaceState = (state, title, url) => {
      sessionStorage.setItem("address-writes", `${sessionStorage.getItem("address-writes") ?? ""}${String(url)}|`);
      write(state, title, url);
    };
    location.hash = "#user=benevole&pin=5678";
  });
  await expect(page.locator(".role")).toHaveText("Bénévole");
  expect(await page.evaluate(() => sessionStorage.getItem("address-writes"))).toBeNull();
});
