import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { SHEET_GUARD_MS } from "../../web/src/preview-first.js";
import { openPage } from "./nav.js";

/**
 * The Pan / Tilt MIDI window of a fixture's panel (page Lieu), over the stage plan: it holds the keys wherever the focus
 * is (the plan's keyboard modes, « Orienter » here, do not see them), and it asks before it loses a changed draft; a press
 * on the backdrop closes nothing. Nothing is saved: the tests only open the editor.
 */
const question = (page: Page) => page.getByRole("dialog", { name: "Abandonner les modifications de ce mapping ?" });

async function openAxisEditor(page: Page): Promise<Locator> {
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto("/#token=ui-test-token");
  await openPage(page, "Lieu");
  await page.locator('.stage-plan g.fixture[data-fixture="spot"]').press("Enter");
  // « Orienter »: the plan turns the chosen fixture with ← and →, and lets it go with Escape
  await page.getByRole("checkbox", { name: "Orienter" }).check();
  await page.locator(".fixture-panel").getByRole("button", { name: "Pan MIDI" }).click();
  const editor = page.getByRole("dialog", { name: "Lyre · Pan MIDI" });
  await expect(editor.getByLabel("Cible")).toHaveValue("spot");
  return editor;
}
const label = (editor: Locator) => editor.getByPlaceholder("facultatif");
const turns = (page: Page) => {
  const sent: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("venue.fixture.orient")) sent.push(r.url());
  });
  return sent;
};

test("an arrow on a button of the window does not turn the fixture of the plan under it", async ({ page }) => {
  const sent = turns(page);
  const editor = await openAxisEditor(page);
  await editor.getByRole("button", { name: "Apprendre" }).focus();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(400);
  expect(sent).toEqual([]);
  await expect(editor).toBeVisible();
});

test("a held Escape on a changed draft keeps the panel and the window; the question comes at the first press", async ({ page }) => {
  const editor = await openAxisEditor(page);
  await label(editor).fill("brouillon");
  // on a button, not in a field: the plan's keys do not skip it
  await editor.getByRole("button", { name: "Apprendre" }).focus();
  await page.keyboard.down("Escape");
  await expect(question(page)).toBeVisible();
  // the key repeating: the first repeat answers the question « no », the next reaches the page under the window
  await page.keyboard.down("Escape");
  await expect(question(page)).toBeHidden();
  await page.keyboard.down("Escape");
  await page.keyboard.down("Escape");
  await page.keyboard.up("Escape");
  await page.waitForTimeout(300);
  await expect(page.locator(".fixture-panel")).toBeVisible();
  await expect(editor).toBeVisible();
  await expect(label(editor)).toHaveValue("brouillon");
});

for (const way of ["Escape", "back", "Fermer"] as const) {
  test(`a changed draft, then ${way}: the question is asked`, async ({ page }) => {
    const editor = await openAxisEditor(page);
    await label(editor).fill("brouillon");
    if (way === "Escape") await page.keyboard.press("Escape");
    else if (way === "back") await page.goBack();
    else await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(question(page)).toBeVisible();
    await question(page).getByRole("button", { name: "Continuer l’édition" }).click();
    await expect(label(editor)).toHaveValue("brouillon");
  });
}

test("a press on the backdrop closes nothing, changed or not", async ({ page }) => {
  const editor = await openAxisEditor(page);
  await page.waitForTimeout(SHEET_GUARD_MS + 100);
  await page.locator(".modal-backdrop").click({ position: { x: 4, y: 4 } });
  await expect(editor).toBeVisible();
  await label(editor).fill("brouillon");
  await page.locator(".modal-backdrop").click({ position: { x: 4, y: 4 } });
  await expect(editor).toBeVisible();
  await expect(question(page)).toHaveCount(0);
});
