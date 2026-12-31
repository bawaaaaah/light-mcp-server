import type { Page } from "@playwright/test";
import { expect, pauseClock, test } from "./fixtures.js";
import { openEditTools, openPage } from "./nav.js";
import { discardDraft } from "./dialogs.js";
import { lookEditorLoaded } from "./look-editor.js";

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
const settled = (page: Page, selector?: string) =>
  page.evaluate((sel) => new Promise<number>((done) => {
    const now = () => (sel ? document.querySelector(sel)!.scrollTop : window.scrollY);
    let last = now();
    let still = 0;
    const f = () => {
      if (now() === last) still++;
      else [still, last] = [0, now()];
      if (still >= 20) done(last);
      else requestAnimationFrame(f);
    };
    requestAnimationFrame(f);
  }), selector);
/** The pointer stays put for exactly this many milliseconds of animation frames on the paused page clock. */
async function speedOver(page: Page, ms: number, selector?: string): Promise<number> {
  const top = () => selector ? page.locator(selector).evaluate((el) => el.scrollTop) : scrollY(page);
  const start = await top();
  await page.clock.runFor(ms);
  return ((await top()) - start) * 1000 / ms;
}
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
    await page.clock.install();
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const grab = page.locator(".dgrid .cell", { hasText: "Attrape-moi" });
    await pauseClock(page);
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
    await page.clock.runFor(200);
    await expect.poll(() => scrollY(page), { message: "the page scrolls under the still mouse" }).toBeGreaterThan(start + 150);
    expect(await gap(), "the widget stays under the mouse").toBeLessThan(150);
    // never faster than the top speed (1400 px/s; with room for the timing): the browser's scroll anchoring, following
    // the widget it anchors on, once made it ten times as fast
    const v = await speedOver(page, 300);
    expect(v, "px/s").toBeGreaterThan(500);
    expect(v, "px/s").toBeLessThan(1600);
    expect(await gap(), "the widget stays under the mouse").toBeLessThan(150);
    await page.clock.resume();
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
    const start = await scrollY(page);
    await page.mouse.move(box.x + box.width / 2, 636, { steps: 12 });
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
      const from = await scrollY(page);
      await page.mouse.move(box.x + box.width / 2, 636, { steps: 12 });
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
    await page.clock.install();
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    await pauseClock(page);
    const box = (await page.locator(".dgrid .cell", { hasText: "Attrape-moi" }).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, 639, { steps: 12 }); // on the edge: the top speed
    const speed = await speedOver(page, 600);
    await page.mouse.up();
    await page.clock.resume();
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
    await openEditTools(page); // a touch screen folds them at the start in a short window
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

/**
 * The palette chip carried onto the grid and a path's stop carried onto another one: pointer events, not HTML5 drags,
 * so they get the same progressive edge scroll as the other drags (useEdgeAutoscroll through usePointerCarry), and
 * never the browser's own one on top (it went twice as fast). Escape calls them off; the click that ends a carry adds
 * nothing.
 */
