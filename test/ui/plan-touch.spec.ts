import { expect, test } from "./fixtures.js";
import { command } from "./command.js";
import { openPage } from "./nav.js";
import { phone } from "./phone.js";

/**
 * The stage plan under a finger, in the two places where its size or its zones are not the plain ones:
 * the Live's pinned stage (the page caps its height at 42vh, so the width alone does not give the scale), and the
 * quick placement of the survey (a transparent circle once caught the drag of the fixture next to it).
 */
const READABLE_PX = 10;
const near = [
  { id: "touch-near-a", name: "Tactile A", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 361, position: { x: 0, y: 1, z: 3 } },
  { id: "touch-near-b", name: "Tactile B", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 381, position: { x: 0.45, y: 1, z: 3 } },
];

test("the Live's pinned stage on a landscape tablet keeps its names readable and its touch zones at 44 px", async ({ browser }) => {
  const page = await phone(browser, { viewport: { width: 1180, height: 820 } });
  // a deep stage: the drawing is taller than wide, so the page's cap on its height (not its width) sets the scale
  const deep = { id: "touch-deep-stage", name: "Scène profonde", type: "stage", polygon: [[-2, 0], [2, 0], [2, 6], [-2, 6]], floorHeight: 0 };
  try {
    await command(page.request, "stage.zone.put", { zone: deep });
    await page.reload();
    await expect(page.locator("header.top")).toBeVisible();
    await openPage(page, "Live", true);
    await page.getByRole("button", { name: "Plan de scène", exact: true }).click();
    const pin = page.getByRole("button", { name: "Épingler la scène" });
    await pin.click();
    await expect(pin).toHaveAttribute("aria-pressed", "true");
    const plan = page.locator(".live-stage-panel .stage-plan svg");
    await expect(plan).toBeVisible();
    const box = (await plan.boundingBox())!;
    expect(box.height, "the stage is capped, not the whole window").toBeLessThanOrEqual(820 * 0.42 + 1);
    const measure = () => plan.evaluate((svg) => {
      const scale = (svg as SVGSVGElement).getScreenCTM()!.a;
      return {
        names: [...svg.querySelectorAll<SVGTextElement>("text.fixture-name")].map((text) => parseFloat(getComputedStyle(text).fontSize) * scale),
        hits: [...svg.querySelectorAll<SVGGraphicsElement>(".fixture-hit")].map((hit) => Math.min(hit.getBoundingClientRect().width, hit.getBoundingClientRect().height)),
      };
    });
    // the drawing takes the pinned cap into account from its resize observer, a frame after the button says pressed
    await expect.poll(async () => Math.min(...(await measure()).names), { message: "the names' size under the pinned cap" }).toBeGreaterThanOrEqual(READABLE_PX - 0.05);
    const measured = await measure();
    expect(measured.names.length).toBeGreaterThan(0);
    for (const size of measured.names) expect(size).toBeGreaterThanOrEqual(READABLE_PX - 0.05);
    expect(measured.hits.length).toBeGreaterThan(0);
    // a fixture with a neighbour close by has a smaller zone (never over the neighbour's body); one of them has the full 44 px
    expect(Math.max(...measured.hits)).toBeGreaterThanOrEqual(43.5);
  } finally {
    await command(page.request, "stage.zone.delete", { id: deep.id, force: true });
    await page.context().close();
  }
});

test("a plan with long names at both edges of a deep stage settles: the page does not fail to load", async ({ browser }) => {
  const page = await phone(browser);
  const long = "Projecteur au nom très long pour vérifier que le cadre du plan se stabilise et ne boucle pas";
  const spots = [[-9, 1], [9, 15], [-9, 15], [9, 1], [0, 8], [-4, 3], [5, 12], [-7, 9], [7, 5], [0, 16], [-9, 8], [9, 8]];
  const wide = spots.map(([x, y], i) => ({ id: `touch-wide-${i}`, name: `${long} ${i}`, manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 100 + i * 20, position: { x: x!, y: y!, z: 3 } }));
  const deep = { id: "touch-wide-stage", name: "Scène très profonde", type: "stage", polygon: [[-9, 0], [9, 0], [9, 16], [-9, 16]], floorHeight: 0 };
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await command(page.request, "stage.zone.put", { zone: deep });
    for (const fixture of wide) await command(page.request, "venue.fixture.put", { fixture });
    await page.reload();
    await expect(page.locator("header.top")).toBeVisible();
    await openPage(page, "Lieu", true);
    await page.locator("#venue-stage").scrollIntoViewIfNeeded();
    await expect(page.locator(".stage-plan g.fixture").first()).toBeVisible();
    await page.waitForTimeout(1500);
    await expect(page.getByText("Cette page n'a pas pu se charger")).toHaveCount(0);
    expect(errors.filter((message) => /React error|Maximum update depth/.test(message))).toEqual([]); // WebKit also reports the requests cut by the reload: not what is checked
  } finally {
    for (const { id } of wide) await command(page.request, "venue.fixture.delete", { id, force: true });
    await command(page.request, "stage.zone.delete", { id: deep.id, force: true });
    await page.context().close();
  }
});

test("quick placement on a phone: dragging a fixture from its body moves that fixture, not its neighbour", async ({ browser }) => {
  const page = await phone(browser);
  // a deep stage shrinks the drawing, so the bodies are small and a 18 px circle around one reaches the next
  const deep = { id: "touch-quick-stage", name: "Scène longue", type: "stage", polygon: [[-4, 0], [4, 0], [4, 16], [-4, 16]], floorHeight: 0 };
  try {
    await command(page.request, "stage.zone.put", { zone: deep });
    for (const fixture of near) await command(page.request, "venue.fixture.put", { fixture });
    await page.reload();
    await expect(page.locator("header.top")).toBeVisible();
    await openPage(page, "Lieu", true);
    const survey = page.locator(".survey-box");
    await survey.locator("summary").first().click();
    await survey.getByRole("button", { name: "Installation rapide (sans mètre)" }).click();
    for (const { name } of near) await survey.getByRole("checkbox", { name, exact: true }).check();
    const placement = survey.getByRole("region", { name: "Poser les lyres à l’œil" });
    const bodyOf = (id: string) => placement.locator(`g[data-fixture="${id}"] .bar-outline`);
    const centre = async (id: string) => {
      const box = (await bodyOf(id).boundingBox())!;
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    await bodyOf(near[0]!.id).scrollIntoViewIfNeeded();
    const from = await centre(near[0]!.id);
    const secondBefore = await centre(near[1]!.id);
    // what is under the finger on the first body is the first fixture: the neighbour's circle must not sit over it
    expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("g.fixture")?.getAttribute("data-fixture"), from)).toBe(near[0]!.id);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x - 20, from.y - 40, { steps: 6 });
    await page.mouse.up();
    // the frame refits after a move, so every fixture may shift on screen: what counts is the first one relative to the second
    // (dragged left and up by the finger, the first one ends left of and above the second one, further than it was)
    const firstAfter = await centre(near[0]!.id);
    const secondAfter = await centre(near[1]!.id);
    expect(firstAfter.x - secondAfter.x, "the first fixture went left of its neighbour").toBeLessThan(from.x - secondBefore.x - 5);
    expect(firstAfter.y - secondAfter.y, "the first fixture went above its neighbour").toBeLessThan(from.y - secondBefore.y - 5);
  } finally {
    for (const { id } of near) await command(page.request, "venue.fixture.delete", { id, force: true });
    await command(page.request, "stage.zone.delete", { id: deep.id, force: true });
    await page.context().close();
  }
});
