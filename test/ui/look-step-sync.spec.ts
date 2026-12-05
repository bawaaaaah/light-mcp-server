import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
import type { Look } from "../../src/plugins/light/show/model.js";

async function desk<T>(page: Page, name: string, data: unknown = {}): Promise<T> {
  const response = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data });
  expect(response.ok(), `${name}: ${response.status()} ${await response.text()}`).toBe(true);
  return ((await response.json()) as { result: T }).result;
}

const canvas = {
  id: "step-sync-canvas", name: "Spot de test", topology: "line", cells: 1,
  render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }],
};
const look = {
  id: "step-sync-editor", name: "Mouvement et canaux par pas", canvas: canvas.id,
  technique: { kind: "pas", steps: [["#ff0000"], ["#00ff00"], ["#0000ff"]] },
  timing: { order: "weighted", weights: [1, 2, 4] },
  move: {
    shape: "fixe",
    at: { path: { stops: [{ axes: { common: { pan: 0.2, tilt: 0.5 } } }, { axes: { common: { pan: 0.4, tilt: 0.5 } } }] } },
  },
  channels: { targets: [{ fixture: "spot", offset: 5 }], steps: [[15], [25]] },
};

for (const [device, viewport] of [["desktop", { width: 1400, height: 960 }], ["phone", { width: 375, height: 812 }]] as const) {
  test.describe(device, () => {
    test.use({ viewport, hasTouch: device === "phone" });
    test("selects one colour step for movement and raw values, and keeps them aligned through edits", async ({ page }) => {
      page.setDefaultTimeout(5000);
      await desk(page, "venue.canvas.put", { canvas });
      await desk(page, "look.put", { look });
      try {
        await page.goto("/");
        await page.locator("form.pin-login select").selectOption("regisseur");
        await page.getByPlaceholder(/PIN/).fill("1234");
        await page.locator("form.pin-login button").click();
        await openPage(page, "Show");
        const openEditor = () => page.getByRole("button", { name: `Modifier ${look.name}` }).click();
        await openEditor();
        const editor = page.getByRole("dialog", { name: look.name });
        const moveSync = editor.getByRole("checkbox", { name: /Suivre les pas couleur/ });
        const rawSync = editor.getByRole("combobox", { name: /Lecture des canaux bruts/ });
        const select = (step: number) => editor.getByRole("button", { name: `Sélectionner le pas couleur ${step}`, exact: true });
        const pad = editor.getByRole("slider", { name: "Pad X/Y de l’arrêt" });
        const rawRow = (step: number) => editor.locator(".raw-steps tbody").getByRole("spinbutton", { name: new RegExp(`^pas ${step} ·(?!.*· en %$)`, "i") });
        const row = (step: number) => editor.locator(".steps-editor .step-row").filter({
          has: page.getByRole("button", { name: `Sélectionner le pas couleur ${step}`, exact: true }),
        });

        await moveSync.check();
        await rawSync.selectOption("sync");
        await expect(editor.getByRole("combobox", { name: "Ordre des arrêts" })).toHaveCount(0);
        await expect(editor.getByRole("combobox", { name: "Technique" })).toBeDisabled();
        await select(2).click();
        await expect(pad).toHaveAttribute("aria-valuetext", "Pan 40 %, Tilt 50 %");
        await pad.press("Shift+ArrowRight");
        await rawRow(2).fill("62");

        const captureDir = process.env.UI_LOOK_STEP_CAPTURE_DIR;
        if (captureDir) {
          mkdirSync(captureDir, { recursive: true });
          await editor.locator(".sync-step-navigation").first().evaluate((element) => element.scrollIntoView({ block: "center" }));
          await page.screenshot({ path: join(captureDir, `${device}-selection.png`), animations: "disabled" });
          await editor.locator(".path-axes-editor").evaluate((element) => element.scrollIntoView({ block: "center" }));
          await page.screenshot({ path: join(captureDir, `${device}-edition.png`), animations: "disabled" });
        }
        await row(2).getByRole("button", { name: "Dupliquer" }).click();
        await expect(select(3)).toHaveAttribute("aria-pressed", "true");
        await expect(pad).toHaveAttribute("aria-valuetext", "Pan 50 %, Tilt 50 %");
        await expect(rawRow(3)).toHaveValue("62");
        await rawRow(3).fill("187");
        await editor.getByRole("button", { name: "Monter le pas sélectionné" }).click();
        await expect(rawRow(2)).toHaveValue("187");
        await row(3).getByRole("button", { name: "Supprimer" }).click();
        await editor.getByRole("button", { name: "+ pas", exact: true }).click();
        await expect(rawRow(4)).toHaveValue("25");
        await expect(pad).toHaveAttribute("aria-valuetext", "Pan 40 %, Tilt 50 %");

        const overflow = await editor.evaluate((element) => element.scrollWidth - element.clientWidth);
        expect(overflow).toBeLessThanOrEqual(1);
        await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
        await expect(editor).toHaveCount(0);
        const saved = await desk<Look>(page, "look.get", { id: look.id });
        expect(saved.technique).toEqual({ kind: "pas", steps: [["#ff0000"], ["#00ff00"], ["#0000ff"], ["-"]] });
        expect(saved.timing).toMatchObject({ order: "weighted", weights: [1, 2, 4, 1] });
        expect(saved.channels).toMatchObject({ syncColorSteps: true, steps: [[15], [187], [25], [25]] });
        expect(saved.move?.at?.path).toMatchObject({
          syncColorSteps: true,
          stops: [0.2, 0.5, 0.4, 0.4].map((pan) => ({ axes: { common: { pan, tilt: 0.5 } } })),
        });

        await openEditor();
        await expect(moveSync).toBeChecked();
        await expect(rawSync).toHaveValue("sync");
        await select(2).click();
        await expect(pad).toHaveAttribute("aria-valuetext", "Pan 50 %, Tilt 50 %");
        await expect(rawRow(2)).toHaveValue("187");
        await rawSync.selectOption("independent");
        await expect(editor.locator(".raw-steps tbody").getByRole("row")).toHaveCount(4);
        await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
        await expect(editor).toHaveCount(0);
        const independent = await desk<Look>(page, "look.get", { id: look.id });
        expect(independent.channels?.syncColorSteps).toBe(false);
        expect(independent.move?.at?.path?.syncColorSteps).toBe(true);

        await openEditor();
        await select(4).click();
        await moveSync.uncheck();
        await editor.locator(".steps-editor .step-row").last().getByRole("button", { name: "Supprimer" }).click();
        await expect(moveSync).toBeDisabled();
        await editor.getByRole("button", { name: "Retirer l'arrêt 4" }).click();
        await moveSync.check();
        await expect(select(3)).toHaveAttribute("aria-pressed", "true");
        await expect(pad).toHaveAttribute("aria-valuetext", "Pan 40 %, Tilt 50 %");
      } finally {
        await desk(page, "look.delete", { id: look.id });
        await desk(page, "venue.canvas.delete", { id: canvas.id });
      }
    });
  });
}