test.describe("carried by pointer events: palette chips and path stops", () => {
  const chipOf = (page: Page) => page.locator(".palette .chips:not(.bound) .chip").first();
  const cells = (page: Page) => page.locator(".dgrid .cell");

  test.afterEach(async ({ page }) => {
    await api(page, "dashboard.delete", { id: DASH }).catch(() => undefined);
  });

  test("a palette chip carried near the bottom edge scrolls the page progressively (never twice as fast), and drops where it is let go", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 640 });
    await page.clock.install();
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const chip = chipOf(page);
    expect(await chip.getAttribute("draggable"), "no HTML5 drag: the browser's own edge scroll stays out").toBeNull();
    const before = await cells(page).count();
    await pauseClock(page);
    const box = (await chip.boundingBox())!;
    const start = await scrollY(page);
    // the band the page shows under its sticky bars (the pinned edit tools): its bottom zone is 64 px, or a fifth of it
    const covered = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop));
    const zone = Math.min(64, (640 - covered) * 0.2);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(600, 640 - zone * 0.75, { steps: 12 }); // a quarter into the bottom zone
    await expect(page.locator(".drag-ghost"), "the chip's ghost follows the pointer").toHaveText((await chip.textContent())!);
    const shallow = await speedOver(page, 500);
    await page.mouse.move(600, 640 - 2, { steps: 2 }); // on the edge
    const edge = await speedOver(page, 400);
    expect(shallow, "px/s, entering the zone: slow").toBeGreaterThan(10);
    expect(shallow, "px/s, entering the zone: slow").toBeLessThan(400);
    expect(edge, "px/s, on the edge: fast").toBeGreaterThan(Math.max(500, shallow * 3));
    expect(edge, "px/s, on the edge: the top speed, not doubled by the browser's own").toBeLessThan(1600);
    expect(await scrollY(page)).toBeGreaterThan(start + 300);
    // let go over the grid, in the middle of what the page shows, inside a free cell (column 8, away from both widgets)
    const midY = (covered + 640) / 2;
    await page.mouse.move(600, midY, { steps: 4 });
    await page.clock.resume();
    await settled(page);
    // the cell under the pointer, read from the grid as it stands right before the release (12 columns, rows of 4 sub-rows)
    const grid = await page.locator(".dgrid").evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top, cw: r.width / 12, rh: Number.parseFloat(getComputedStyle(el).gridAutoRows) * 4 };
    });
    const aim = { x: grid.left + grid.cw * 8.5, y: midY };
    const cell = { x: 8, y: Math.floor((aim.y - grid.top) / grid.rh) };
    expect(cell.y, "a row the page scrolled to, above the floor widget").toBeGreaterThan(4);
    expect(cell.y).toBeLessThan(BOTTOM - 4);
    await page.mouse.move(aim.x, aim.y, { steps: 2 });
    await page.mouse.up();
    await expect(page.locator(".drag-ghost")).toHaveCount(0);
    await expect(cells(page), "one widget: the click that ends the carry adds no second one").toHaveCount(before + 1);
    await saveLayout(page);
    const added = (await api<{ id: string; widgets: W[] }[]>(page, "dashboard.list")).find((d) => d.id === DASH)!.widgets.filter((w) => w.id !== "grab" && w.id !== "floor");
    expect(added).toHaveLength(1);
    expect({ x: added[0]!.x, y: added[0]!.y }, "dropped in the cell under the pointer").toEqual(cell);
  });

  test("Escape calls a carried chip off: nothing dropped, nothing added by the release", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const chip = chipOf(page);
    const before = await cells(page).count();
    const box = (await chip.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    const covered = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop));
    await page.mouse.move(600, (covered + 640) / 2, { steps: 8 }); // over the grid, under the pinned tools
    await expect(page.locator(".drag-ghost")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".drag-ghost"), "put down").toHaveCount(0);
    await expect(page.locator("[data-edge-autoscroll][role=status]"), "said to a screen reader").toHaveText("Glisser annulé.");
    await page.waitForTimeout(800); // released well after the Escape: its click still adds nothing
    await page.mouse.up();
    await page.waitForTimeout(300);
    await expect(cells(page)).toHaveCount(before);
    await expect(page.locator(".dgrid.editing"), "still arranging: the Escape went to the carry only").toBeVisible();
  });
});

