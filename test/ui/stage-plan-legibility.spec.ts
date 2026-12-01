import { expect, test, type Page } from "@playwright/test";
import { command } from "./command.js";
import { openPage } from "./nav.js";
import { phone } from "./phone.js";

/**
 * The stage plan (Lieu) as the audit read it: names readable on screen, an unlit fixture still drawn, a 44 px touch
 * zone on a phone, the « Orienter » and « Dessiner une zone » switches apart, and the error of a menu that does
 * nothing when clicked not shown as clickable. UI_SHOTS_DIR: also writes screenshots there.
 */
const READABLE_PX = 10;
const BACKGROUND = "#12141a"; // the plan's own background (styles.css, .stage-plan svg)

/** A fixture with a long name at the edge of the plan: its name needs room past the stage, which widens the drawing's frame and shrinks everything in it. */
const edge = { id: "plan-edge-fixture", name: "Projecteur du bord de scène", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 301, position: { x: -7, y: 3, z: 3 } };

async function planPage(browser: Parameters<typeof phone>[0], options: Parameters<typeof phone>[1]): Promise<Page> {
  const page = await phone(browser, options);
  await command(page.request, "venue.fixture.put", { fixture: edge });
  await page.reload();
  await expect(page.locator("header.top")).toBeVisible();
  await openPage(page, "Lieu", true);
  await page.locator("#venue-stage").scrollIntoViewIfNeeded();
  await expect(page.locator(".stage-plan g.fixture").first()).toBeVisible();
  return page;
}

async function dropEdge(page: Page): Promise<void> {
  await command(page.request, "venue.fixture.delete", { id: edge.id, force: true });
  await page.context().close();
}


const luminance = (hex: string): number => {
  const channel = (i: number) => {
    const v = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
};
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

test.describe("stage plan", () => {
  for (const [device, options] of [["computer", { viewport: { width: 1280, height: 800 }, touch: false }], ["phone", {}]] as const) {
    test(`${device}: a fixture name is at least ${READABLE_PX} px on screen`, async ({ browser }) => {
      const page = await planPage(browser, options);
      try {
        const sizes = await page.locator(".stage-plan svg text.fixture-name").evaluateAll((texts: SVGTextElement[]) =>
          texts.map((text) => {
            const svg = text.ownerSVGElement!;
            return parseFloat(getComputedStyle(text).fontSize) * svg.getScreenCTM()!.a;
          }),
        );
        expect(sizes.length).toBeGreaterThan(0);
        for (const size of sizes) expect(size).toBeGreaterThanOrEqual(READABLE_PX - 0.05);
        if (process.env.UI_SHOTS_DIR) await page.locator(".stage-plan").first().screenshot({ path: `${process.env.UI_SHOTS_DIR}/${process.env.UI_SHOTS_PREFIX ?? "I"}-plan-${device}.png` });
      } finally { await dropEdge(page); }
    });
  }

  test("an unlit fixture keeps a contour visible on the dark plan", async ({ browser }) => {
    const page = await planPage(browser, { viewport: { width: 1280, height: 800 }, touch: false });
    try {
      const outline = await page.locator(".stage-plan g.fixture:not(.absent) .bar-outline").first().evaluate((el) => {
        const style = getComputedStyle(el);
        const svg = (el as SVGGraphicsElement).ownerSVGElement!;
        return { stroke: style.stroke, onScreenWidth: parseFloat(style.strokeWidth) * (style.vectorEffect === "non-scaling-stroke" ? 1 : svg.getScreenCTM()!.a) };
      });
      const [r, g, b] = outline.stroke.match(/\d+/g)!.map(Number) as [number, number, number];
      const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
      expect(contrast(hex, BACKGROUND), `contour ${hex}`).toBeGreaterThanOrEqual(3);
      expect(outline.onScreenWidth).toBeGreaterThanOrEqual(1);
    } finally { await dropEdge(page); }
  });

  test("phone: every fixture has a 44 px touch zone", async ({ browser }) => {
    const page = await planPage(browser, {});
    try {
      const zones = await page.locator(".stage-plan g.fixture").evaluateAll((groups) =>
        groups.map((group) => {
          const hit = group.querySelector<SVGGraphicsElement>(".fixture-hit");
          const box = hit?.getBoundingClientRect();
          return { name: group.getAttribute("aria-label"), w: box?.width ?? 0, h: box?.height ?? 0 };
        }),
      );
      expect(zones.length).toBeGreaterThan(0);
      for (const zone of zones) {
        expect(zone.w, `${zone.name} width`).toBeGreaterThanOrEqual(43.5);
        expect(zone.h, `${zone.name} height`).toBeGreaterThanOrEqual(43.5);
      }
    } finally { await dropEdge(page); }
  });

  test("phone: « Orienter » is not stuck to « Dessiner une zone »", async ({ browser }) => {
    const page = await planPage(browser, {});
    try {
      const draw = page.locator("label", { hasText: "Dessiner une zone" }).first();
      const orient = page.locator("label", { hasText: /^\s*Orienter\s*$/ }).first();
      await expect(draw).toBeVisible();
      await expect(orient).toBeVisible();
      const [a, b] = [(await draw.boundingBox())!, (await orient.boundingBox())!];
      const gapX = Math.max(a.x - (b.x + b.width), b.x - (a.x + a.width));
      const gapY = Math.max(a.y - (b.y + b.height), b.y - (a.y + a.height));
      expect(Math.max(gapX, gapY), `gap ${gapX.toFixed(1)} x ${gapY.toFixed(1)}`).toBeGreaterThanOrEqual(6);
      if (process.env.UI_SHOTS_DIR) await page.locator(".stage-plan").first().screenshot({ path: `${process.env.UI_SHOTS_DIR}/${process.env.UI_SHOTS_PREFIX ?? "I"}-switches-phone.png` });
    } finally { await dropEdge(page); }
  });

  test("the error line of the fixture menu, nested or not, does not look clickable", async ({ browser }) => {
    const page = await planPage(browser, { viewport: { width: 1280, height: 800 }, touch: false });
    try {
      await page.locator(".stage-plan g.fixture").first().click({ button: "right", force: true });
      const menu = page.getByRole("dialog").first();
      await expect(menu).toBeVisible();
      // an error in a nested block, as the zone menu's (inside its form), and one directly in the menu
      const cursors = await menu.evaluate((box) => {
        const nested = document.createElement("p");
        nested.className = "error";
        nested.textContent = "x";
        const inner = box.querySelector("div, form, fieldset") ?? box;
        inner.append(nested);
        const direct = document.createElement("p");
        direct.className = "error";
        direct.textContent = "y";
        box.append(direct);
        return [getComputedStyle(nested).cursor, getComputedStyle(direct).cursor];
      });
      expect(cursors).toEqual(["default", "default"]);
    } finally { await dropEdge(page); }
  });
});
