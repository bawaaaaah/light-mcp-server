import { expect, test, type Page } from "@playwright/test";
import { command } from "./command.js";
import { loginWithPin, openPage } from "./nav.js";

/**
 * The grid of raw channels of the look editor (web/src/components/RawChannelsEditor.tsx; docs/specs/engine-effects-timing.md,
 * « Canaux bruts » and « Looks partiels »), as the interface review of the partial looks saw it. Synthetic fixtures only:
 * two gobo spots whose dimmer is « Dimmer » and one spot whose dimmer is « Dimmer 1 », on universe 2 from address 300.
 */
const FIXTURES = [
  ["rg-a", "Gobo Un", "Gobo Spot", 300],
  ["rg-b", "Gobo Deux", "Gobo Spot", 320],
  ["rg-c", "Spot 1", "Dimmer One Spot", 340],
] as const;
const owned: string[] = [];

async function openTemplate(page: Page, name: string): Promise<void> {
  await openPage(page, "Show");
  await page.getByRole("button", { name: "Autres modèles de look" }).click();
  await page.getByRole("menuitem", { name }).click();
}

test.beforeAll(async ({ request }) => {
  for (const [id, name, model, address] of FIXTURES) await command(request, "venue.fixture.put", { fixture: { id, name, manufacturer: "Test", model, mode: "Standard", universe: 2, address } });
});
test.afterEach(async ({ request }) => {
  await command(request, "group.delete", { id: "rg-dca", force: true }).catch(() => undefined);
});
test.afterAll(async ({ request }) => {
  for (const id of owned) await command(request, "look.delete", { id, force: true }).catch(() => undefined);
  await command(request, "group.delete", { id: "rg-dca", force: true }).catch(() => undefined);
  for (const [id] of FIXTURES) await command(request, "venue.fixture.delete", { id }).catch(() => undefined);
});

test.describe("the raw channels grid, after the interface review", () => {
  test("1. the percentage comes first in a level cell: typing 60 gives 60 %, the byte follows labelled DMX", async ({ page }) => {
    await loginWithPin(page);
    await openTemplate(page, "Gradateur seul");
    const editor = page.locator(".look-editor");
    await editor.getByRole("checkbox", { name: "Gobo Un" }).check();
    await editor.getByRole("button", { name: "+ Ajouter le canal" }).click();
    const cell = editor.locator(".raw-steps tbody td").nth(1);
    await cell.locator("input[type=number]").first().fill("60");
    const percent = editor.getByLabel("pas 1 · Gobo Un · Dimmer · en %", { exact: true });
    const byte = editor.getByLabel("pas 1 · Gobo Un · Dimmer", { exact: true });
    await expect(percent).toHaveValue("60");
    await expect(byte).toHaveValue("153");
    await expect(cell.getByText("DMX", { exact: true })).toBeVisible();
    expect((await percent.boundingBox())!.x).toBeLessThan((await byte.boundingBox())!.x);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });
});