/** A look whose move follows a path of `n` points (« Point (i ; 0 ; 0) »), on the moving head; everything put back after. */
async function withPathLook(page: Page, n: number, body: () => Promise<void>): Promise<void> {
  const spot = (await api<{ id: string; position?: unknown; mount?: string }[]>(page, "venue.fixture.list")).find((f) => f.id === "spot")!;
  // everything from the first write on is undone, each step on its own: one failing never keeps the next from running
  try {
    await api(page, "venue.fixture.put", { fixture: { ...spot, position: { x: 0, y: 1, z: 5 }, mount: "hung" } });
    await api(page, "venue.canvas.put", { canvas: { id: "carry-canvas", name: "Glisser lyre", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] } });
    const stops = Array.from({ length: n }, (_, i) => ({ point: { x: i, y: 0, z: 0 } }));
    await api(page, "look.put", { look: { id: "carry-look", name: "Glisser parcours", canvas: "carry-canvas", technique: { kind: "plat", color: "#ffffff" }, move: { shape: "fixe", at: { path: { stops, order: "loop", travel: 0.5, heads: "ensemble" } } } } });
    await body();
  } finally {
    const undo = [
      () => api(page, "look.delete", { id: "carry-look", force: true }),
      () => api(page, "venue.canvas.delete", { id: "carry-canvas", force: true }),
      () => api(page, "venue.fixture.put", { fixture: spot }),
    ];
    // a look or canvas never made (setup stopped before it) fails to delete: no matter; the moving head put back matters
    for (const step of undo) await step().catch(() => undefined);
    const kept = (await api<{ id: string; position?: unknown; mount?: string }[]>(page, "venue.fixture.list")).find((f) => f.id === "spot");
    expect(kept, "the moving head put back").toEqual(spot);
    expect((await api<{ id: string }[]>(page, "look.list", { brief: true })).some((l) => l.id === "carry-look"), "the look gone").toBe(false);
    expect((await api<{ id: string }[]>(page, "venue.canvas.list")).some((c) => c.id === "carry-canvas"), "the canvas gone").toBe(false);
  }
}

async function openPathEditor(page: Page): Promise<void> {
  await openPage(page, "Show", true);
  await page.getByRole("button", { name: "Modifier Glisser parcours" }).click();
  await expect(page.locator(".look-editor").getByTestId("path-stop").first()).toBeVisible();
  await lookEditorLoaded(page.locator(".look-editor"));
}
const stopNames = (page: Page) => page.getByTestId("path-stop").locator(".path-stop-name > span:first-child").allTextContents();
const overRow = (page: Page) => page.locator(".path-stop.over").evaluateAll((els) => (els[0] ? Number((els[0] as HTMLElement).dataset.stop) : -1));
const backdropTop = (page: Page) => page.locator(".modal-backdrop").evaluate((el) => el.scrollTop);

