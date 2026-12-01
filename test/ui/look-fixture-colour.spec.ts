import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { command } from "./command.js";
import { openPage } from "./nav.js";

/**
 * « Couleur par appareil » in the look editor (docs/specs/ui-dashboards.md; engine: docs/specs/engine-effects-timing.md,
 * « Couleur par appareil »): a fixture of the canvas set « Éteint », saved and launched, goes dark (a lamp with a colour
 * wheel by its dimmer at 0, its wheel left on its slot); set « Laisser aux autres looks », saved and launched again, it
 * keeps the colour of a look launched before. The preview shows both. A synthetic gobo spot (test/fixtures/gobo-spot.qxf)
 * and a synthetic RGB bar (test/fixtures/bar4.qxf) on universe 2 (addresses 230 and 250).
 */
const UNIVERSE = 2;
const LYRE = { id: "nc-lyre", name: "NC Lyre", address: 230 };
const BAR = { id: "nc-bar", name: "NC Barre", address: 250 };
const [WHEEL, DIM] = [4, 7];
const RED_SLOT = 24;
const BLUE_SLOT = 56;
const RED = { id: "nc-red", name: "NC Rouge", canvas: "nc-canvas", technique: { kind: "plat", color: "#ff0000" } };
const BLUE = { id: "nc-blue", name: "NC Bleu", canvas: "nc-canvas", technique: { kind: "plat", color: "#0000ff" } };
const shots = process.env.UI_NOCOL_CAPTURE_DIR;

function settle(ms = 150): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}
async function lyre(request: APIRequestContext): Promise<{ wheel: number; dim: number }> {
  await settle(120); // the output frame of the next tick: dmx.get reads what the engine last sent
  const { values } = await command<{ values: number[] }>(request, "dmx.get", { universe: UNIVERSE });
  return { wheel: values[LYRE.address - 1 + WHEEL]!, dim: values[LYRE.address - 1 + DIM]! };
}
async function shot(page: Page, name: string): Promise<void> {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`), animations: "disabled" });
}

test.beforeAll(async ({ request }) => {
  await command(request, "venue.fixture.put", { fixture: { ...LYRE, manufacturer: "Test", model: "Gobo Spot", mode: "Standard", universe: UNIVERSE } });
  await command(request, "venue.fixture.put", { fixture: { ...BAR, manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: UNIVERSE } });
  await command(request, "venue.canvas.put", { canvas: { id: "nc-canvas", name: "NC lyre et barre", topology: "line", cells: 2, render: [LYRE, BAR].map((f, index) => ({ from: index, to: index, targets: [{ fixture: f.id, head: -1 }] })) } });
  for (const look of [RED, BLUE]) await command(request, "look.put", { look });
});

test.afterAll(async ({ request }) => {
  await command(request, "look.stopall");
  for (const id of [RED.id, BLUE.id]) await command(request, "look.delete", { id, force: true }).catch(() => undefined);
  await command(request, "venue.canvas.delete", { id: "nc-canvas", force: true }).catch(() => undefined);
  for (const id of [LYRE.id, BAR.id]) await command(request, "venue.fixture.delete", { id, force: true }).catch(() => undefined);
});

test("choose « Éteint » then « Laisser aux autres looks » for a fixture, save, launch again", async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await openPage(page, "Show");

  const edit = async () => {
    await page.getByRole("button", { name: `Modifier ${BLUE.name}` }).click();
    const dialog = page.getByRole("dialog", { name: BLUE.name });
    const group = dialog.getByRole("group", { name: "Couleur par appareil" });
    await expect(group).toBeVisible();
    return { editor: dialog, choices: group, lyreChoice: group.getByRole("radiogroup", { name: `Couleur de ${LYRE.name}` }) };
  };
  const previewCells = (dialog: ReturnType<Page["getByRole"]>) => dialog.locator(".preview-row .cell");

  // « Éteint » on the lyre: the preview shows it black, the bar stays blue
  let { editor, choices, lyreChoice } = await edit();
  await expect(lyreChoice.getByRole("radio", { name: "Couleur du look" })).toHaveAttribute("aria-checked", "true");
  await lyreChoice.getByRole("radio", { name: "Éteint" }).click();
  await expect(lyreChoice.getByRole("radio", { name: "Éteint" })).toHaveAttribute("aria-checked", "true");
  await expect(previewCells(editor).nth(0)).toHaveCSS("background-color", "rgb(0, 0, 0)");
  await expect(previewCells(editor).nth(1)).toHaveCSS("background-color", "rgb(0, 0, 255)");
  await choices.scrollIntoViewIfNeeded();
  await shot(page, "editor-off");
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toBeHidden();
  expect((await command<{ fixtureColour?: object }>(request, "look.get", { id: BLUE.id })).fixtureColour).toEqual({ [LYRE.id]: "off" });

  await command(request, "look.go", { id: RED.id });
  expect(await lyre(request)).toEqual({ wheel: RED_SLOT, dim: 255 });
  await command(request, "look.go", { id: BLUE.id });
  expect(await lyre(request), "off: the dimmer at 0, the wheel left on its slot").toEqual({ wheel: RED_SLOT, dim: 0 });
  await command(request, "look.stopall");

  // « Laisser aux autres looks » on the lyre: untouched in the preview, and a look launched before keeps it red
  ({ editor, choices, lyreChoice } = await edit());
  await expect(lyreChoice.getByRole("radio", { name: "Éteint" })).toHaveAttribute("aria-checked", "true");
  await lyreChoice.getByRole("radio", { name: "Laisser aux autres looks" }).click();
  await expect(previewCells(editor).nth(0)).toHaveClass(/free/);
  await choices.scrollIntoViewIfNeeded();
  await shot(page, "editor-others");
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toBeHidden();
  expect((await command<{ fixtureColour?: object }>(request, "look.get", { id: BLUE.id })).fixtureColour).toEqual({ [LYRE.id]: "others" });

  await command(request, "look.go", { id: RED.id });
  await command(request, "look.go", { id: BLUE.id });
  expect(await lyre(request), "others: the red look launched before keeps the lyre").toEqual({ wheel: RED_SLOT, dim: 255 });
  await command(request, "look.stop", { id: RED.id });
  expect((await lyre(request)).dim, "alone, the blue look leaves the lyre dark").toBe(0);
  await command(request, "look.stopall");

  // back to the look's colour: the field goes away, the blue look takes the lyre again
  ({ editor, choices, lyreChoice } = await edit());
  await lyreChoice.getByRole("radio", { name: "Couleur du look" }).click();
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toBeHidden();
  expect(await command<object>(request, "look.get", { id: BLUE.id })).not.toHaveProperty("fixtureColour");
  await command(request, "look.go", { id: RED.id });
  await command(request, "look.go", { id: BLUE.id });
  expect((await lyre(request)).wheel).toBe(BLUE_SLOT);
});
