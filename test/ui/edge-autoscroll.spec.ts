import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";

/**
 * Edge autoscroll while dragging (docs/specs/ui-dashboards.md, « Défilement près des bords »): a widget held near the
 * bottom of the window scrolls the page, the pointer still, and is dropped at the very bottom; the squares of a canvas
 * scroll their strip the same way. Without nearing an edge nothing scrolls, and a drag in the XY pad never scrolls.
 * Each test makes its own dashboard or canvas and removes it in a `finally` (one shared server).
 */

async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}

async function api<T = unknown>(page: Page, name: string, args: unknown = {}): Promise<T> {
  return page.evaluate(
    async ([n, a]) => {
      const res = await fetch(`/api/plugins/light/commands/${n}`, { method: "POST", headers: { authorization: `Bearer ${sessionStorage.getItem("token")}`, "content-type": "application/json" }, body: JSON.stringify(a) });
      const body = (await res.json()) as { result?: unknown; error?: unknown };
      if (!res.ok) throw new Error(`${n}: ${JSON.stringify(body.error ?? body)}`);
      return body.result;
    },
    [name, args] as const,
  ) as Promise<T>;
}

type W = { id: string; kind: string; label?: string; x: number; y: number; w: number; h: number };
const DASH = "autoscroll-dash";
/** The lowest row taken by the others. */
const BOTTOM = 40;
/** A widget held « tout en bas » reaches at most 8 empty rows under the others (EMPTY_ROWS_BELOW). */
const FLOOR = BOTTOM + 8;

/** A dashboard much taller than the window: the widget to move at the top, the others down to row BOTTOM. */
async function tallDashboard(page: Page, extra: W[] = []): Promise<void> {
  const widgets: W[] = [{ id: "grab", kind: "label", label: "Attrape-moi", x: 0, y: 0, w: 3, h: 1 }, { id: "floor", kind: "label", label: "Plancher", x: 6, y: BOTTOM - 1, w: 3, h: 1 }, ...extra];
  await api(page, "dashboard.put", { dashboard: { id: DASH, name: "Défilement auto", columns: 12, widgets } });
  await page.reload();
  await page.locator(".dash-top .bar .tab", { hasText: "Défilement auto" }).click();
}

async function editLayout(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  await expect(page.locator(".dgrid.editing")).toBeVisible();
}

const scrollY = (page: Page) => page.evaluate(() => window.scrollY);
/** Resolves, with where the page is, once it has not scrolled for 20 frames in a row: a running scroll never settles. */
const settled = (page: Page) =>
  page.evaluate(() => new Promise<number>((done) => {
    let last = window.scrollY;
    let still = 0;
    const f = () => {
      if (window.scrollY === last) still++;
      else [still, last] = [0, window.scrollY];
      if (still >= 20) done(last);
      else requestAnimationFrame(f);
    };
    requestAnimationFrame(f);
  }));
/** How fast the page scrolls now (px/s), measured frame by frame in the page over `ms`. */
const speedOver = (page: Page, ms: number) =>
  page.evaluate((span) => new Promise<number>((done) => {
    const t0 = performance.now();
    const y0 = window.scrollY;
    const f = () => (performance.now() - t0 < span ? requestAnimationFrame(f) : done(((window.scrollY - y0) / (performance.now() - t0)) * 1000));
    requestAnimationFrame(f);
  }), ms);
const saved = async (page: Page, id: string) => (await api<{ id: string; widgets: W[] }[]>(page, "dashboard.list")).find((d) => d.id === DASH)?.widgets.find((w) => w.id === id);
const savedY = async (page: Page, id: string) => (await saved(page, id))?.y;

async function saveLayout(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.locator(".dgrid.editing")).toHaveCount(0);
}