test("a path's stop carried near the bottom of the editor scrolls it progressively, the row under the still pointer follows, Escape calls it off, a release moves it", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 700 });
  await page.clock.install();
  await login(page);
  await withPathLook(page, 24, async () => {
    await openPathEditor(page);
    const rows = page.getByTestId("path-stop");
    await expect(rows).toHaveCount(24);
    expect(await rows.first().getAttribute("draggable"), "no HTML5 drag").toBeNull();
    // the grip, a finger's only hold on a stop, is 44 px wherever a finger may be: a laptop's touch screen too (any-pointer)
    const gripMedia = await page.evaluate(() => [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]).filter((r): r is CSSMediaRule => r instanceof CSSMediaRule && [...r.cssRules].some((c) => c instanceof CSSStyleRule && c.selectorText === ".path-stop-grip" && c.style.minHeight === "44px")).map((r) => r.conditionText));
    expect(gripMedia.join(" | ")).toContain("any-pointer: coarse");
    const names = await stopNames(page);
    /** Presses the first stop, brought to the middle of the window, and carries it to `y`. */
    const carryFirst = async (y: number) => {
      await rows.first().evaluate((el) => el.scrollIntoView({ block: "center" }));
      const at = (await rows.first().locator(".path-stop-n").boundingBox())!;
      await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
      await page.mouse.down();
      await page.mouse.move(at.x + at.width / 2, y, { steps: 12 });
      return at.x + at.width / 2;
    };
    // let go back on its own row: nothing moves, nothing is said
    const said = page.getByTestId("path-said"); // the editor's own announce (not the path warnings)
    await rows.first().evaluate((el) => el.scrollIntoView({ block: "center" }));
    const own = (await rows.first().locator(".path-stop-n").boundingBox())!;
    await page.mouse.move(own.x + own.width / 2, own.y + own.height / 2);
    await page.mouse.down();
    await page.mouse.move(own.x + own.width / 2 + 40, own.y + own.height / 2, { steps: 6 });
    await expect(page.locator(".drag-ghost")).toBeVisible();
    await page.mouse.up();
    await expect(page.locator(".drag-ghost")).toHaveCount(0);
    await expect(said, "no « Arrêt 1 déplacé en 1 »").not.toContainText("déplacé");
    expect(await stopNames(page)).toEqual(names);
    await pauseClock(page);
    const x = await carryFirst(700 - 48); // a quarter into the bottom zone
    await expect(page.locator(".drag-ghost")).toHaveText(`1. ${names[0]}`);
    await expect(rows.first(), "the row it left, dimmed").toHaveClass(/carried/);
    const shallow = await speedOver(page, 500, ".modal-backdrop");
    await page.mouse.move(x, 700 - 2, { steps: 2 });
    const firstOver = await overRow(page);
    const edge = await speedOver(page, 300, ".modal-backdrop");
    expect(shallow, "px/s, entering the zone: slow").toBeGreaterThan(10);
    expect(shallow, "px/s, entering the zone: slow").toBeLessThan(400);
    expect(edge, "px/s, on the edge: fast").toBeGreaterThan(Math.max(500, shallow * 3));
    expect(edge, "px/s, on the edge: the top speed, not doubled").toBeLessThan(1600);
    // the editor scrolled under the still pointer: the row marked is the one under it now (a move played again)
    await expect.poll(() => overRow(page), { message: "the marked row follows the scroll" }).toBeGreaterThan(firstOver);
    await page.keyboard.press("Escape");
    await expect(page.locator(".drag-ghost"), "put down").toHaveCount(0);
    await expect(page.locator(".path-stop.over"), "no row marked").toHaveCount(0);
    await page.clock.resume();
    const stopped = await backdropTop(page);
    await page.waitForTimeout(300);
    expect((await backdropTop(page)) - stopped, "the scroll stopped").toBeLessThan(40);
    await page.mouse.up();
    await page.waitForTimeout(200);
    expect(await stopNames(page), "nothing moved").toEqual(names);
    await expect(page.locator(".look-editor"), "the editor stays open: the Escape went to the carry only").toBeVisible();
    await expect(page.getByRole("dialog", { name: /^Abandonner les modifications/ }), "no draft question").toHaveCount(0);
    // carried again and let go down the list: the first stop goes there
    // half way into the zone (about 350 px/s): rows go by, then the pointer goes up out of the zone and lets go
    const x2 = await carryFirst(700 - 32);
    await expect.poll(() => overRow(page), { message: "rows go by under the pointer" }).toBeGreaterThan(8);
    await page.mouse.move(x2, 350, { steps: 4 }); // out of the zone: the scroll stops
    // a slow machine may have let the whole list go by meanwhile: a row of it brought back under the pointer
    await rows.nth(12).evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.mouse.move(x2, 351);
    await expect.poll(() => overRow(page), { message: "a row under the pointer" }).toBeGreaterThan(3); // marked at the next render
    const target = await overRow(page);
    await page.mouse.up();
    await expect(said, "the move is said (the region is the right one)").toHaveText(`Arrêt 1 déplacé en ${target + 1}`);
    const after = await stopNames(page);
    expect(after.indexOf(names[0]!), "the first stop moved to the row it was let go on").toBe(target);
    expect([...after].sort(), "the same stops").toEqual([...names].sort());
    await page.getByRole("button", { name: "Fermer", exact: true }).click();
    await discardDraft(page);
  });
});

