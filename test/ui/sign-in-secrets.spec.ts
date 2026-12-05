import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";

/** An account signs in with a PIN (digit keyboard) or a password, one replacing the other. Test values only. */
const NAME = "Compte à secret";
const PASSWORD = "mot-de-passe-de-test";
const MASTER = { authorization: "Bearer ui-test-token" };

test.afterEach(async ({ request }) => {
  const users = (await (await request.get("/api/auth/users", { headers: MASTER })).json()) as { id: string; name: string }[];
  for (const user of users.filter((u) => u.name === NAME)) await request.delete(`/api/auth/users/${user.id}`, { headers: MASTER });
});

async function signOut(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Quitter" }).click();
  await expect(page.locator("form.token-login")).toBeVisible();
}

/** Picks an account on the sign-in screen: the field that follows its kind. */
async function pick(page: Page, label: string) {
  const form = page.locator("form.pin-login");
  await form.locator("select").selectOption({ label });
  return { form, field: form.locator("input") };
}

async function expectPinField(field: ReturnType<Page["locator"]>): Promise<void> {
  await expect(field).toHaveAttribute("type", "password");
  await expect(field).toHaveAttribute("inputmode", "numeric");
  await expect(field).toHaveAttribute("pattern", "[0-9]*");
  await field.fill("12ab 34");
  await expect(field).toHaveValue("1234");
}

test("PIN or password: set in Settings, typed at sign-in, changed from one's account", async ({ page }) => {
  await page.goto("/#token=ui-test-token");
  await openPage(page, "Réglages");
  const users = page.locator(".users");
  await users.getByLabel("Nom de l'utilisateur").fill(NAME);
  await users.getByLabel("Rôle", { exact: true }).selectOption("regisseur");
  await expectPinField(users.getByLabel("PIN (facultatif)"));
  await users.locator(".new-user").getByLabel("Type", { exact: true }).selectOption("password");
  const fresh = users.getByLabel("Mot de passe (facultatif)");
  await expect(fresh).toHaveValue(""); // what was typed as a PIN does not become a password
  await expect(fresh).not.toHaveAttribute("inputmode");
  await expect(fresh).toHaveAttribute("autocomplete", "new-password");
  await fresh.fill(PASSWORD);
  await users.getByRole("button", { name: "Ajouter l'utilisateur" }).click();
  const row = users.locator(".users-table tr", { hasText: NAME });
  await expect(row).toContainText("Mot de passe ✔");
  await expect(row.getByLabel(`Type ${NAME}`)).toHaveValue("password");
  // a password account gets no share link
  await expect(page.locator(".share-link select option", { hasText: NAME })).toHaveCount(0);

  await signOut(page);
  const first = await pick(page, "Régisseur");
  await expectPinField(first.field);
  await expect(first.field).toHaveAttribute("autocomplete", "current-password");
  const { form, field } = await pick(page, NAME);
  await expect(field).toHaveValue("");
  await expect(field).toHaveAttribute("type", "password");
  await expect(field).not.toHaveAttribute("inputmode");
  await expect(field).toHaveAttribute("placeholder", "Mot de passe");
  await field.fill("valeur-fausse-de-test");
  await form.locator("button[type=submit]").click();
  await expect(page.getByText("Mot de passe incorrect", { exact: true })).toBeVisible();
  await field.fill(PASSWORD);
  await form.locator("button[type=submit]").click();
  await expect(page.locator(".role")).toHaveText(NAME);
  expect(page.url()).not.toContain(PASSWORD);

  // one's own account: the password gives way to a PIN, and back
  await openPage(page, "Mon compte");
  const kind = page.locator(".account").getByLabel("Type", { exact: true });
  await expect(kind).toHaveValue("password");
  await page.getByLabel("Nouveau mot de passe").fill("court");
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Mot de passe : 8 à 128 caractères" })).toBeVisible();
  const old = page.getByLabel("Mot de passe actuel");
  await expect(old).toHaveAttribute("type", "password");
  await expect(old).toHaveAttribute("autocomplete", "current-password");
  await kind.selectOption("pin");
  await expect(page.getByText("L'enregistrer supprimera votre mot de passe.")).toBeVisible();
  const pin = page.getByLabel("Nouveau PIN");
  await expectPinField(pin);
  await pin.fill("8642");
  await old.fill("valeur-fausse-de-test");
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("ancien PIN ou mot de passe incorrect")).toBeVisible();
  await expect(page.locator(".role")).toHaveText(NAME); // a wrong old secret closes no session
  await old.fill(PASSWORD);
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("PIN enregistré")).toBeVisible();
  const oldPin = page.getByLabel("PIN actuel");
  await expect(oldPin).toHaveValue("");
  await expectPinField(oldPin);
  await signOut(page);
  const again = await pick(page, NAME);
  await expectPinField(again.field);
  await again.field.fill("8642");
  await again.form.locator("button[type=submit]").click();
  await expect(page.locator(".role")).toHaveText(NAME);
  await openPage(page, "Mon compte");
  await kind.selectOption("password");
  await page.getByLabel("Nouveau mot de passe").fill(PASSWORD);
  await page.getByLabel("PIN actuel").fill("8642");
  await page.getByRole("button", { name: "Enregistrer" }).click();
  await expect(page.getByText("Mot de passe enregistré")).toBeVisible();
  await signOut(page);
  await expect((await pick(page, NAME)).field).toHaveAttribute("placeholder", "Mot de passe");
});

test("a link never signs in with a password", async ({ page, request }) => {
  const made = await request.post("/api/auth/users", { headers: MASTER, data: { name: NAME, role: "lecture", password: PASSWORD } });
  const { id } = (await made.json()) as { id: string };
  await page.goto(`/#user=${id}&password=${PASSWORD}`);
  await expect(page.locator("form.token-login")).toBeVisible();
  await expect(page.locator("header.top")).toHaveCount(0);
  expect(page.url()).not.toContain(PASSWORD);
});

test("an administrator gives the old secret on their own row, not on another's", async ({ page, request }) => {
  const made = await request.post("/api/auth/users", { headers: MASTER, data: { name: NAME, role: "admin", password: PASSWORD } });
  expect(made.ok()).toBe(true);
  await page.goto("/");
  const { form, field } = await pick(page, NAME);
  await field.fill(PASSWORD);
  await form.locator("button[type=submit]").click();
  await expect(page.locator(".role")).toHaveText(NAME);
  await openPage(page, "Réglages");
  const rows = page.locator(".users-table tr");
  const mine = rows.filter({ hasText: NAME });
  await expect(rows.getByLabel(/actuel/)).toHaveCount(1);
  await mine.getByRole("button", { name: `Retirer le mot de passe ${NAME}` }).click();
  await expect(page.locator(".users .error")).toContainText("ancien PIN ou mot de passe requis");
  await mine.getByLabel(`Mot de passe actuel ${NAME}`).fill(PASSWORD);
  await mine.getByRole("button", { name: `Retirer le mot de passe ${NAME}` }).click();
  await expect(mine).toContainText("ni PIN ni mot de passe");
  await expect(rows.getByLabel(/actuel/)).toHaveCount(0);
});
