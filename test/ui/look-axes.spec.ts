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

const id = "look-axes-test";
const second = "second-spot-axes";
const canvas = {
  id: "look-axes-canvas", name: "Deux spots", topology: "line", cells: 2,
  render: ["spot", second].map((fixture, index) => ({ from: index, to: index, targets: [{ fixture, head: -1 }] })),
};
const look = { id, name: "Trajet des deux spots", canvas: canvas.id, technique: { kind: "aucune" }, move: { shape: "fixe" } };

for (const [device, viewport] of [["desktop", { width: 1400, height: 960 }], ["phone", { width: 375, height: 812 }]] as const) {
  test.describe(device, () => {
    test.use({ viewport, hasTouch: device === "phone" });
    test("edits shared and individual X/Y stops, saves the order and restores the draft", async ({ page }) => {
      await desk(page, "venue.fixture.put", {
        fixture: { id: second, name: "Spot droit", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 21 },
      });
      await desk(page, "venue.canvas.put", { canvas });
      await desk(page, "look.put", { look });
      const directWrites: string[] = [];
      page.on("request", (request) => {
        const command = new URL(request.url()).pathname.split("/").pop() ?? "";
        if (/^position\.(set|nudge|aim|home)$/.test(command) || command === "look.go") directWrites.push(command);
      });

      try {
        await page.goto("/");
        await page.locator("form.pin-login select").selectOption("regisseur");
        await page.getByPlaceholder(/PIN/).fill("1234");
        await page.locator("form.pin-login button").click();
        await openPage(page, "Show");
        const openEditor = () => page.getByRole("button", { name: `Modifier ${look.name}` }).click();
        await openEditor();
        const editor = page.getByRole("dialog", { name: look.name });
        await expect(editor.getByRole("button", { name: /Ajouter un sous-look/ })).toBeVisible();
        await editor.getByRole("radio", { name: "Pad X/Y" }).click();
        const pad = editor.getByRole("slider", { name: "Pad X/Y de l’arrêt" });
        const scope = editor.getByRole("combobox", { name: "Position à régler" });
        const order = editor.getByRole("combobox", { name: "Ordre des arrêts" });

        await expect(order).toHaveCount(0);
        await expect(scope.locator("option")).toHaveCount(3);
        const center = async () => {
          await pad.scrollIntoViewIfNeeded();
          const box = (await pad.boundingBox())!;
          const point = { x: box.width / 2, y: box.height / 2 };
          if (device === "phone") await pad.tap({ position: point });
          else await pad.click({ position: point });
          await pad.press("Home");
        };
        await center();
        await pad.press("Shift+ArrowLeft");
        await expect(pad).toHaveAttribute("aria-valuetext", "Pan 40 %, Tilt 50 %");
        await scope.selectOption(second);
        await pad.press("Shift+ArrowUp");
        await expect(pad).toHaveAttribute("aria-valuetext", "Pan 40 %, Tilt 60 %");
        await scope.selectOption("");
        await expect(pad).toHaveAttribute("aria-valuetext", "Pan 40 %, Tilt 50 %");

        await editor.getByRole("button", { name: /Arrêt au pad X\/Y/ }).click();
        await pad.press("Shift+ArrowRight");
        await expect(order.locator("option")).toHaveText(["boucle", "aller-retour", "aléatoire", "aléatoire pondéré"]);
        await order.selectOption("pingpong");

        const scroll = await editor.evaluate((element) => ({ scroll: element.scrollWidth, width: element.clientWidth }));
        expect(scroll.scroll).toBeLessThanOrEqual(scroll.width + 1);
        const captureDir = process.env.UI_LOOK_AXES_CAPTURE_DIR;
        if (captureDir) {
          mkdirSync(captureDir, { recursive: true });
          await editor.locator(".path-axes-editor").evaluate((element) => element.scrollIntoView({ block: "center" }));
          await page.screenshot({ path: join(captureDir, `${device}-pad.png`), animations: "disabled" });
        }

        await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
        await expect(editor).toHaveCount(0);
        const saved = await desk<Look>(page, "look.get", { id });
        expect(saved.move?.at?.path).toMatchObject({
          order: "pingpong",
          stops: [
            { axes: { common: { pan: 0.4, tilt: 0.5 }, fixtures: { [second]: { pan: 0.4, tilt: 0.6 } } } },
            { axes: { common: { pan: 0.5, tilt: 0.5 } } },
          ],
        });

        await openEditor();
        await expect(editor.getByRole("radio", { name: "Pad X/Y" })).toHaveAttribute("aria-checked", "true");
        await expect(order).toHaveValue("pingpong");
        await scope.selectOption(second);
        await expect(pad).toHaveAttribute("aria-valuetext", "Pan 40 %, Tilt 60 %");
        await editor.getByTestId("move-aim-path").click();
        await expect(editor.getByTestId("path-stop")).toHaveCount(2);
        await editor.getByTestId("path-add-point").click();
        await editor.getByTestId("path-point-add").click();
        await expect(editor.getByTestId("path-stop")).toHaveCount(3);
        await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
        const closeSaved = editor.getByTestId("look-saved-close");
        await expect.poll(async () => (await editor.count()) === 0 || (await closeSaved.count()) === 1).toBe(true);
        if (await closeSaved.count()) await closeSaved.click();
        await expect(editor).toHaveCount(0);
        const mixed = await desk<Look>(page, "look.get", { id });
        expect(mixed.move?.at?.path?.stops).toEqual(saved.move?.at?.path?.stops.concat({ point: { x: 0, y: 2, z: 0 } }));
        await openEditor();
        await expect(editor.getByTestId("move-aim-path")).toHaveAttribute("aria-checked", "true");
        await expect(editor.getByTestId("path-stop")).toHaveCount(3);
        expect(directWrites).toEqual([]);
      } finally {
        await desk(page, "look.delete", { id });
        await desk(page, "venue.canvas.delete", { id: canvas.id });
        await desk(page, "venue.fixture.delete", { id: second });
      }
    });
  });
}