touchTest("a finger carries a palette chip after a long press (a swipe from it scrolls the page), and a path's stop by its grip (a swipe on the row scrolls the editor)", async ({ page, browserName }) => {
  touchTest.skip(browserName !== "chromium", "real touches through the Chrome DevTools Protocol");
  await login(page);
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd" | "touchCancel", tx: number, ty: number) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" || type === "touchCancel" ? [] : [{ x: tx, y: ty, id: 1 }] });
  /** A finger from (x0, y0) to (x1, y1), by steps of about 10 px. */
  const slide = async (x0: number, y0: number, x1: number, y1: number) => {
    const n = Math.max(2, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 10));
    for (let k = 1; k <= n; k++) await touch("touchMove", x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n);
  };
  try {
    await tallDashboard(page);
    await editLayout(page);
    await openEditTools(page); // a touch screen folds them at the start in a short window
    const chip = page.locator(".palette .chips:not(.bound) .chip").first();
    const before = await page.locator(".dgrid .cell").count();
    const centre = async () => {
      await chip.scrollIntoViewIfNeeded();
      const box = (await chip.boundingBox())!;
      return [box.x + box.width / 2, box.y + box.height / 2] as const;
    };
    let [x, y] = await centre();
    // a swipe up from a chip scrolls (the pinned edit tools, or the page): nothing carried, nothing added
    const scrolled = () => page.evaluate(() => window.scrollY + (document.querySelector(".dash-top.pinned")?.scrollTop ?? 0));
    const origin = await page.evaluate(() => ({ page: window.scrollY, tools: document.querySelector(".dash-top.pinned")?.scrollTop ?? 0 }));
    const start = origin.page + origin.tools;
    await touch("touchStart", x, y);
    await slide(x, y, x, y - 200);
    await touch("touchEnd", x, y - 200);
    await expect.poll(scrolled, { message: "scrolled under the swipe" }).toBeGreaterThan(start + 50);
    await expect(page.locator(".drag-ghost")).toHaveCount(0);
    await expect(page.locator(".dgrid .cell")).toHaveCount(before);
    // held still, then carried onto the grid
    if (await page.locator(".dash-top.pinned").count()) await settled(page, ".dash-top.pinned");
    await settled(page);
    await page.evaluate((from) => {
      document.querySelector(".dash-top.pinned")?.scrollTo({ top: from.tools, behavior: "instant" });
      window.scrollTo({ top: from.page, behavior: "instant" });
    }, origin);
    await expect.poll(scrolled).toBe(start);
    [x, y] = await centre();
    // carried, then the system takes the touch (pointercancel): put down, nothing added
    await touch("touchStart", x, y);
    await expect(page.locator(".drag-ghost"), "carried once held").toBeVisible();
    await slide(x, y, 550, 600);
    await touch("touchCancel", 550, 600);
    await expect(page.locator(".drag-ghost"), "put down by the cancel").toHaveCount(0);
    await page.waitForTimeout(300); // a drop would reach the grid within this
    await expect(page.locator(".dgrid .cell"), "nothing dropped").toHaveCount(before);
    [x, y] = await centre();
    await touch("touchStart", x, y);
    await expect(page.locator(".drag-ghost"), "carried once held").toBeVisible();
    const held = await scrolled();
    await slide(x, y, 550, 600);
    await settled(page);
    expect(await scrolled(), "the finger carrying a chip pans nothing").toBe(held);
    await touch("touchEnd", 550, 600);
    await expect(page.locator(".dgrid .cell"), "one widget added").toHaveCount(before + 1);
    await saveLayout(page);
    await api(page, "dashboard.delete", { id: DASH });

    await withPathLook(page, 12, async () => {
      await openPathEditor(page);
      const rows = page.getByTestId("path-stop");
      const names = await stopNames(page);
      // a swipe on a row (not its grip) scrolls the editor, moves nothing
      await rows.nth(4).evaluate((el) => el.scrollIntoView({ block: "center" }));
      const name = (await rows.nth(4).locator(".path-stop-name").boundingBox())!;
      const top = await backdropTop(page);
      const [nx, ny] = [name.x + 10, name.y + name.height / 2];
      await touch("touchStart", nx, ny);
      await slide(nx, ny, nx, ny - 150);
      await touch("touchEnd", nx, ny - 150);
      await expect.poll(() => backdropTop(page), { message: "the editor scrolled under the swipe" }).toBeGreaterThan(top + 30);
      expect(await stopNames(page)).toEqual(names);
      await settled(page, ".modal-backdrop"); // the swipe may glide on: boxes measured meanwhile would be stale
      // the third stop's grip carried onto the first row
      await rows.nth(1).evaluate((el) => el.scrollIntoView({ block: "center" }));
      const grip = (await rows.nth(2).locator(".path-stop-grip").boundingBox())!;
      const first = (await rows.nth(0).boundingBox())!;
      expect(Math.min(grip.width, grip.height), "a grip big enough for a finger").toBeGreaterThanOrEqual(44);
      const up = (await page.getByRole("button", { name: "Monter l'arrêt 5" }).boundingBox())!;
      const [gx, gy, fx, fy] = [grip.x + grip.width / 2, grip.y + grip.height / 2, first.x + first.width / 2, first.y + first.height / 2];
      await touch("touchStart", gx, gy);
      await slide(gx, gy, fx, fy);
      await expect(rows.nth(0), "the row under the finger, marked").toHaveClass(/over/);
      await touch("touchEnd", fx, fy);
      // a tap on another row's ↑ right after the drop is a tap: only the drop's own click is eaten
      await page.waitForTimeout(20);
      await touch("touchStart", up.x + up.width / 2, up.y + up.height / 2);
      await touch("touchEnd", up.x + up.width / 2, up.y + up.height / 2);
      await expect.poll(() => stopNames(page)).toEqual([names[2], names[0], names[1], names[4], names[3], ...names.slice(5)]);
      await page.getByRole("button", { name: "Fermer", exact: true }).click();
      await discardDraft(page);
    });
  } finally {
    await api(page, "dashboard.delete", { id: DASH }).catch(() => undefined);
  }
});

