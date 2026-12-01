import { expect, test, type Locator, type Page } from "@playwright/test";
import { command } from "./command.js";
import { openPage } from "./nav.js";
import { phone } from "./phone.js";

/** A checkbox with a long text keeps the text beside the box on a phone, in the page's own colour (MIDI, Import, canvas editor). */
test.use({ trace: "off", screenshot: "off" });
test.setTimeout(60_000);

/** The label's text must start on the box's line (its centre inside the first line of the text), right of the box, in the colour of the page. */
async function besideItsBox(page: Page, label: Locator): Promise<void> {
  await expect(label).toBeVisible();
  const box = (await label.locator("input[type=checkbox]").boundingBox())!;
  const text = await label.evaluate((el) => {
    const r = document.createRange();
    r.selectNodeContents(el.querySelector(":scope > span:last-of-type") ?? el.lastChild!);
    const first = r.getClientRects()[0]!;
    const holder = el.querySelector(":scope > span:last-of-type") ?? el;
    return { top: first.top, bottom: first.bottom, left: first.left, colour: getComputedStyle(holder).color, page: getComputedStyle(document.body).color };
  });
  const centre = box.y + box.height / 2;
  expect(centre).toBeGreaterThanOrEqual(text.top);
  expect(centre).toBeLessThanOrEqual(text.bottom);
  expect(text.left).toBeGreaterThanOrEqual(box.x + box.width - 1); // beside the box, not under it
  expect(text.colour).toBe(text.page); // not the grey of label.inline
}

test("375 px: MIDI's « MIDI de ce navigateur » text stays beside its checkbox", async ({ browser }) => {
  const page = await phone(browser);
  await openPage(page, "MIDI", true);
  await besideItsBox(page, page.locator("label").filter({ hasText: /MIDI de ce navigateur/ }).first());
  await page.context().close();
});

test("375 px: Import's « Mesurer aussi la cadence » text stays beside its checkbox", async ({ browser }) => {
  const page = await phone(browser);
  await openPage(page, "Import", true);
  await besideItsBox(page, page.locator("label").filter({ hasText: /Mesurer aussi la cadence/ }).first());
  await page.context().close();
});

test("375 px: the canvas editor's fixture with a long name stays beside its checkbox", async ({ browser }) => {
  const page = await phone(browser);
  const longName = "Projecteur au nom très long pour vérifier que le texte passe à la ligne à côté de la case";
  const canvas = { id: "long-name-canvas", name: "Canevas du nom long", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] };
  const fixture = { id: "long-name-fixture", name: longName, manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 400 };
  try {
    await command(page.request, "venue.fixture.put", { fixture });
    await command(page.request, "venue.canvas.put", { canvas, force: true });
    await openPage(page, "Lieu");
    await page.getByRole("button", { name: `Éditer ${canvas.name}` }).click();
    const dialog = page.getByRole("dialog", { name: new RegExp(`Éditer le canevas · ${canvas.name}`) });
    await dialog.getByText("Ajouter des projecteurs", { exact: true }).click();
    const label = dialog.locator(".canvas-add-list label").filter({ hasText: longName });
    await label.scrollIntoViewIfNeeded();
    expect((await label.boundingBox())!.height).toBeGreaterThan(30); // the name does wrap at this width
    await besideItsBox(page, label);
  } finally {
    // each removal is tried on its own: a setup that failed halfway must show its own error, not this one
    for (const [name, data] of [["venue.canvas.delete", { id: canvas.id, force: true }], ["venue.fixture.delete", { id: fixture.id }]] as const) await command(page.request, name, data).catch(() => undefined);
    await page.context().close();
  }
});
