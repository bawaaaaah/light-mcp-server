import type { Locator } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { command } from "./command.js";
import { openPage } from "./nav.js";
import { phone } from "./phone.js";

/**
 * A checkbox with a long text keeps the text beside the box, in the page's own colour (MIDI, Import, canvas editor),
 * under a finger (44 px box) and under a mouse (small box): the box's centre falls on the first line of the text.
 */
test.use({ trace: "off", screenshot: "off" });
test.setTimeout(60_000);

type Measure = { lines: number; top: number; bottom: number; left: number; colour: string; page: string; box: { x: number; y: number; width: number; height: number } };

/** The first text of the label, measured on its own text node: its line boxes, and the colour it is drawn in; and the box, in the same synchronous turn so that both come from one layout. */
async function textOf(label: Locator): Promise<Measure> {
  return label.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node: Node | null = walker.nextNode();
    while (node && !node.textContent?.trim()) node = walker.nextNode();
    const range = document.createRange();
    range.selectNodeContents(node!);
    const rects = [...range.getClientRects()];
    const { x, y, width, height } = el.querySelector("input[type=checkbox]")!.getBoundingClientRect();
    return { lines: rects.length, top: rects[0]!.top, bottom: rects[0]!.bottom, left: rects[0]!.left, colour: getComputedStyle(node!.parentElement!).color, page: getComputedStyle(document.body).color, box: { x, y, width, height } };
  });
}

/**
 * The box's centre inside the text's first line, the text right of the box, in the colour of the page. The page may still be
 * laying out (data arriving above the label moves it down), and a box and a text read in two calls can come from two layouts:
 * both are read in one turn and the checks are retried until the layout holds still, so a real defect still fails after the timeout.
 */
async function besideItsBox(label: Locator): Promise<Measure> {
  await expect(label).toBeVisible();
  let text!: Measure;
  await expect(async () => {
    text = await textOf(label);
    const { box } = text;
    const centre = box.y + box.height / 2;
    expect(centre).toBeGreaterThanOrEqual(text.top);
    expect(centre).toBeLessThanOrEqual(text.bottom);
    expect(text.left).toBeGreaterThanOrEqual(box.x + box.width - 1); // beside the box, not under it
    expect(text.colour).toBe(text.page); // not the grey of label.inline
  }).toPass({ timeout: 5_000 });
  return text;
}

const modes = [
  ["touch", true],
  ["mouse", false],
] as const;

test("375 px: MIDI's « MIDI de ce navigateur » text stays beside its checkbox", async ({ browser }) => {
  const page = await phone(browser);
  await openPage(page, "MIDI", true);
  await besideItsBox(page.locator("label").filter({ hasText: /MIDI de ce navigateur/ }).first());
  await page.context().close();
});

for (const [mode, touch] of modes) {
  test(`375 px, ${mode}: Import's « Mesurer aussi la cadence » text stays beside its checkbox`, async ({ browser }) => {
    const page = await phone(browser, { touch });
    await openPage(page, "Import", true);
    await besideItsBox(page.locator("label").filter({ hasText: /Mesurer aussi la cadence/ }).first());
    await page.context().close();
  });

  test(`375 px, ${mode}: the canvas editor's fixture with a long name wraps beside its checkbox, its colour dot round and centred`, async ({ browser }) => {
    const page = await phone(browser, { touch });
    const longName = "Projecteur au nom très long pour vérifier que le texte passe à la ligne à côté de la case";
    const canvas = { id: "long-name-canvas", name: "Canevas du nom long", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] };
    const fixture = { id: "long-name-fixture", name: longName, color: "#ff8800", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 400 };
    let failure: { error: unknown } | undefined;
    try {
      await command(page.request, "venue.fixture.put", { fixture });
      await command(page.request, "venue.canvas.put", { canvas, force: true });
      await openPage(page, "Lieu");
      await page.getByRole("button", { name: `Éditer ${canvas.name}` }).click();
      const dialog = page.getByRole("dialog", { name: new RegExp(`Éditer le canevas · ${canvas.name}`) });
      await dialog.getByText("Ajouter des projecteurs", { exact: true }).click();
      const label = dialog.locator(".canvas-add-list label").filter({ hasText: longName });
      await label.scrollIntoViewIfNeeded();
      const text = await besideItsBox(label);
      expect(text.lines).toBeGreaterThan(1); // the name does wrap at this width
      // the colour dot is a circle (square box), on the first line of the text
      const dot = (await label.locator(".swatch-dot").boundingBox())!;
      expect(Math.abs(dot.width - dot.height)).toBeLessThanOrEqual(0.5);
      expect(dot.y + dot.height / 2).toBeGreaterThanOrEqual(text.top);
      expect(dot.y + dot.height / 2).toBeLessThanOrEqual(text.bottom);
    } catch (error) {
      failure = { error };
    }
    // both removals are tried and the window is closed whatever happened; a failed removal fails the test, after the first error if there was one
    const leftover: string[] = [];
    for (const [name, data] of [["venue.canvas.delete", { id: canvas.id, force: true }], ["venue.fixture.delete", { id: fixture.id }]] as const) {
      await command(page.request, name, data).catch((error: Error) => void leftover.push(error.message));
    }
    await page.context().close();
    if (failure) throw failure.error;
    expect(leftover, "the test's own data is removed").toEqual([]);
  });
}
