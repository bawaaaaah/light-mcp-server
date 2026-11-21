import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { PhysicalMode, UnconfirmedMode } from "../../src/plugins/light/venue/physical-mode.js";

const confirmCommand = "venue.fixture.mode.confirm";
const fixtureId = "physical-par";
const fixtureName = "PAR pour la vérification";
const fixture = { id: fixtureId, name: fixtureName, manufacturer: "Test", model: "Mode Par", mode: "6 Channel", universe: 2, address: 100 };
const neighbour = { ...fixture, id: "physical-next", name: "PAR suivant", address: 106 };

async function command<T = unknown>(request: APIRequestContext, name: string, args: object = {}): Promise<T> {
  const response = await request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data: args });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json() as { result: T }).result;
}

async function patch(page: Page): Promise<void> {
  await page.goto("/#user=regisseur&pin=1234");
  await page.getByRole("button", { name: "Lieu", exact: true }).click();
}

const modeOf = async (request: APIRequestContext) =>
  (await command<{ id: string; physicalMode: PhysicalMode }[]>(request, "venue.fixture.list")).find(({ id }) => id === fixtureId)?.physicalMode;
const modeNote = async (request: APIRequestContext) =>
  (await command<{ info: { unconfirmedModes: UnconfirmedMode[] } }>(request, "venue.patch.check")).info.unconfirmedModes.find(({ id }) => id === fixtureId);

const comparison = (page: Page) => page.getByRole("dialog", { name: "Vérification du mode physique" });
const unchecked = (page: Page) => page.getByRole("button", { name: `Mode à confirmer · ${fixtureName}`, exact: true });
const checked = (page: Page) => page.getByRole("button", { name: `Mode confirmé · ${fixtureName}`, exact: true });

test("the operator checks the actual mode and explicitly records the comparison from the patch", async ({ page, request }, testInfo) => {
  await command(request, "venue.fixture.put", { fixture });
  await command(request, "venue.fixture.put", { fixture: neighbour });
  const calls: { id: string; signature: string }[] = [];
  page.on("request", (read) => {
    if (read.url().endsWith(`/commands/${confirmCommand}`)) calls.push(read.postDataJSON() as (typeof calls)[number]);
  });
  try {
    await patch(page);
    const dialog = comparison(page);
    const attest = dialog.getByRole("checkbox");
    const save = dialog.getByRole("button", { name: "Confirmer le mode", exact: true });
    const initial = await modeOf(request);
    if (!initial || initial.status === "unavailable") throw new Error("Expected a resolved mode");
    expect(await modeNote(request)).toMatchObject({ status: "unconfirmed", channels: 6, nextFreeAddress: 112 });
    await unchecked(page).press("Enter");
    await expect(dialog.locator("dd")).toHaveText(["6 Channel", "6", "U2.100", "U2.112"]);
    await expect(attest).toBeFocused();
    await expect(save).toBeDisabled();
    await save.press("Enter");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(unchecked(page)).toBeFocused();
    expect(calls).toEqual([]);

    await unchecked(page).press("Enter");
    for (const viewport of [{ width: 1440, height: 1000 }, { width: 820, height: 1180 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      expect(await dialog.evaluate((element) => element.scrollWidth)).toBe(await dialog.evaluate((element) => element.clientWidth));
      await page.screenshot({ path: testInfo.outputPath(`comparison-${viewport.width}.png`) });
    }
    await attest.press("Space");
    await expect(save).toBeEnabled();
    await save.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(checked(page)).toBeFocused();
    await checked(page).scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("confirmed-390.png") });
    expect(calls).toEqual([{ id: fixtureId, signature: initial.signature }]);
    expect(await modeOf(request)).toMatchObject({ status: "confirmed", signature: initial.signature });
    expect(await modeNote(request)).toBeUndefined();

    await page.reload();
    await page.getByRole("button", { name: "Lieu", exact: true }).click();
    await expect(checked(page)).toBeVisible();
    await checked(page).press("Enter");
    await expect(dialog).toContainText("La vérification de ce mode est enregistrée");
    await expect(save).toHaveCount(0);
    await page.keyboard.press("Escape");

    await command(request, "venue.fixture.put", { fixture: { ...fixture, mode: "8 Channel", address: 120 } });
    await expect(unchecked(page)).toBeVisible();
    await unchecked(page).click();
    await expect(dialog.locator("dd")).toHaveText(["8 Channel", "8", "U2.120", "U2.128"]);
    await expect(attest).not.toBeChecked();
    expect(calls).toHaveLength(1);
  } finally {
    await command(request, "venue.fixture.delete", { id: neighbour.id });
    await command(request, "venue.fixture.delete", { id: fixtureId });
  }
});