/** The edges of a carry: where it begins, a press left behind, the click after a call-off, another finger meanwhile. */
test.describe("carried by pointer events: the edges of a carry", () => {
  const chipOf = (page: Page, n = 0) => page.locator(".palette .chips:not(.bound) .chip").nth(n);
  const cells = (page: Page) => page.locator(".dgrid .cell");
  const pressAt = async (page: Page, box: { x: number; y: number; width: number; height: number }) => {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
  };

  test.afterEach(async ({ page }) => {
    await api(page, "dashboard.delete", { id: DASH }).catch(() => undefined);
  });

  test("one move straight into the bottom zone, then held still: the page scrolls", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    await pressAt(page, (await chipOf(page).boundingBox())!);
    const start = await scrollY(page);
    await page.mouse.move(600, 640 - 2); // a single move: it makes the drag and lands on the edge
    await expect(page.locator(".drag-ghost")).toBeVisible();
    await expect.poll(() => scrollY(page), { message: "scrolls under the still pointer" }).toBeGreaterThan(start + 200);
    await page.keyboard.press("Escape");
    await page.mouse.up();
  });

  test("a press left behind by the window losing the focus carries nothing, and the next press carries", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const covered = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop));
    const box = (await chipOf(page).boundingBox())!;
    await pressAt(page, box);
    await page.evaluate(() => window.dispatchEvent(new Event("blur"))); // released in another app: no release here
    await page.mouse.move(600, (covered + 640) / 2, { steps: 6 });
    await page.waitForTimeout(200);
    await expect(page.locator(".drag-ghost"), "the press was dropped with the focus").toHaveCount(0);
    await page.mouse.up();
    await pressAt(page, box);
    await page.mouse.move(600, (covered + 640) / 2, { steps: 6 });
    await expect(page.locator(".drag-ghost"), "the next press carries").toBeVisible();
    await page.keyboard.press("Escape");
    await page.mouse.up();
  });

  test("a mouse moving with no button held after a press carries nothing", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "a mouse move without its button through the Chrome DevTools Protocol");
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const covered = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop));
    const box = (await chipOf(page).boundingBox())!;
    await pressAt(page, box);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 600, y: Math.round((covered + 640) / 2), button: "none", buttons: 0 });
    await page.waitForTimeout(300);
    await expect(page.locator(".drag-ghost"), "released out of the window: no carry").toHaveCount(0);
    await page.mouse.up();
    await pressAt(page, box);
    await page.mouse.move(600, (covered + 640) / 2, { steps: 6 });
    await expect(page.locator(".drag-ghost"), "the next press carries").toBeVisible();
    await page.keyboard.press("Escape");
    await page.mouse.up();
  });

  test("after Escape with the button held, Enter on a chip still adds it, and the late release adds nothing", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const covered = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop));
    const before = await cells(page).count();
    await pressAt(page, (await chipOf(page).boundingBox())!);
    await page.mouse.move(600, (covered + 640) / 2, { steps: 6 });
    await expect(page.locator(".drag-ghost")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".drag-ghost")).toHaveCount(0);
    await chipOf(page, 1).focus();
    await page.keyboard.press("Enter"); // a keyboard activation: never the carry's release
    await expect(cells(page), "Enter added its widget").toHaveCount(before + 1);
    await page.mouse.up();
    await page.waitForTimeout(300);
    await expect(cells(page), "the release of the call-off adds nothing").toHaveCount(before + 1);
  });

  test("after Escape with the button held, a pen pressing elsewhere keeps the late release from adding", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const covered = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop));
    const before = await cells(page).count();
    await pressAt(page, (await chipOf(page).boundingBox())!);
    await page.mouse.move(600, (covered + 640) / 2, { steps: 6 });
    await expect(page.locator(".drag-ghost")).toBeVisible();
    await page.keyboard.press("Escape");
    // a second pointer pressing while the mouse is still held (the drivers have one mouse: its press is dispatched in the page)
    await page.locator(".palette .hint").evaluate((el) => {
      const at = el.getBoundingClientRect();
      for (const type of ["pointerdown", "pointerup"]) el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 77, pointerType: "pen", isPrimary: false, clientX: at.left + 5, clientY: at.top + 5 }));
    });
    await page.mouse.up();
    await page.waitForTimeout(300);
    await expect(cells(page), "the call-off's release adds nothing").toHaveCount(before);
  });

  test("after Escape with the button held, a pen's whole carry meanwhile keeps the late release from adding", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const covered = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop));
    const before = await cells(page).count();
    await pressAt(page, (await chipOf(page).boundingBox())!);
    await page.mouse.move(600, (covered + 640) / 2, { steps: 6 });
    await expect(page.locator(".drag-ghost")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".drag-ghost")).toHaveCount(0);
    // a pen carries the second chip and lets it go on the palette's hint (no drop there), the mouse still held: the
    // drivers have one mouse, so the pen's events are dispatched in the page
    const hint = (await page.locator(".palette .hint").boundingBox())!;
    await chipOf(page, 1).evaluate((chip, to) => {
      const at = chip.getBoundingClientRect();
      const pen = (type: string, x: number, y: number) => new PointerEvent(type, { bubbles: true, pointerId: 77, pointerType: "pen", isPrimary: false, button: type === "pointermove" ? -1 : 0, buttons: type === "pointerup" ? 0 : 1, clientX: x, clientY: y });
      chip.dispatchEvent(pen("pointerdown", at.left + 5, at.top + 5));
      window.dispatchEvent(pen("pointermove", at.left + 25, at.top + 25));
      window.dispatchEvent(pen("pointermove", to.x, to.y));
    }, { x: hint.x + 5, y: hint.y + hint.height / 2 });
    await expect(page.locator(".drag-ghost"), "the pen carries").toBeVisible();
    await page.evaluate((to) => window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 77, pointerType: "pen", isPrimary: false, clientX: to.x, clientY: to.y })), { x: hint.x + 5, y: hint.y + hint.height / 2 });
    await expect(page.locator(".drag-ghost"), "the pen let go").toHaveCount(0);
    await page.mouse.up();
    await page.waitForTimeout(300);
    await expect(cells(page), "neither the pen nor the mouse's late release added anything").toHaveCount(before);
  });

  test("a carry called off by the window losing the focus, released in another app: the next click on a chip adds", async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 640 });
    await login(page);
    await tallDashboard(page);
    await editLayout(page);
    const covered = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop));
    const before = await cells(page).count();
    await pressAt(page, (await chipOf(page).boundingBox())!);
    await page.mouse.move(600, (covered + 640) / 2, { steps: 6 });
    await expect(page.locator(".drag-ghost")).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await expect(page.locator(".drag-ghost"), "put down").toHaveCount(0);
    // released in the other app: neither the release nor its click reaches the page
    await page.evaluate(() => {
      const lose = (e: Event) => e.stopImmediatePropagation();
      window.addEventListener("pointerup", lose, { capture: true, once: true });
      window.addEventListener("click", lose, { capture: true, once: true });
    });
    await page.mouse.up();
    // back: the first click on a chip is a click
    await chipOf(page, 1).click();
    await expect(cells(page), "the chip's click added its widget").toHaveCount(before + 1);
  });
});

