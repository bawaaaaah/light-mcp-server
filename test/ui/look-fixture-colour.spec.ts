import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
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
    // closed by default: its summary opens it
    await dialog.locator("details.fixture-colour > summary").click();
    const group = dialog.getByRole("group", { name: "Couleur par appareil", exact: true });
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
  await expect(previewCells(editor).nth(0), "an outlined cell, apart from the page").toHaveClass(/choice-off/);
  await expect(editor.locator(".fixture-colour-legend")).toContainText("éteint");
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

test.describe("fourteen fixtures", () => {
  const MANY = Array.from({ length: 14 }, (_, i) => ({ id: `nc-many-${i + 1}`, name: `NC Projecteur de face numéro ${i + 1}`, address: 330 + 3 * i }));
  const LOOK = { id: "nc-many", name: "NC Quatorze", canvas: "nc-many", technique: { kind: "plat", color: "#ff8000" } };
  test.beforeAll(async ({ request }) => {
    for (const f of MANY) await command(request, "venue.fixture.put", { fixture: { ...f, manufacturer: "Test", model: "Capped Red", mode: "3 Channel", universe: UNIVERSE } });
    await command(request, "venue.canvas.put", { canvas: { id: "nc-many", name: "NC quatorze", topology: "line", cells: MANY.length, render: MANY.map((f, i) => ({ from: i, to: i, targets: [{ fixture: f.id, head: -1 }] })) } });
    await command(request, "look.put", { look: { ...LOOK, fixtureColour: { [MANY[0]!.id]: "off", [MANY[1]!.id]: "off", [MANY[2]!.id]: "others" } } });
  });
  test.afterAll(async ({ request }) => {
    await command(request, "look.delete", { id: LOOK.id, force: true }).catch(() => undefined);
    await command(request, "venue.canvas.delete", { id: "nc-many", force: true }).catch(() => undefined);
    for (const f of MANY) await command(request, "venue.fixture.delete", { id: f.id, force: true }).catch(() => undefined);
  });

  for (const width of [375, 1280]) {
    test(`at ${width} px: closed with its summary, one row per fixture, the keyboard, and back to the look's colour`, async ({ page }) => {
      await page.setViewportSize({ width, height: width < 600 ? 812 : 1000 });
      await page.goto("/");
      await page.locator("form.pin-login select").selectOption("regisseur");
      await page.getByPlaceholder(/PIN/).fill("1234");
      await page.locator("form.pin-login button").click();
      await openPage(page, "Show");
      await page.getByRole("button", { name: `Modifier ${LOOK.name}` }).click();
      const editor = page.getByRole("dialog", { name: LOOK.name });
      const frame = editor.locator("details.fixture-colour");
      const summary = frame.locator("summary");
      await expect(frame).not.toHaveAttribute("open", /.*/);
      await expect(summary).toHaveText("Couleur par appareil (14 appareils) — 2 éteints, 1 laissé");
      await summary.scrollIntoViewIfNeeded();
      // on two lines at 375 px, the text keeps its own column beside the triangle
      const text = (await summary.locator("span").boundingBox())!;
      const box = (await summary.boundingBox())!;
      expect(text.x, "the summary's text never under its triangle").toBeGreaterThan(box.x + 6);
      if (width < 600) expect(text.height, "two lines at 375 px").toBeGreaterThan(20);
      await shot(page, `many-${width}-closed`);

      // the keyboard: the summary opens the frame, Tab reaches the first fixture's checked choice, the arrows move it
      await summary.focus();
      await page.keyboard.press("Enter");
      await expect(frame).toHaveAttribute("open", "");
      const rows = frame.locator(".fixture-colour-row");
      await expect(rows).toHaveCount(14);
      // each choice named with its fixture: fourteen « Éteint » a screen reader or a voice command tells apart
      await expect(rows.nth(0).getByRole("radio", { name: "Éteint" })).toHaveAccessibleName("Éteint — NC Projecteur de face numéro 1");
      await expect(rows.nth(1).getByRole("radio", { name: "Éteint" })).toHaveAccessibleName("Éteint — NC Projecteur de face numéro 2");
      await expect(rows.nth(1).getByRole("radio", { name: "Couleur du look" })).toHaveAccessibleName("Couleur du look — NC Projecteur de face numéro 2");
      await expect(frame.locator(".fixture-colour-scroll"), "more fixtures below: the list fades out").toHaveClass(/more/);
      const fourth = rows.nth(3).getByRole("radiogroup");
      await fourth.getByRole("radio", { name: "Couleur du look" }).focus();
      await page.keyboard.press("ArrowRight");
      await expect(fourth.getByRole("radio", { name: "Éteint" })).toBeFocused();
      await expect(fourth.getByRole("radio", { name: "Éteint" })).toHaveAttribute("aria-checked", "true");
      await expect(summary).toHaveText("Couleur par appareil (14 appareils) — 3 éteints, 1 laissé");

      // one row per fixture: the name and its three choices side by side, the choices on one line
      for (const k of [0, 13]) {
        const row = rows.nth(k);
        await row.scrollIntoViewIfNeeded();
        const name = (await row.locator(".fixture-colour-name").boundingBox())!;
        const group = (await row.getByRole("radiogroup").boundingBox())!;
        expect(group.x, "the choices to the right of the name").toBeGreaterThanOrEqual(name.x + name.width - 1);
        const tops = await row.getByRole("radio").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
        expect(new Set(tops).size, "the three choices on one line").toBe(1);
        const right = await row.evaluate((el) => el.getBoundingClientRect().right);
        expect(right, "no row wider than the window").toBeLessThanOrEqual(width);
      }
      if (width < 600) {
        const first = rows.nth(0).getByRole("radio", { name: "Laisser aux autres looks" });
        await expect(first.locator(".choice-short"), "a short label shown").toHaveText("Autres looks");
        await expect(first.locator(".choice-short")).toBeVisible();
        await expect(first.locator(".choice-long"), "the long one hidden").toBeHidden();
        await expect(first, "the full one, with the fixture, as its name").toHaveAccessibleName("Laisser aux autres looks — NC Projecteur de face numéro 1");
        await expect(first).toHaveAttribute("title", "Laisser aux autres looks");
      }
      await expect(frame.locator(".fixture-colour-scroll"), "at the end of the list: no fade").not.toHaveClass(/more/);
      await frame.locator(".fixture-colour-list").evaluate((el) => el.scrollTo({ top: 0 }));
      await expect(frame.locator(".fixture-colour-scroll")).toHaveClass(/more/);
      await summary.scrollIntoViewIfNeeded();
      await shot(page, `many-${width}-open`);

      await frame.getByRole("button", { name: "Tout remettre à la couleur du look" }).click();
      await expect(summary).toHaveText("Couleur par appareil (14 appareils) — tous en couleur du look");
    });
  }
});
