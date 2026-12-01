import { expect, test } from "@playwright/test";
import { command } from "./command.js";
import { openPage } from "./nav.js";
import { phone } from "./phone.js";

/**
 * The frame of the plan and the size of its names depended on each other: for some plans the two never settled, React stopped
 * the loop (error 185) and the Lieu page failed to load. The plan below is the one the canvas-editor specs found after the
 * big spec had run: the two bars placed beside the front of a 8 x 5 m stage, a small marked zone beside it, a head not placed
 * yet and a fixture with a very long name not placed either (the first two are put back as they were, the zones removed).
 */
const bar = (index: 0 | 1, position?: { x: number; y: number; z: number }) => ({
  id: `bar-${index}`, name: `Bar ${index}`, manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: index ? 16 : 1, ...(position ? { position } : {}),
});
const zones = [
  { id: "frame-loop-marque", name: "Marque", type: "stage", polygon: [[-3, 0], [-2, 0], [-2, 1], [-3, 1]], floorHeight: 0 },
  { id: "frame-loop-scene", name: "Scène", type: "stage", polygon: [[-4, 0], [4, 0], [4, 5], [-4, 5]], floorHeight: 0 },
];
const longName = "Projecteur au nom très long pour vérifier que le texte passe à la ligne à côté de la case";
const long = { id: "frame-loop-long", name: longName, color: "#ff8800", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 400 };

test.setTimeout(60_000);

for (const [device, touch] of [["phone", true], ["computer", false]] as const) {
  test(`${device}: the Lieu page loads with the plan left by the big spec (no render loop)`, async ({ browser }) => {
    const page = await phone(browser, { touch, ...(touch ? {} : { viewport: { width: 1280, height: 800 } }) });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      for (const zone of zones) await command(page.request, "stage.zone.put", { zone });
      await command(page.request, "venue.fixture.put", { fixture: bar(0, { x: 2, y: 0.3, z: 0.3 }) });
      await command(page.request, "venue.fixture.put", { fixture: bar(1, { x: -2, y: 0.3, z: 0.3 }) });
      await command(page.request, "venue.fixture.put", { fixture: long });
      await page.reload();
      await expect(page.locator("header.top")).toBeVisible();
      await openPage(page, "Lieu", true);
      await page.locator("#venue-stage").scrollIntoViewIfNeeded();
      await expect(page.locator(".stage-plan g.fixture").first()).toBeVisible();
      await page.waitForTimeout(1000);
      await expect(page.getByText("Cette page n'a pas pu se charger")).toHaveCount(0);
      expect(errors.filter((message) => /React error|Maximum update depth/.test(message))).toEqual([]);
    } finally {
      await command(page.request, "venue.fixture.delete", { id: long.id, force: true });
      for (const index of [0, 1] as const) await command(page.request, "venue.fixture.put", { fixture: bar(index) });
      for (const { id } of zones) await command(page.request, "stage.zone.delete", { id, force: true });
      await page.context().close();
    }
  });
}