test.describe("edge autoscroll", () => {
  test.afterEach(async ({ page }) => {
    await api(page, "dashboard.delete", { id: DASH }).catch(() => undefined);
  });

  test("a widget held near the bottom edge scrolls the page, follows the still mouse, and drops at the very bottom", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const grab = page.locator(".dgrid .cell", { hasText: "Attrape-moi" });
    const box = (await grab.boundingBox())!;
    const start = await scrollY(page);
    const x = box.x + box.width / 2;
    await page.mouse.move(x, box.y + box.height / 2);
    await page.mouse.down();
    const vh = 640;
    await page.mouse.move(x, vh - 4, { steps: 12 }); // in the bottom zone, then the mouse stays still
    // on its way, the widget is placed again under the still mouse: measured in the page, at once. By whole rows, and
    // a frame or two behind a scroll of more than a pixel per millisecond: within 150 px, twice (without being placed
    // again, it would be left behind by the whole scroll)
    const gap = () => grab.evaluate((el, y) => {
      const r = el.getBoundingClientRect();
      return y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    }, vh - 4);
    await expect.poll(() => scrollY(page), { message: "the page scrolls under the still mouse" }).toBeGreaterThan(start + 150);
    expect(await gap(), "the widget stays under the mouse").toBeLessThan(150);
    // never faster than the top speed (1400 px/s; with room for the timing): the browser's scroll anchoring, following
    // the widget it anchors on, once made it ten times as fast
    const v = await speedOver(page, 300);
    expect(v, "px/s").toBeGreaterThan(500);
    expect(v, "px/s").toBeLessThan(1600);
    expect(await gap(), "the widget stays under the mouse").toBeLessThan(150);
    await settled(page); // held long enough to reach the bottom: the page stops there
    // ...with the widget, not 8 rows past it: still under the mouse, and in view under the pinned tools
    expect(await gap(), "the widget stays under the mouse at the bottom").toBeLessThan(150);
    const covered = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop));
    expect((await grab.boundingBox())!.y, "the widget shows under the pinned tools").toBeGreaterThan(covered);
    await expect(grab).toBeInViewport(); // at the bottom: 8 rows under the others, in view
    await page.mouse.up();
    await saveLayout(page);
    // the pointer alone travelled less than 10 rows: the rest is the scrolling
    expect(await savedY(page, "grab")).toBe(FLOOR);
  });

  test("a widget held up just under the pinned edit tools scrolls the page back up (the top zone starts under them)", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 900 }); // the pinned tools are not capped yet: they grow
    await login(page);
    await tallDashboard(page, [{ id: "low", kind: "label", label: "Remonte-moi", x: 0, y: 30, w: 3, h: 1 }]);
    await editLayout(page);
    const low = page.locator(".dgrid .cell", { hasText: "Remonte-moi" });
    await low.scrollIntoViewIfNeeded();
    expect(await scrollY(page), "scrolled down to it").toBeGreaterThan(500);
    const before = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop));
    const box = (await low.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    // the widget, not chosen before, is now: its panel opens in the pinned tools, which grow
    await expect.poll(() => page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop)), { message: "the pinned tools grew" }).toBeGreaterThan(before + 20);
    const start = await settled(page);
    // the bottom of what sticks at the top (header, Live bar, pinned tools), read after the press: what the page leaves out
    const covered = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop));
    // 8 px under the pinned tools: in the top zone, yet over the grid, never over the tools
    await page.mouse.move(box.x + box.width / 2, covered + 8, { steps: 12 });
    await expect.poll(() => scrollY(page), { message: "the page scrolls back up" }).toBeLessThan(start - 300);
    await page.mouse.up();
  });

  test("Escape during the scroll calls the drag off: the widget goes back where it was, the scroll stops", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const grab = page.locator(".dgrid .cell", { hasText: "Attrape-moi" });
    const box = (await grab.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, 636, { steps: 12 });
    const start = await scrollY(page);
    await expect.poll(() => scrollY(page), { message: "it scrolls" }).toBeGreaterThan(start + 300);
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-edge-autoscroll][role=status]"), "said to a screen reader").toHaveText("Glisser annulé.");
    const rowOf = () => grab.evaluate((el) => (el as HTMLElement).style.gridRow);
    await expect.poll(rowOf, { message: "back on the first row" }).toMatch(/^1 \//);
    const stopped = await scrollY(page);
    await page.mouse.move(box.x + box.width / 2, 637); // still held at the edge: nothing more
    expect((await settled(page)) - stopped, "the scroll stopped").toBeLessThan(60);
    expect(await settled(page), "and stays stopped").toBe(await scrollY(page));
    await page.mouse.up();
    expect(await rowOf(), "the release drops nothing").toMatch(/^1 \//);
    await saveLayout(page);
    expect(await saved(page, "grab")).toMatchObject({ x: 0, y: 0 });
  });

  test("a drag called off leaves undo and redo as they were; ⌘Z during a drag undoes only that drag", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const grab = page.locator(".dgrid .cell", { hasText: "Attrape-moi" });
    const undo = page.getByRole("button", { name: "Défaire", exact: true });
    const redo = page.getByRole("button", { name: "Rétablir", exact: true });
    const colOf = () => grab.evaluate((el) => (el as HTMLElement).style.gridColumn);
    const rowOf = () => grab.evaluate((el) => (el as HTMLElement).style.gridRow);
    const press = async () => {
      const at = (await grab.boundingBox())!;
      await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
      await page.mouse.down();
      return at;
    };
    // one drop: one step to undo, then undone: one step to redo
    let box = await press();
    await page.mouse.move(box.x + box.width / 2 + 250, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    const moved = await colOf();
    await expect(undo).toBeEnabled();
    await undo.click();
    await expect(redo).toBeEnabled();
    await expect(undo).toBeDisabled();
    const home = await colOf();
    expect(home).not.toBe(moved);
    // a drag down to the edge, called off by Escape: back home, redo still there, no step to undo gained
    box = await press();
    await page.mouse.move(box.x + box.width / 2, 636, { steps: 12 });
    await expect.poll(() => scrollY(page), { message: "it scrolls" }).toBeGreaterThan(200);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect.poll(rowOf).toMatch(/^1 \//);
    expect(await colOf()).toBe(home);
    await expect(redo, "redo kept").toBeEnabled();
    await expect(undo, "no step gained").toBeDisabled();
    // redone (one step to undo), then ⌘Z during a drag: that drag goes back, the step before it stays
    await page.evaluate(() => scrollTo(0, 0));
    await redo.click();
    await expect.poll(colOf).toBe(moved);
    box = await press();
    await page.mouse.move(box.x + box.width / 2 - 200, box.y + box.height / 2 + 60, { steps: 8 });
    await page.keyboard.press("ControlOrMeta+z");
    await page.mouse.up();
    await expect.poll(colOf, { message: "the drag went back" }).toBe(moved);
    await expect(undo, "the earlier step is still there").toBeEnabled();
    await undo.click();
    await expect.poll(colOf, { message: "and undoes the drop before it" }).toBe(home);
  });

  test("a lower corner held near the bottom edge stretches the widget down to 8 rows under the others, no further", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const corner = page.locator(".dgrid .cell", { hasText: "Attrape-moi" }).locator(".handle.se");
    const box = (await corner.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, 636, { steps: 12 });
    await expect.poll(() => scrollY(page), { message: "the page scrolls" }).toBeGreaterThan(300);
    await settled(page); // down to the limit
    await page.mouse.up();
    await saveLayout(page);
    const w = (await saved(page, "grab"))!;
    expect({ y: w.y, bottom: w.y + w.h }).toEqual({ y: 0, bottom: FLOOR });
  });

  test("a release that never comes ends the scroll: the window losing the focus, a mouse moving without its button", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "a mouse move without its button through the Chrome DevTools Protocol");
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const grab = page.locator(".dgrid .cell", { hasText: "Attrape-moi" });
    const stillAfter = async (why: string) => {
      const at = await scrollY(page);
      const still = await settled(page);
      expect(still - at, why).toBeLessThan(120); // stopped at once, not at the bottom
      return still;
    };
    const holdAtEdge = async () => {
      const box = (await grab.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2, 636, { steps: 12 });
      const from = await scrollY(page);
      await expect.poll(() => scrollY(page), { message: "it scrolls" }).toBeGreaterThan(from + 100);
      return box.x + box.width / 2;
    };
    await holdAtEdge();
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    const rest = await stillAfter("blur stops it");
    expect(await settled(page), "and it stays stopped").toBe(rest);
    await page.mouse.up();
    await tallDashboard(page); // the widget back at the top
    await editLayout(page);
    const x = await holdAtEdge();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: 637, button: "none", buttons: 0 });
    await stillAfter("a move with no button stops it");
    await page.mouse.up();
  });

  test("with reduced motion, the scroll still works, slower (500 px/s at most)", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const box = (await page.locator(".dgrid .cell", { hasText: "Attrape-moi" }).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, 639, { steps: 12 }); // on the edge: the top speed
    const speed = await speedOver(page, 600);
    await page.mouse.up();
    expect(speed, "px/s").toBeGreaterThan(300);
    expect(speed, "px/s").toBeLessThan(600);
  });

  test("without nearing an edge, a drag scrolls nothing", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 900 });
    await login(page);
    await tallDashboard(page, [{ id: "mid", kind: "label", label: "Au milieu", x: 0, y: 4, w: 3, h: 1 }]);
    await editLayout(page);
    // scrolled a little: room to scroll both ways
    await page.evaluate(() => scrollTo(0, 120));
    await expect.poll(() => scrollY(page)).toBe(120);
    const grab = page.locator(".dgrid .cell", { hasText: "Au milieu" });
    const box = (await grab.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    // measured once the widget is held (choosing it opens its panel in the pinned tools, the page follows)
    const start = await settled(page);
    // the middle of what the page shows, under the pinned tools: far from both zones
    const covered = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop));
    await page.mouse.move(box.x + box.width / 2 + 250, (covered + 900) / 2, { steps: 10 });
    await page.waitForTimeout(1200);
    expect(await scrollY(page)).toBe(start);
    await page.mouse.up();
    await saveLayout(page);
    const moved = await saved(page, "mid");
    expect(moved?.x, "the drag happened").toBeGreaterThan(0);
    expect(moved?.y).toBeLessThan(10);
  });

  test("pressing a widget not chosen yet moves the grid (its panel opens): moved sideways, it keeps its row", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 900 });
    await login(page);
    await tallDashboard(page, [{ id: "mid", kind: "label", label: "Au milieu", x: 0, y: 4, w: 3, h: 1 }]);
    await editLayout(page);
    await page.evaluate(() => scrollTo(0, 120));
    await expect.poll(() => scrollY(page)).toBe(120);
    const box = (await page.locator(".dgrid .cell", { hasText: "Au milieu" }).boundingBox())!;
    const gridTop = () => page.locator(".dgrid").evaluate((el) => el.getBoundingClientRect().top);
    const before = await gridTop();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await expect.poll(async () => Math.abs((await gridTop()) - before), { message: "the grid moved under the still mouse" }).toBeGreaterThan(20);
    await page.mouse.move(box.x + box.width / 2 + 250, box.y + box.height / 2, { steps: 8 }); // sideways only
    await page.mouse.up();
    await saveLayout(page);
    expect(await saved(page, "mid")).toMatchObject({ y: 4 });
  });

  test("a drag in the XY pad, up to the window's edge, never scrolls the page", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page, [{ id: "pad", kind: "xy", x: 0, y: 2, w: 4, h: 4 }]);
    const pad = page.locator('[data-widget="pad"] .pad');
    await expect(pad).toBeVisible();
    const box = (await pad.boundingBox())!;
    const start = await scrollY(page);
    try {
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2, 639, { steps: 12 });
      await page.waitForTimeout(1200);
      expect(await scrollY(page)).toBe(start);
      await page.mouse.up();
    } finally {
      const heads = await api<{ id: string }[]>(page, "position.list");
      await api(page, "position.releaseTop", { fixtures: heads.map((h) => h.id) });
    }
  });

  test("the squares of a canvas held near the bottom of their strip scroll it, and drop at the end", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 900 });
    await login(page);
    await openPage(page, "Lieu", true);
    const id = "autoscroll-canvas";
    const bars = (await api<{ id: string }[]>(page, "venue.fixture.list")).filter((f) => f.id !== "spot").map((f) => f.id);
    try {
      await api(page, "venue.canvas.auto", { id, name: "Défilement canevas", topology: "line", fixtures: bars });
      const n0 = (await api<{ canvas: { cells: number } }>(page, "venue.canvas.get", { id })).canvas.cells;
      const all = Array.from({ length: n0 }, (_, i) => i);
      // eight times as many squares (the strip overflows), the first one marked: it drives nothing
      await api(page, "venue.canvas.edit", { id, ops: [{ op: "duplicate", cells: all }, { op: "duplicate", cells: [...all, ...all.map((i) => i + n0)] }, { op: "duplicate", cells: Array.from({ length: n0 * 4 }, (_, i) => i) }, { op: "retarget", cells: [0], targets: [] }] });
      const count = (await api<{ canvas: { cells: number } }>(page, "venue.canvas.get", { id })).canvas.cells;
      expect(count).toBe(n0 * 8);
      await page.reload();
      await openPage(page, "Lieu", true);
      await page.getByRole("button", { name: "Éditer Défilement canevas" }).click();
      const editor = page.getByRole("dialog", { name: /Éditer le canevas/ });
      const strip = editor.locator(".canvas-strip");
      await expect(editor.locator("[data-cell]").first()).toBeVisible();
      const stripTop = () => strip.evaluate((el) => el.scrollTop);
      expect(await strip.evaluate((el) => el.scrollHeight - el.clientHeight), "the strip overflows").toBeGreaterThan(100);
      const first = (await editor.locator("[data-cell]").first().boundingBox())!;
      const s = (await strip.boundingBox())!;
      await page.mouse.move(first.x + first.width / 2, first.y + first.height / 2);
      await page.mouse.down();
      const x = s.x + s.width - 6;
      const y = s.y + s.height - 3; // on its bottom edge, at its right end
      await page.mouse.move(x, y, { steps: 12 });
      await expect.poll(stripTop, { message: "the strip scrolls under the still mouse" }).toBeGreaterThan(0);
      await expect.poll(() => strip.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop), { timeout: 10_000 }).toBeLessThan(2);
      // the gap aimed again as the squares went by under the still mouse: after the last one, where it stands now
      await expect(editor.locator(".canvas-gap.after"), "the gap follows the scroll").toHaveCount(1);
      // the strip at its stop, then held on the window's bottom edge: the dialog may scroll, never the page behind it
      await page.evaluate(() => {
        const spacer = document.createElement("div");
        spacer.style.height = "3000px";
        document.body.appendChild(spacer); // the page behind has room to scroll
      });
      const behind = await scrollY(page);
      await page.mouse.move(x, 898, { steps: 4 });
      await page.waitForTimeout(1200);
      expect(await scrollY(page), "the page behind the dialog stays still").toBe(behind);
      // dropped on the strip, after its last square (a drop away from the strip cancels)
      const lastCell = (await editor.locator("[data-cell]").last().boundingBox())!;
      await page.mouse.move(lastCell.x + lastCell.width - 2, lastCell.y + lastCell.height / 2, { steps: 4 });
      await page.mouse.up();
      await expect.poll(async () => {
        const got = (await api<{ canvas: { render: { from: number; to: number; targets: unknown[] }[]; cells: number } }>(page, "venue.canvas.get", { id })).canvas;
        const last = got.cells - 1;
        return got.render.some((r) => r.from <= last && r.to >= last && r.targets.length) ? "last drives something" : got.render.some((r) => r.from === 0 && r.targets.length) ? "moved" : "first still empty";
      }).toBe("moved");
    } finally {
      await page.keyboard.press("Escape").catch(() => undefined);
      await api(page, "venue.canvas.delete", { id, force: true });
    }
  });
});

