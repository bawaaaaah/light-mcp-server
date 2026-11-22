import { expect, test, type APIRequestContext } from "@playwright/test";

async function command<T>(request: APIRequestContext, name: string, data: unknown = {}): Promise<T> {
  const response = await request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data });
  expect(response.ok(), name).toBe(true);
  return ((await response.json()) as { result: T }).result;
}

for (const { width, height } of [{ width: 1400, height: 900 }, { width: 390, height: 844 }]) {
  test(`the patch move offers both shared venue scopes at ${width} px`, async ({ page, request }, info) => {
    await page.setViewportSize({ width, height });
    const open = (await command<{ id: string; venue: string; active: boolean }[]>(request, "show.list")).find((show) => show.active)!;
    const fixture = { id: "shared-move", name: "Barre à déplacer", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 100 };
    await command(request, "venue.fixture.put", { fixture });
    const other = await command<{ id: string }>(request, "show.create", { name: "Show voisin", venue: "current", open: false });
    const position = async () => (await command<{ id: string; address: number }[]>(request, "venue.fixture.list")).find(({ id }) => id === fixture.id)?.address;
    try {
      await page.goto("/#token=ui-test-token");
      await page.locator("nav.pages").getByRole("button", { name: "Lieu" }).click();
      await page.getByRole("row", { name: /Barre à déplacer/ }).click({ button: "right" });
      const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
      const address = menu.getByLabel("Adresse DMX");
      const move = menu.getByRole("button", { name: "Déplacer", exact: true });
      const scope = menu.getByRole("region", { name: "Portée du déplacement" });
      const copy = scope.getByRole("button", { name: "Créer un lieu pour ce show" });
      const all = scope.getByRole("button", { name: "Modifier pour tous les shows" });
      await address.fill("120");
      await move.click();
      await expect(scope).toContainText("Show voisin");
      await expect(copy).toBeFocused();
      await expect(all).toBeVisible();
      expect(await position()).toBe(100);
      await scope.scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`fixture-patch-move-${width}.png`) });
      await scope.getByRole("button", { name: "Annuler" }).click();
      await expect(move).toBeFocused();
      expect(await position()).toBe(100);
      await move.click();
      await all.click();
      await expect(menu).toContainText("U1.120");
      expect(await position()).toBe(120);
      await address.fill("140");
      await move.click();
      await copy.click();
      await expect(menu).toContainText("U1.140");
      await expect(menu.getByRole("status").filter({ hasText: "son propre lieu" })).toBeVisible();
      expect(await position()).toBe(140);
      await command(request, "show.open", { id: other.id });
      expect(await position()).toBe(120);
    } finally {
      await command(request, "show.open", { id: open.id });
      await command(request, "show.venue.set", { venue: open.venue });
      await command(request, "show.delete", { id: other.id });
      await command(request, "venue.fixture.delete", { id: fixture.id, force: true });
    }
  });
}

test("a draft move cannot follow the fixture ID into another open show", async ({ page, request }) => {
  const open = (await command<{ id: string; active: boolean }[]>(request, "show.list")).find((show) => show.active)!;
  const fixture = { id: "move-draft", name: "Barre de test", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 100 };
  await command(request, "venue.fixture.put", { fixture });
  const other = await command<{ id: string }>(request, "show.create", { name: "Show distinct", venue: "copy", open: false });
  try {
    await page.goto("/#token=ui-test-token");
    await page.locator("nav.pages").getByRole("button", { name: "Lieu" }).click();
    await page.getByRole("row", { name: /Barre de test/ }).click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
    const address = menu.getByLabel("Adresse DMX");
    const move = menu.getByRole("button", { name: "Déplacer", exact: true });
    await address.fill("120");
    await expect(move).toBeEnabled();
    await command(request, "show.open", { id: other.id });
    await expect(menu).toBeHidden();
    await page.getByRole("row", { name: /Barre de test/ }).click({ button: "right" });
    await expect(address).toHaveValue("100");
    await expect(move).toBeDisabled();
    const position = (await command<{ id: string; address: number }[]>(request, "venue.fixture.list")).find(({ id }) => id === fixture.id);
    expect(position?.address).toBe(100);
  } finally {
    await command(request, "show.open", { id: open.id });
    await command(request, "show.delete", { id: other.id });
    await command(request, "venue.fixture.delete", { id: fixture.id, force: true });
  }
});
