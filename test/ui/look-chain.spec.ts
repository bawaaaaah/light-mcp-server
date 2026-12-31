import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
import type { Chain } from "../../src/plugins/light/show/model.js";

const first = { id: "t59-montee", name: "Montée lente", canvas: "qlc", technique: { kind: "plat", color: "#739cf7" } };
const next = { ...first, id: "t59-boucle", name: "Boucle stationnaire", technique: { kind: "plat", color: "#f7a973" } };

async function desk<T>(page: Page, name: string, data: unknown = {}): Promise<T> {
  const response = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data });
  expect(response.ok(), `${name}: ${response.status()} ${await response.text()}`).toBe(true);
  return ((await response.json()) as { result: T }).result;
}

async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}

for (const [device, viewport] of [["desktop", { width: 1400, height: 960 }], ["phone", { width: 375, height: 812 }]] as const) {
  test.describe(device, () => {
    test.use({ viewport, hasTouch: device !== "desktop" });
    test("T59: choose the next look and when, see it on the Live button, and take it away", async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await login(page);
      await desk(page, "look.put", { look: next });
      await desk(page, "look.put", { look: first });
      const dashboard = { id: "t59-live", name: "Enchaînement test", widgets: [first, next].map((look, x) => ({ id: `t59-widget-${x}`, kind: "look", x, y: 0, w: 1, h: 1, target: look.id })) };
      await desk(page, "dashboard.put", { dashboard });
      try {
        await openPage(page, "Show");
        await page.getByRole("button", { name: `Modifier ${first.name}` }).click();
        const modal = page.getByRole("dialog", { name: first.name });
        const section = modal.locator(".chain-editor");
        await section.locator("summary").click();
        const target = section.getByRole("combobox", { name: "Look suivant", exact: true });
        await expect(target.locator("option", { hasText: first.name })).toHaveCount(0); // not itself
        await target.selectOption(next.id);
        await section.getByRole("spinbutton", { name: "Après", exact: true }).fill("3");
        await expect(section.getByRole("combobox", { name: "Compter", exact: true })).toBeVisible();
        await expect(section.getByRole("option", { name: "Le mouvement" })).toHaveAttribute("disabled", ""); // this look has no move
        const overflow = await modal.evaluate((element) => ({ scroll: element.scrollWidth, width: element.clientWidth }));
        expect(overflow.scroll).toBeLessThanOrEqual(overflow.width + 1);
        await modal.getByRole("button", { name: "Enregistrer", exact: true }).click();
        await expect(modal).toHaveCount(0);
        expect((await desk<{ then: Chain }>(page, "look.get", { id: first.id })).then).toEqual({ look: next.id, after: { cycles: 3 } });

        // another unit, and the warning of a hand-over that comes at once
        await page.getByRole("button", { name: `Modifier ${first.name}` }).click();
        const again = page.getByRole("dialog", { name: first.name }).locator(".chain-editor");
        await expect(again.getByRole("combobox", { name: "Look suivant", exact: true })).toHaveValue(next.id);
        await again.getByRole("combobox", { name: "Unité", exact: true }).selectOption("minutes");
        await again.getByRole("spinbutton", { name: "Après", exact: true }).fill("2");
        await again.getByRole("combobox", { name: "Unité", exact: true }).selectOption("seconds");
        await again.getByRole("spinbutton", { name: "Après", exact: true }).fill("0.2");
        await expect(again.getByRole("status")).toContainText("moins de 0.5 s");
        // a value that does not read is not saved as the one before it: said, the editor stays open, folded section included
        await again.getByRole("spinbutton", { name: "Après", exact: true }).fill("0");
        const editor = page.getByRole("dialog", { name: first.name });
        await again.locator("summary").click(); // folded away, it still counts
        await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
        await expect(editor.getByText("Corriger la valeur de l'enchaînement avant d'enregistrer.")).toBeVisible();
        await expect(again.getByRole("spinbutton", { name: "Après", exact: true })).toBeFocused();
        await again.getByRole("spinbutton", { name: "Après", exact: true }).fill("90");
        // seconds and minutes are one time written twice: changing the unit keeps it
        await again.getByRole("combobox", { name: "Unité", exact: true }).selectOption("minutes");
        await expect(again.getByRole("spinbutton", { name: "Après", exact: true })).toHaveValue("1.5");
        await again.getByRole("combobox", { name: "Unité", exact: true }).selectOption("seconds");
        await expect(again.getByRole("spinbutton", { name: "Après", exact: true })).toHaveValue("90");
        await page.getByRole("dialog", { name: first.name }).getByRole("button", { name: "Enregistrer", exact: true }).click();
        await expect(page.getByRole("dialog", { name: first.name })).toHaveCount(0);
        expect((await desk<{ then: Chain }>(page, "look.get", { id: first.id })).then).toEqual({ look: next.id, after: { seconds: 90 } });

        await openPage(page, "Live");
        await page.getByRole("button", { name: /Enchaînement test/ }).click();
        const button = page.locator(".dgrid button.look", { hasText: first.name });
        await expect(button).toContainText(`⇢ ${next.name}`);
        await expect(button.locator(".look-chain-mark")).toHaveAttribute("aria-label", /Passe à « Boucle stationnaire » après 90 s/);

        // taking it away: the look loops again
        await openPage(page, "Show");
        await page.getByRole("button", { name: `Modifier ${first.name}` }).click();
        const last = page.getByRole("dialog", { name: first.name });
        await last.getByRole("combobox", { name: "Look suivant", exact: true }).selectOption("");
        await expect(last.getByRole("spinbutton", { name: "Après", exact: true })).toHaveCount(0);
        await last.getByRole("button", { name: "Enregistrer", exact: true }).click();
        await expect(last).toHaveCount(0);
        expect(await desk<Record<string, unknown>>(page, "look.get", { id: first.id })).not.toHaveProperty("then");
        expect(errors).toEqual([]);
      } finally {
        await desk(page, "dashboard.delete", { id: dashboard.id });
        for (const look of [first, next]) await desk(page, "look.delete", { id: look.id, force: true });
      }
    });
  });
}
