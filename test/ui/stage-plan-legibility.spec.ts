import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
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

  // A stage and a marked zone beside it, as the big spec leaves them: the plan is then wider, the three fixtures not placed yet sit in a
  // row of 27 px between centres, and 44 px zones cannot all fit. The rule is exact: a zone is 44 px, cut back only on the side of a
  // neighbour whose body begins nearer than 22 px from the fixture's centre (StagePlan.tsx: it never sits over another body).
  const roomZones = [
    { id: "touch-zone-marque", name: "Marque", type: "stage", polygon: [[-3, 0], [-2, 0], [-2, 1], [-3, 1]], floorHeight: 0 },
    { id: "touch-zone-scene", name: "Scène", type: "stage", polygon: [[-4, 0], [4, 0], [4, 5], [-4, 5]], floorHeight: 0 },
  ];
  for (const [label, withZones] of [["on the default plan", false], ["on a plan with a stage and a marked zone", true]] as const) {
    test(`phone: every touch zone is 44 px, cut back only where a neighbour's body is nearer, ${label}`, async ({ browser }) => {
      const page = await phone(browser);
      try {
        if (withZones) for (const zone of roomZones) await command(page.request, "stage.zone.put", { zone });
        await command(page.request, "venue.fixture.put", { fixture: edge });
        await page.reload();
        await expect(page.locator("header.top")).toBeVisible();
        await openPage(page, "Lieu", true);
        await page.locator("#venue-stage").scrollIntoViewIfNeeded();
        await expect(page.locator(".stage-plan g.fixture").first()).toBeVisible();
        const fixtures = await page.locator(".stage-plan g.fixture").evaluateAll((groups) =>
          groups.map((group) => {
            const body = group.querySelector(".bar-outline")!.getBoundingClientRect();
            const hit = group.querySelector(".fixture-hit")!.getBoundingClientRect();
            return { id: group.getAttribute("data-fixture")!, cx: body.x + body.width / 2, cy: body.y + body.height / 2, hw: body.width / 2, hh: body.height / 2, w: hit.width, h: hit.height };
          }),
        );
        expect(fixtures.length).toBeGreaterThan(1);
        for (const f of fixtures) {
          // the nearest the next body comes, seen from this centre: the half-side of the zone cannot be more
          const room = Math.min(...fixtures.filter((o) => o.id !== f.id).map((o) => Math.max(Math.abs(o.cx - f.cx) - o.hw, Math.abs(o.cy - f.cy) - o.hh)));
          const expected = Math.min(44, 2 * Math.max(room, 0));
          expect(f.w, `${f.id} width (room ${room.toFixed(1)})`).toBeGreaterThanOrEqual(expected - 0.7);
          expect(f.h, `${f.id} height`).toBeGreaterThanOrEqual(expected - 0.7);
          expect(f.w, `${f.id} width, not over a neighbour`).toBeLessThanOrEqual(expected + 0.7);
        }
        // and the fixture alone on its side of the plan has the whole 44 px
        const alone = fixtures.find((f) => f.id === edge.id)!;
        expect(Math.min(alone.w, alone.h)).toBeGreaterThanOrEqual(43.5);
      } finally {
        for (const { id } of roomZones) await command(page.request, "stage.zone.delete", { id, force: true }).catch(() => undefined);
        await dropEdge(page);
      }
    });
  }

  test("phone: the touch zones are 44 px from the first paint of the plan, not after a later measure", async ({ browser }) => {
    const page = await phone(browser);
    try {
      await command(page.request, "venue.fixture.put", { fixture: edge });
      await page.reload();
      await expect(page.locator("header.top")).toBeVisible();
      // read the zones in the very task that puts the plan in the page, before any observer of its size has answered
      await page.evaluate(() => {
        const first: { sizes: number[] } = { sizes: [] };
        (window as unknown as { __firstPaint: typeof first }).__firstPaint = first;
        const watch = new MutationObserver(() => {
          const hits = document.querySelectorAll<SVGGraphicsElement>(".stage-plan svg .fixture-hit");
          if (!hits.length) return;
          first.sizes = [...hits].map((hit) => Math.min(hit.getBoundingClientRect().width, hit.getBoundingClientRect().height));
          watch.disconnect();
        });
        watch.observe(document.body, { childList: true, subtree: true });
      });
      await openPage(page, "Lieu", true);
      await expect(page.locator(".stage-plan g.fixture").first()).toBeVisible();
      const sizes = await page.evaluate(() => (window as unknown as { __firstPaint: { sizes: number[] } }).__firstPaint.sizes);
      expect(sizes.length).toBeGreaterThan(0);
      // the fixture placed far from the others has its whole zone at once
      expect(Math.max(...sizes)).toBeGreaterThanOrEqual(43.5);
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

  test("phone: two close fixtures keep their own body, a neighbour's touch zone does not cover it", async ({ browser }) => {
    const page = await phone(browser);
    const near = [
      { id: "plan-near-a", name: "Proche A", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 321, position: { x: 0, y: 1, z: 3 } },
      { id: "plan-near-b", name: "Proche B", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 341, position: { x: 0.2, y: 1, z: 3 } },
    ];
    try {
      for (const fixture of near) await command(page.request, "venue.fixture.put", { fixture });
      await page.reload();
      await expect(page.locator("header.top")).toBeVisible();
      await openPage(page, "Lieu", true);
      await page.locator("#venue-stage").scrollIntoViewIfNeeded();
      for (const [index, { id }] of near.entries()) {
        const body = page.locator(`.stage-plan g.fixture[data-fixture="${id}"] .bar-outline`);
        await body.scrollIntoViewIfNeeded();
        // the centre of the body and its corner on the outer side (the inner one may lie under the neighbour's own body): what is under the finger there must be this fixture
        const owners = await body.evaluate((el, outerLeft) => {
          const box = el.getBoundingClientRect();
          const points: [number, number][] = [[box.left + box.width / 2, box.top + box.height / 2], outerLeft ? [box.left + 1, box.top + 1] : [box.right - 1, box.bottom - 1]];
          return points.map(([x, y]) => document.elementFromPoint(x, y)?.closest("g.fixture")?.getAttribute("data-fixture") ?? null);
        }, index === 0);
        expect(owners, `under ${id}'s body`).toEqual([id, id]);
      }
    } finally {
      for (const { id } of near) await command(page.request, "venue.fixture.delete", { id, force: true });
      await page.context().close();
    }
  });
});