test("Show: looks carried when the window loses the focus are put down: no ghost, and a release on a folder files nothing", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await login(page);
  const canvas = (await api<{ id: string }[]>(page, "venue.canvas.list"))[0]!.id;
  const look = (id: string, name: string, folder: string) => ({ id, name, canvas, technique: { kind: "plat", color: "#ff0000" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 }, tags: [`dossier:${folder}`] });
  const looks = [look("autoscroll-a", "Porté A", "Départ"), look("autoscroll-b", "Porté B", "Arrivée")];
  for (const l of looks) await api(page, "look.put", { look: l });
  try {
    await openPage(page, "Show", true);
    const source = page.locator("button.look", { hasText: "Porté A" });
    const header = page.locator('tr.group-row[data-folder="Arrivée"]');
    await header.scrollIntoViewIfNeeded();
    const from = (await source.boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2 + 40, from.y + from.height / 2 + 30, { steps: 6 });
    await expect(page.locator(".drag-ghost"), "carried").toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(page.locator(".drag-ghost"), "put down").toHaveCount(0);
    await expect(page.locator("[data-edge-autoscroll][role=status]"), "said to a screen reader").toHaveText("Glisser annulé.");
    const to = (await header.boundingBox())!;
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 6 });
    await expect(header).not.toHaveClass(/drop/);
    await page.mouse.up();
    await page.waitForTimeout(500); // a move command would have gone out by now
    const tags = (await api<{ tags: string[] }>(page, "look.get", { id: "autoscroll-a" })).tags;
    expect(tags, "still in its folder").toContain("dossier:Départ");
  } finally {
    for (const l of looks) await api(page, "look.delete", { id: l.id, force: true });
  }
});

