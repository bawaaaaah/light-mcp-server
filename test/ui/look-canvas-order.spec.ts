import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";

async function desk<T>(page: Page, name: string, data: unknown = {}): Promise<T> {
  const response = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data });
  expect(response.ok(), `${name}: ${response.status()} ${await response.text()}`).toBe(true);
  return ((await response.json()) as { result: T }).result;
}

test("shows appended fixtures at the end of the step grid and preview by default", async ({ page }) => {
  const canvas = {
    id: "refresh-canvas", name: "Canevas de vérification", topology: "line", cells: 1,
    render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }],
  };
  const look = {
    id: "refresh-look", name: "Pas de vérification du canevas", canvas: canvas.id,
    technique: { kind: "pas", steps: [["#ff0000"]] },
  };
  const fixtures = [
    { id: "refresh-stick", name: "Tube de test", manufacturer: "Chauvet DJ", model: "Freedom Flex Stick", mode: "18CH", universe: 2, address: 101, position: { x: 0, y: 0, z: 2 } },
    { id: "refresh-wash", name: "Wash de test", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 2, address: 141, position: { x: -1, y: 0, z: 2 } },
  ];
  await desk(page, "venue.canvas.put", { canvas });
  await desk(page, "look.put", { look });
  // the canvas's own fixture, placed by this test on the cour side: whatever an earlier test left, the stage's order is known
  const spot = (await desk<{ id: string; position?: object }[]>(page, "venue.fixture.list")).find((f) => f.id === "spot")!;
  await desk(page, "venue.fixture.put", { fixture: { ...spot, position: { x: 1, y: 0, z: 2 } } });
  let addedDefinition: string | undefined;
  try {
    const definition = await desk<{ file: string; folder: string; unchanged?: true }>(page, "fixture.definition.add", {
      name: "Chauvet-DJ-Freedom-Flex-Stick.qxf",
      xml: readFileSync(new URL("../../docs/fixtures/Chauvet-DJ-Freedom-Flex-Stick.qxf", import.meta.url), "utf8"),
    });
    if (!definition.unchanged) addedDefinition = `${definition.folder}/${definition.file}`;
    for (const fixture of fixtures) await desk(page, "venue.fixture.put", { fixture });
    await desk(page, "venue.canvas.edit", {
      id: canvas.id, ops: [{ op: "add", fixtures: fixtures.map((fixture) => fixture.id) }], adapt: true,
    });
    await page.goto("/");
    await page.locator("form.pin-login select").selectOption("regisseur");
    await page.getByPlaceholder(/PIN/).fill("1234");
    await page.locator("form.pin-login button").click();
    await openPage(page, "Show");
    await page.getByRole("button", { name: `Modifier ${look.name}` }).click();
    const editor = page.getByRole("dialog", { name: look.name });
    await expect(editor.getByRole("combobox", { name: "Canevas" })).toHaveValue(canvas.id);
    const stageOrder = editor.getByRole("checkbox", { name: "dans l'ordre de la scène" });
    const stepBlocks = editor.locator(".steps-editor .step-blocks .block");
    const previewBlocks = editor.locator(".cells-view .step-blocks .block");
    const previewCells = editor.locator(".cells-view .preview-row .cell");
    const canvasNames = ["Lyre", fixtures[0]!.name, fixtures[1]!.name];
    await expect(stageOrder).not.toBeChecked();
    await expect(stepBlocks).toHaveText(canvasNames);
    await expect(previewBlocks).toHaveText(canvasNames);
    await expect(previewCells).toHaveCount(8);
    await expect(previewCells.first()).toHaveCSS("background-color", "rgb(255, 0, 0)");

    const captureDir = process.env.UI_LOOK_CANVAS_CAPTURE_DIR;
    if (captureDir) {
      mkdirSync(captureDir, { recursive: true });
      await editor.locator(".cells-view").screenshot({ path: join(captureDir, "ordre-canevas.png"), animations: "disabled" });
    }
    await stageOrder.check();
    const stageNames = [fixtures[1]!.name, fixtures[0]!.name, "Lyre"];
    await expect(stepBlocks).toHaveText(stageNames);
    await expect(previewBlocks).toHaveText(stageNames);
    await expect(previewCells.last()).toHaveCSS("background-color", "rgb(255, 0, 0)");
    if (captureDir) {
      await editor.locator(".cells-view").screenshot({ path: join(captureDir, "ordre-scene.png"), animations: "disabled" });
    }
  } finally {
    await page.goto("about:blank");
    await desk(page, "venue.fixture.put", { fixture: spot }); // first: whatever fails below, the spot is back as it was
    await desk(page, "look.delete", { id: look.id });
    await desk(page, "venue.canvas.delete", { id: canvas.id });
    for (const fixture of fixtures) await desk(page, "venue.fixture.delete", { id: fixture.id });
    if (addedDefinition) {
      const { trash } = await desk<{ trash: string }>(page, "library.delete", { id: addedDefinition });
      await desk(page, "library.trash.empty", { ids: [trash] });
    }
  }
});