touchTest("another hand meanwhile: a stop removed while one is carried keeps the carried one carried", async ({ page, browserName }) => {
  touchTest.skip(browserName !== "chromium", "real touches through the Chrome DevTools Protocol");
  await login(page);
  const cdp = await page.context().newCDPSession(page);
  const finger = (type: "touchStart" | "touchMove" | "touchEnd", x: number, y: number, id = 1) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y, id }] });
  // B carried by its grip; another hand removes A; B dropped on D goes there (not C, now at B's old index). withPathLook
  // makes and removes everything this test uses
  await withPathLook(page, 6, async () => {
    await openPathEditor(page);
    const rows = page.getByTestId("path-stop");
    const names = await stopNames(page);
    await rows.nth(0).evaluate((el) => el.scrollIntoView({ block: "center" }));
    const grip = (await rows.nth(1).locator(".path-stop-grip").boundingBox())!;
    const [gx, gy] = [grip.x + grip.width / 2, grip.y + grip.height / 2];
    await finger("touchStart", gx, gy);
    for (let k = 1; k <= 3; k++) await finger("touchMove", gx + 5 * k, gy);
    await expect(page.locator(".drag-ghost"), "B carried").toHaveText(`2. ${names[1]}`);
    await page.getByRole("button", { name: "Retirer l'arrêt 1" }).click(); // the mouse, another hand
    await expect(rows).toHaveCount(5);
    const d = (await rows.nth(2).boundingBox())!;
    const [dx, dy] = [d.x + d.width / 2, d.y + d.height / 2];
    for (let k = 1; k <= 6; k++) await finger("touchMove", gx + 15 + ((dx - gx - 15) * k) / 6, gy + ((dy - gy) * k) / 6);
    await finger("touchEnd", dx, dy);
    await expect.poll(() => stopNames(page)).toEqual([names[2], names[3], names[1], names[4], names[5]]);
    await page.getByRole("button", { name: "Fermer", exact: true }).click();
    await discardDraft(page);
  });
});