const touchTest = test.extend({ hasTouch: true, viewport: { width: 1100, height: 700 } });

touchTest("a widget held by a finger near the bottom edge scrolls the page once (no native pan) and drops at the very bottom", async ({ page, browserName }) => {
  touchTest.skip(browserName !== "chromium", "real touches through the Chrome DevTools Protocol");
  await login(page);
  try {
    await tallDashboard(page);
    await editLayout(page);
    const grab = page.locator(".dgrid .cell", { hasText: "Attrape-moi" });
    const box = (await grab.boundingBox())!;
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", tx: number, ty: number) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: tx, y: ty, id: 1 }] });
    const x = box.x + box.width / 2;
    let y = box.y + box.height / 2;
    const start = await scrollY(page);
    await touch("touchStart", x, y);
    for (; y < 450; y += 20) await touch("touchMove", x, y); // down the middle: neither a native pan nor an autoscroll
    expect(await settled(page), "a finger carrying a widget pans nothing").toBe(start);
    for (; y < 696; y += 20) await touch("touchMove", x, y);
    await touch("touchMove", x, 696); // on the bottom edge, then the finger stays still
    await expect.poll(() => scrollY(page), { message: "the page scrolls under the still finger" }).toBeGreaterThan(start + 300);
    await settled(page); // down to the limit
    await touch("touchEnd", x, 696);
    await saveLayout(page);
    expect(await savedY(page, "grab")).toBe(FLOOR);
  } finally {
    await api(page, "dashboard.delete", { id: DASH }).catch(() => undefined);
  }
});
