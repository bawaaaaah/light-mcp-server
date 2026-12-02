import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
import type { Look } from "../../src/plugins/light/show/model.js";

async function desk<T>(page: Page, name: string, data: unknown): Promise<T> {
  const response = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data });
  expect(response.ok(), `${name}: ${response.status()} ${await response.text()}`).toBe(true);
  return ((await response.json()) as { result: T }).result;
}

const canvas = {
  id: "step-pick-canvas", name: "Canevas de test", topology: "line", cells: 4,
  render: [0, 1, 2, 3].map((head) => ({ from: head, to: head, targets: [{ fixture: "bar-0", head }] })),
};
const white = "#268add+w40";
const blue = "#268add+w0";
const other = "#df7830";
const extraColors = [["#def0ff", "#102030", "#456789", "#abcdef"], ["#ba3090", "#543210", "#547856", "#ddf000"]];
const look = {
  id: "step-pick-look", name: "Pas de test", canvas: canvas.id,
  technique: { kind: "pas", steps: [[white, "-", "", other], [blue, other, "-", white], ...extraColors] },
};

for (const [device, viewport] of [["desktop", { width: 1280, height: 900 }], ["phone", { width: 375, height: 812 }]] as const) {
  test.describe(device, () => {
    test.use({ viewport, hasTouch: device === "phone" });
    test("copies authored colours with mouse, touch and the keyboard picker", async ({ page }) => {
      await desk(page, "venue.canvas.put", { canvas });
      await desk(page, "look.put", { look });
      try {
        await page.goto("/");
        await page.locator("form.pin-login select").selectOption("regisseur");
        await page.getByPlaceholder(/PIN/).fill("1234");
        await page.locator("form.pin-login button").click();
        await openPage(page, "Show");
        await page.getByRole("button", { name: `Modifier ${look.name}` }).click();

        const editor = page.getByRole("dialog", { name: look.name });
        const grid = editor.locator(".steps-editor");
        const cells = grid.locator(".cell");
        const brush = grid.locator('input[type="color"]');
        const eyedropper = grid.getByRole("button", { name: "Pipette" });
        const used = grid.getByRole("button", { name: "Couleurs utilisées" });
        const activate = (button: Locator) => device === "phone" ? button.tap() : button.click();
        await activate(eyedropper);
        await expect(eyedropper).toHaveAttribute("aria-pressed", "true");
        await expect(grid.getByRole("status")).toContainText("Choisissez une case colorée");
        await activate(cells.nth(1));
        await activate(cells.nth(2));
        await expect(eyedropper).toHaveAttribute("aria-pressed", "true");
        await expect(brush).toHaveAttribute("title", "#ff0000");

        const captureDir = process.env.UI_LOOK_EYEDROPPER_CAPTURE_DIR;
        if (captureDir) {
          mkdirSync(captureDir, { recursive: true });
          await grid.evaluate((element) => element.scrollIntoView({ block: "center" }));
          await page.screenshot({ path: join(captureDir, `${device}-pipette.png`), animations: "disabled" });
        }

        await activate(cells.nth(0));
        await expect(eyedropper).toHaveAttribute("aria-pressed", "false");
        await expect(brush).toHaveAttribute("title", white);
        await activate(cells.nth(5));

        await eyedropper.press("Enter");
        await eyedropper.press("Escape");
        await expect(eyedropper).toHaveAttribute("aria-pressed", "false");
        await used.press("Enter");
        const picker = grid.getByRole("dialog", { name: "Couleurs utilisées" });
        await expect(picker.getByRole("button")).toHaveCount(11);
        const search = picker.getByRole("searchbox", { name: "Rechercher", exact: true });
        await expect(search).toBeFocused();
        if (captureDir) {
          await page.screenshot({ path: join(captureDir, `${device}-used-colors.png`), animations: "disabled" });
        }
        await search.fill(blue);
        await search.press("ArrowDown");
        await expect(picker.getByRole("button", { name: blue, exact: true })).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(picker).toHaveCount(0);
        await expect(used).toBeFocused();
        await expect(brush).toHaveAttribute("title", blue);

        if (device === "desktop") {
          const from = (await cells.nth(6).boundingBox())!;
          const to = (await cells.nth(7).boundingBox())!;
          await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
          await page.mouse.down();
          await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2);
          await page.mouse.up();
        } else {
          await activate(cells.nth(6));
          await activate(cells.nth(7));
        }

        await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
        await expect(editor).toHaveCount(0);
        const saved = await desk<Look>(page, "look.get", { id: look.id });
        expect(saved.technique).toEqual({ kind: "pas", steps: [[white, "-", "", other], [blue, white, blue, blue], ...extraColors] });
      } finally {
        await page.goto("about:blank");
        await desk(page, "look.delete", { id: look.id });
        await desk(page, "venue.canvas.delete", { id: canvas.id });
      }
    });
  });
}
