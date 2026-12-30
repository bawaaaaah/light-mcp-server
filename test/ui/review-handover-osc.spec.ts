import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { command } from "./command.js";
import { onDialog } from "./dialogs.js";
import { loginWithPin, openPage } from "./nav.js";

/** The screens added by the review fixes (T59 hand-over, OSC rights): everything made here is removed at the end. */
const run = <T = unknown>(page: Page, name: string, data: unknown = {}) => command<T>(page.request, name, data);
const look = (id: string, name: string, more: object = {}) => ({ id, name, canvas: "qlc", technique: { kind: "plat", color: "#739cf7" }, ...more });
const ids = async (page: Page) => (await run<{ id: string }[]>(page, "look.list")).map((l) => l.id);
const open = async (page: Page, name: string) => {
  await loginWithPin(page, "9999");
  await openPage(page, name);
};
const clean = async (page: Page) => {
  await run(page, "look.stop.all").catch(() => undefined);
  for (const id of ["rv-parent", "rv-next", "rv-child", "rv-first"]) if ((await ids(page)).includes(id)) await run(page, "look.delete", { id, force: true });
};

test("a hand-over says on screen the sub-look it had to leave out", async ({ page }) => {
  await open(page, "Show");
  try {
    await run(page, "look.put", { look: look("rv-child", "Enfant relu") });
    await run(page, "look.put", { look: look("rv-next", "Suivant relu", { subLooks: [{ look: "rv-child" }] }) });
    await run(page, "look.put", { look: look("rv-first", "Premier relu", { then: { look: "rv-next", after: { seconds: 1.5 } } }) });
    await run(page, "look.go", { id: "rv-first" });
    await run(page, "look.delete", { id: "rv-child", force: true });
      await expect(page.getByText(/rv-child/).first()).toBeVisible({ timeout: 8000 });
  } finally {
    await clean(page);
  }
});

test("restoring a deleted look offers the deleted look it hands over to", async ({ page }) => {
  await open(page, "Show");
  const stop = onDialog(page, (d) => d.accept());
  try {
    await run(page, "look.put", { look: look("rv-next", "Suivant relu") });
    await run(page, "look.put", { look: look("rv-parent", "Parent relu", { then: { look: "rv-next", after: { seconds: 60 } } }) });
    await run(page, "look.delete", { id: "rv-parent" });
    await run(page, "look.delete", { id: "rv-next" });
    const deleted = page.locator("details.recently-deleted");
    await deleted.locator("summary").click();
    await deleted.locator("li", { hasText: "Parent relu" }).getByRole("button", { name: "Restaurer" }).click();
    await expect.poll(async () => (await ids(page)).filter((id) => id.startsWith("rv-")).sort()).toEqual(["rv-next", "rv-parent"]);
  } finally {
    await stop();
    await clean(page);
  }
});

test("the OSC rights are saved with an exception, and only an administrator sees them", async ({ page }) => {
  await open(page, "OSC");
  const panel = page.locator("section.osc-access");
  try {
    await panel.getByRole("combobox", { name: "Tout le monde" }).selectOption("none");
    await panel.getByRole("button", { name: "Ajouter une exception" }).click();
    await panel.getByRole("textbox", { name: "Adresse IP ou plage" }).fill("192.0.2.10");
    await panel.getByRole("button", { name: "Enregistrer" }).click();
    await expect(panel).toContainText("✔ Enregistré");
    expect(await run(page, "osc.access.get")).toEqual({ level: "none", peers: [{ address: "192.0.2.10", level: "all" }] });
  } finally {
    await run(page, "osc.access.set", { level: "play", peers: [] });
  }
  await page.evaluate(() => sessionStorage.clear());
  await loginWithPin(page);
  await openPage(page, "OSC");
  await expect(page.locator(".osc")).toBeVisible();
  await expect(panel).toHaveCount(0);
});