test("a stale signature submitted during a concurrent change is refused and re-read", async ({ page, request }) => {
  await command(request, "venue.fixture.put", { fixture: { ...fixture, address: 507 } });
  try {
    await patch(page);
    const dialog = comparison(page);
    const attest = dialog.getByRole("checkbox");
    const save = dialog.getByRole("button", { name: "Confirmer le mode", exact: true });
    await unchecked(page).click();
    await expect(dialog.locator("dd")).toHaveText(["6 Channel", "6", "U2.507", "Indisponible sur cet univers"]);
    await attest.check();
    await page.route(`**/commands/${confirmCommand}`, async (route) => {
      await command(request, "venue.fixture.put", { fixture: { ...fixture, mode: "8 Channel", address: 500 } });
      await route.fulfill({ response: await route.fetch() });
    }, { times: 1 });
    const refused = page.waitForResponse((response) => response.url().endsWith(`/commands/${confirmCommand}`));
    await save.click();
    expect(await (await refused).json()).toMatchObject({ detail: { reason: "stale" } });
    await expect(dialog.getByRole("alert")).toContainText("Le patch a changé");
    await expect(save).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Annuler", exact: true })).toBeEnabled();
    await page.keyboard.press("Escape");
    await unchecked(page).click();
    await expect(dialog.locator("dd")).toHaveText(["8 Channel", "8", "U2.500", "U2.508"]);
    await expect(attest).not.toBeChecked();
    expect(await modeOf(request)).toMatchObject({ status: "unconfirmed" });
  } finally {
    await command(request, "venue.fixture.delete", { id: fixtureId });
  }
});

test.describe("touch patch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("a changed address invalidates the comparison and a permissions refusal leaves the mode unconfirmed", async ({ page, request }, testInfo) => {
    await command(request, "venue.fixture.put", { fixture });
    await command(request, "venue.fixture.put", { fixture: neighbour });
    await command(request, "venue.fixture.put", { fixture: { ...fixture, id: "physical-unknown", name: "PAR définition inconnue", model: "Inconnu", address: 512 } });
    let requests = 0;
    await page.route(`**/commands/${confirmCommand}`, async (route) => {
      requests++;
      await route.fulfill({ status: 403, json: { error: "Permission refusée" } });
    });
    try {
      await patch(page);
      const trigger = unchecked(page);
      const dialog = comparison(page);
      const save = dialog.getByRole("button", { name: "Confirmer le mode", exact: true });
      const alert = dialog.getByRole("alert");
      const attest = dialog.getByRole("checkbox");
      const missing = page.getByRole("row").filter({ hasText: "PAR définition inconnue" });
      await expect(missing).toContainText("Vérification indisponible");
      await expect(missing.getByRole("button", { name: /mode/i })).toHaveCount(0);
      expect((await trigger.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await trigger.tap();
      await attest.check();
      await command(request, "venue.fixture.put", { fixture: { ...neighbour, address: 200 } });
      await expect(alert).toContainText("Le patch a changé");
      await expect(save).toBeDisabled();
      await save.press("Enter");
      expect(requests).toBe(0);
      await page.screenshot({ path: testInfo.outputPath("changed-390.png") });
      await page.keyboard.press("Escape");
      await expect(trigger).toBeFocused();

      await trigger.tap();
      await expect(dialog.locator("dd")).toHaveText(["6 Channel", "6", "U2.100", "U2.106"]);
      await expect(attest).not.toBeChecked();
      await attest.check();
      await save.tap();
      await expect(alert).toContainText("droit de modifier le show");
      await expect(save).toBeDisabled();
      await save.press("Enter");
      expect(requests).toBe(1);
      expect(await modeOf(request)).toMatchObject({ status: "unconfirmed" });
      await page.screenshot({ path: testInfo.outputPath("refused-390.png") });
      await command(request, "venue.fixture.presence", { fixtures: [fixtureId], present: false });
      await expect(trigger).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("heading", { name: /^Patch \(/i })).toBeFocused();
      const absent = page.getByRole("row").filter({ hasText: fixtureName });
      await expect(absent).toContainText("Appareil absent");
    } finally {
      await command(request, "venue.fixture.delete", { id: "physical-unknown" });
      await command(request, "venue.fixture.delete", { id: neighbour.id });
      await command(request, "venue.fixture.delete", { id: fixtureId });
    }
  });
});
