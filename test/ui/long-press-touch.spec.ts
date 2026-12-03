import type { CDPSession, Locator, Page } from "@playwright/test";
import { command } from "./command.js";
import { expect, test } from "./fixtures.js";
import { openEditTools, openPage } from "./nav.js";
import { phone } from "./phone.js";
import { GHOST_CLICK_MS, TOUCH_HELD_CLASS } from "../../web/src/components/menu.js";

/**
 * A finger held on what a long press opens a menu on (components/menu.ts, `holdTouch`), as found on iOS: while it is down
 * nothing on the page can be selected and iOS offers no callout, the menu opening under it included; the click that
 * ends the press (sent where the finger lifts, into the menu opened under it) reaches nothing; another finger landing or
 * lifting meanwhile changes none of that; and on a dashboard being edited, the selected widget's panel waits for the
 * fingers to lift instead of pushing the grid down under them.
 * Like iOS, Chromium sends a click when a long touch lifts: the specs watch where it goes.
 */

type Point = { x: number; y: number };

const centre = async (target: Locator): Promise<Point> => {
  const box = (await target.boundingBox())!;
  return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
};

/** The computed `user-select` of an element (Chromium and WebKit both report it). */
const userSelect = (target: Locator) => target.evaluate((el) => getComputedStyle(el).userSelect || getComputedStyle(el).webkitUserSelect);

/** Whether <html> carries the class of a held finger. */
const held = (page: Page) => page.evaluate((name) => document.documentElement.classList.contains(name), TOUCH_HELD_CLASS);

/** No browser here knows `-webkit-touch-callout` (only iOS does): the rule served for a held finger is read instead. */
async function servedCalloutRule(page: Page): Promise<boolean> {
  const hrefs = await page.evaluate(() => [...document.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]")].map((l) => l.href));
  const rule = new RegExp(`html\\.${TOUCH_HELD_CLASS}[^{]*\\{[^}]*-webkit-touch-callout:\\s*none`);
  for (const href of hrefs) if (rule.test(await (await page.request.get(href)).text())) return true;
  return false;
}

type Clicks = (() => Promise<string[]>) & { emitted: () => Promise<number> };

/**
 * From now on, every click is recorded twice: when the browser sends it (at the window, in capture, before the page's
 * own listeners, which come later) and when it gets past the window (at the document, in capture, before anything of
 * the page): where it landed then (« menu », « panel », « widget » or its tag). A click sent but not past the window
 * was eaten there. Also the pointer id of the last real press, for a lift made by hand naming the finger really down.
 */
async function watchClicks(page: Page): Promise<Clicks> {
  await page.evaluate(() => {
    const w = window as unknown as { __clicks: string[]; __sent: number; __down: number };
    w.__clicks = [];
    w.__sent = 0;
    window.addEventListener("pointerdown", (e) => e.isTrusted && (w.__down = e.pointerId), true);
    window.addEventListener("click", (e) => e.isTrusted && e.detail > 0 && w.__sent++, true);
    document.addEventListener("click", (e) => {
      const el = e.target as Element;
      w.__clicks.push(el.closest("[role=dialog], [role=menu]") ? "menu" : el.closest("section.editor") ? "panel" : el.closest(".dgrid .cell") ? "widget" : el.tagName.toLowerCase());
    }, true);
  });
  const passed = () => page.evaluate(() => [...(window as unknown as { __clicks: string[] }).__clicks]);
  return Object.assign(passed, { emitted: () => page.evaluate(() => (window as unknown as { __sent: number }).__sent) });
}

/**
 * Times taken in the page itself (performance.now, so that no round trip of the test counts): the last finger's lift,
 * the last click a finger sent, and when the widget panel came in.
 */
async function watchTimes(page: Page): Promise<() => Promise<{ up?: number; click?: number; panel?: number }>> {
  await page.evaluate(() => {
    const w = window as unknown as { __t: { up?: number; click?: number; panel?: number } };
    w.__t = {};
    window.addEventListener("pointerup", (e) => e.isTrusted && (w.__t.up = performance.now()), true);
    window.addEventListener("click", (e) => e.isTrusted && e.detail > 0 && (w.__t.click = performance.now()), true);
    new MutationObserver(() => {
      if (w.__t.panel === undefined && document.querySelector(".dashboards section.editor")) w.__t.panel = performance.now();
    }).observe(document.body, { childList: true, subtree: true });
  });
  return () => page.evaluate(() => ({ ...(window as unknown as { __t: { up?: number; click?: number; panel?: number } }).__t }));
}

/** Dispatches, by hand, a lift of the finger really down (its pointerId) with no click. */
const liftByHand = (page: Page) =>
  page.evaluate(() => window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", pointerId: (window as unknown as { __down: number }).__down })));
/** Dispatches, by hand, a click on `target` from pointer `pointerId` (the finger really down when omitted), or a key's (detail 0). */
const clickByHand = (target: Locator, how: { pointerId?: number; pointerType?: string; key?: boolean } = {}) =>
  target.evaluate((el, h) => {
    const pointerId = h.pointerId ?? (window as unknown as { __down: number }).__down;
    el.dispatchEvent(new PointerEvent("click", { bubbles: true, cancelable: true, detail: h.key ? 0 : 1, pointerId, pointerType: h.pointerType ?? "touch", view: window }));
  }, how);

/** Fingers by CDP: each point names its finger (`id`); a touchEnd that names fingers lifts those only, an empty one all. */
type Finger = Point & { id: number };
const touch = (cdp: CDPSession, type: "touchStart" | "touchMove", fingers: Finger[]) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: fingers });
async function hold(cdp: CDPSession, at: Point): Promise<void> {
  await touch(cdp, "touchStart", [{ ...at, id: 1 }]);
}
async function lift(cdp: CDPSession): Promise<void> {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

test.describe("long press on a touch screen", () => {
  test("Lieu: the fixture menu opens with nothing selected, and the finger's release reaches nothing in it", async ({ browser }) => {
    const page = await phone(browser);
    try {
      const cdp = await page.context().newCDPSession(page);
      await openPage(page, "Lieu", true);
      const name = page.getByRole("row").filter({ hasText: "Lyre" }).getByText("Lyre", { exact: true });
      await name.scrollIntoViewIfNeeded();
      expect(await userSelect(name)).not.toBe("none"); // at rest, the patch's words can be selected
      const clicks = await watchClicks(page);
      await hold(cdp, await centre(name));
      // the finger is down: nothing under it can be selected, and no callout is offered
      await expect.poll(() => userSelect(name)).toBe("none");
      const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
      await expect(menu).toBeVisible({ timeout: 2000 });
      await page.waitForTimeout(250); // held 0.85 s or so, as on the phone
      // still held: the menu that opened under the finger selects nothing either
      const invert = menu.getByRole("button", { name: /Inverser X/ });
      expect(await userSelect(menu.locator(".invert-label").first())).toBe("none");
      expect(await userSelect(menu.getByRole("textbox").first())).toBe("none");
      expect(await servedCalloutRule(page)).toBe(true);
      await lift(cdp);
      // the click of the release (the browser sent one) reaches nothing: whatever the finger was over in the menu is not chosen
      await page.waitForTimeout(GHOST_CLICK_MS);
      expect(await clicks.emitted()).toBeGreaterThan(0);
      expect(await clicks()).toEqual([]);
      await expect(menu).toBeVisible();
      await expect(invert).toHaveAttribute("aria-pressed", "false");
      const spot = async () => (await command<{ id: string; orientation?: { invertPan?: boolean } }[]>(page.request, "venue.fixture.list")).find((f) => f.id === "spot");
      expect((await spot())?.orientation?.invertPan ?? false).toBe(false);
      // the finger lifted: the page's words can be selected again, and the next tap is a choice
      expect(await userSelect(name)).not.toBe("none");
      await invert.tap();
      await expect.poll(async () => (await spot())?.orientation?.invertPan ?? false).toBe(true);
      expect(await clicks()).toEqual(["menu"]);
      await invert.tap();
      await expect.poll(async () => (await spot())?.orientation?.invertPan ?? false).toBe(false);
    } finally {
      await page.context().close();
    }
  });

  test("Live, edit mode: a widget held still gets no panel pushing the grid under the finger, nor its field focused", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
    try {
      const cdp = await page.context().newCDPSession(page);
      await expect(page.locator(".dgrid")).toHaveClass(/\bfine\b/); // a tablet
      await page.getByRole("button", { name: "Modifier la disposition" }).click();
      await openEditTools(page); // folded at the start on an iPad upright: open, to see their words unselectable
      const panel = page.locator(".dashboards section.editor");
      await expect(panel).toHaveCount(0); // nothing selected yet
      const cell = page.locator(".dgrid.fine.editing > .cell").first();
      await cell.scrollIntoViewIfNeeded();
      const before = (await cell.boundingBox())!;
      // the tools pinned above the grid: their words can be selected at rest, not while the finger is down
      const tools = page.locator(".dash-manage input").first();
      expect(await userSelect(tools)).not.toBe("none");
      const clicks = await watchClicks(page);
      await hold(cdp, await centre(cell));
      await page.waitForTimeout(900);
      // held: the widget is selected, but nothing came in above the grid, so the widget is still under the finger
      await expect(cell).toHaveClass(/\bselected\b/);
      await expect(panel).toHaveCount(0);
      expect(Math.abs((await cell.boundingBox())!.y - before.y)).toBeLessThan(1);
      expect(await userSelect(tools)).toBe("none");
      await lift(cdp);
      // then the panel comes, the finger gone; the release's click went to the widget, never into the panel
      await expect(panel).toBeVisible();
      await page.waitForTimeout(300);
      expect((await clicks()).filter((c) => c !== "widget")).toEqual([]);
      expect(await page.evaluate(() => (document.activeElement?.closest("section.editor") ? document.activeElement.tagName : null))).toBeNull();
      expect(await userSelect(panel.getByRole("textbox").first())).not.toBe("none");
      await expect(cell).toHaveClass(/\bselected\b/);
    } finally {
      await page.context().close();
    }
  });

  test("Live, edit mode: a second finger landing and lifting leaves the panel waiting for the first", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
    try {
      const cdp = await page.context().newCDPSession(page);
      await page.getByRole("button", { name: "Modifier la disposition" }).click();
      const panel = page.locator(".dashboards section.editor");
      await expect(panel).toHaveCount(0);
      const cell = page.locator(".dgrid.fine.editing > .cell").first();
      await cell.scrollIntoViewIfNeeded();
      const first: Finger = { ...(await centre(cell)), id: 1 };
      const gutter = (await page.locator(".scroll-gutter").boundingBox())!;
      const second: Finger = { x: Math.round(gutter.x + gutter.width / 2), y: first.y + 120, id: 2 };
      await touch(cdp, "touchStart", [first]);
      await page.waitForTimeout(300);
      await touch(cdp, "touchStart", [first, second]); // a second finger lands, on the strip that scrolls
      await page.waitForTimeout(150);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [second] }); // and lifts (a touchEnd names the fingers it lifts): the first is still down
      await page.waitForTimeout(GHOST_CLICK_MS + 200);
      expect(await held(page)).toBe(true);
      await expect(panel).toHaveCount(0);
      await expect(cell).toHaveClass(/\bselected\b/);
      await lift(cdp);
      await expect(panel).toBeVisible();
      expect(await held(page)).toBe(false);
    } finally {
      await page.context().close();
    }
  });

  test("Live, edit mode: a widget dragged by a finger gets its panel at the drop, without waiting for a click", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
    try {
      const cdp = await page.context().newCDPSession(page);
      await page.getByRole("button", { name: "Modifier la disposition" }).click();
      const panel = page.locator(".dashboards section.editor");
      await expect(panel).toHaveCount(0);
      const cell = page.locator(".dgrid.fine.editing > .cell").first();
      await cell.scrollIntoViewIfNeeded();
      const from = await centre(cell);
      const style = await cell.getAttribute("style");
      await hold(cdp, from);
      for (let i = 1; i <= 6; i++) await touch(cdp, "touchMove", [{ x: from.x + i * 25, y: from.y, id: 1 }]);
      await expect.poll(() => cell.getAttribute("style")).not.toBe(style); // it moved
      await expect(panel).toHaveCount(0);
      const times = await watchTimes(page);
      await lift(cdp);
      await expect(panel).toBeVisible();
      // no ghost window sat out (a move that far is never followed by a click): the panel came well within it, in the page's own time
      const t = await times();
      expect(t.panel! - t.up!).toBeLessThan(GHOST_CLICK_MS / 2);
      expect(await held(page)).toBe(false);
      await page.getByRole("button", { name: "Défaire" }).click();
    } finally {
      await page.context().close();
    }
  });

  test("Live, edit mode: leaving the page (blur, hidden) ends a finger's press, whose release may never come back", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
    try {
      const cdp = await page.context().newCDPSession(page);
      await page.getByRole("button", { name: "Modifier la disposition" }).click();
      const panel = page.locator(".dashboards section.editor");
      const cell = page.locator(".dgrid.fine.editing > .cell").first();
      await cell.scrollIntoViewIfNeeded();
      await hold(cdp, await centre(cell));
      await expect.poll(() => held(page)).toBe(true);
      await expect(panel).toHaveCount(0);
      await page.evaluate(() => window.dispatchEvent(new Event("blur"))); // another app came forward
      await expect.poll(() => held(page)).toBe(false);
      await expect(panel).toBeVisible();
      await lift(cdp);
    } finally {
      await page.context().close();
    }
  });

  test("Live: the click that ends the long press opening a widget's menu reaches nothing", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 }, user: "regisseur", pin: "1234" });
    try {
      const cdp = await page.context().newCDPSession(page);
      await command(page.request, "look.stopall");
      const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
      const clicks = await watchClicks(page);
      await hold(cdp, await centre(button));
      const menu = page.getByRole("dialog", { name: "Réglages du widget" });
      await expect(menu).toBeVisible({ timeout: 2000 });
      expect(await userSelect(menu.locator("h3"))).toBe("none");
      await lift(cdp);
      await page.waitForTimeout(GHOST_CLICK_MS);
      expect(await clicks()).toEqual([]);
      await expect(menu).toBeVisible();
      expect(await userSelect(menu.locator("h3"))).not.toBe("none");
      expect((await command<{ id: string; active: boolean }[]>(page.request, "look.list")).find((l) => l.id === "hole")?.active).toBe(false);
    } finally {
      await page.context().close();
    }
  });

  test("Live: a finger held elsewhere and lifted first leaves the long press of another its guard", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 }, user: "regisseur", pin: "1234" });
    try {
      const cdp = await page.context().newCDPSession(page);
      await command(page.request, "look.stopall");
      const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
      const elsewhere: Finger = { ...(await centre(page.locator(".dashboards .bar .grow"))), id: 1 };
      const finger: Finger = { ...(await centre(button)), id: 2 };
      const clicks = await watchClicks(page);
      await touch(cdp, "touchStart", [elsewhere]); // one hand rests on the bar
      await touch(cdp, "touchStart", [elsewhere, finger]); // the other holds the look
      const menu = page.getByRole("dialog", { name: "Réglages du widget" });
      await expect(menu).toBeVisible({ timeout: 2000 });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [elsewhere] }); // the resting hand lifts first
      await page.waitForTimeout(GHOST_CLICK_MS + 200);
      expect(await held(page)).toBe(true);
      await lift(cdp);
      await page.waitForTimeout(GHOST_CLICK_MS);
      expect((await clicks()).filter((c) => c === "menu" || c === "widget")).toEqual([]);
      await expect(menu).toBeVisible();
      expect((await command<{ id: string; active: boolean }[]>(page.request, "look.list")).find((l) => l.id === "hole")?.active).toBe(false);
    } finally {
      await page.context().close();
    }
  });

  test("Live: a menu the browser opens on a long press (contextmenu) gets nothing from the release either", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 }, user: "regisseur", pin: "1234" });
    try {
      const cdp = await page.context().newCDPSession(page);
      await command(page.request, "look.stopall");
      const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
      const at = await centre(button);
      const clicks = await watchClicks(page);
      await hold(cdp, at);
      await page.waitForTimeout(100);
      // before the page's own long press: the browser's contextmenu opens the menu (Chrome on Android)
      await button.evaluate((el, p) => el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, view: window })), at);
      const menu = page.getByRole("dialog", { name: "Réglages du widget" });
      await expect(menu).toBeVisible();
      await lift(cdp);
      await page.waitForTimeout(GHOST_CLICK_MS);
      expect(await clicks()).toEqual([]);
      await expect(page.getByRole("dialog", { name: /Aperçu avant lancement/ })).toHaveCount(0);
      expect((await command<{ id: string; active: boolean }[]>(page.request, "look.list")).find((l) => l.id === "hole")?.active).toBe(false);
    } finally {
      await page.context().close();
    }
  });

  test("the lock levels opened by a long press on « Figer les lyres » get nothing from the finger's release", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
    try {
      const cdp = await page.context().newCDPSession(page);
      const main = page.getByTestId("motion-lock-bar").locator(".motion-lock-main");
      const menu = page.getByRole("menu", { name: "Niveau du verrou des lyres" });
      await expect(main).toHaveText("Lyres libres");
      const at = await centre(main);
      const clicks = await watchClicks(page);
      // a real lift: its click reaches nothing
      await hold(cdp, at);
      await expect(menu).toBeVisible({ timeout: 2000 });
      expect(await userSelect(menu)).toBe("none");
      await lift(cdp);
      await page.waitForTimeout(GHOST_CLICK_MS);
      expect(await clicks()).toEqual([]);
      await expect(menu).toBeVisible();
      await expect(main).toHaveText("Lyres libres");
      expect(await userSelect(menu)).not.toBe("none");
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      // the finger lifts over a level of the menu (iOS: where the menu opened under it): its click chooses nothing
      await hold(cdp, at);
      await expect(menu).toBeVisible({ timeout: 2000 });
      await menu.getByRole("menuitemradio", { name: /Tout figer/ }).evaluate((item) => {
        const pointerId = (window as unknown as { __down: number }).__down; // the finger really down
        window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch", pointerId }));
        item.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, view: window }));
      });
      await page.waitForTimeout(GHOST_CLICK_MS);
      await expect(main).toHaveText("Lyres libres");
      await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] }); // that finger was lifted by hand already: no second lift
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      // a menu the browser opens itself (contextmenu) on a short press: the release's click toggles nothing
      await page.waitForTimeout(GHOST_CLICK_MS);
      const before = (await clicks()).length;
      await hold(cdp, at);
      await page.waitForTimeout(100);
      await main.evaluate((el, p) => el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: p.x, clientY: p.y, view: window })), at);
      await expect(menu).toBeVisible();
      await lift(cdp);
      await page.waitForTimeout(GHOST_CLICK_MS);
      expect((await clicks()).slice(before)).toEqual([]);
      await expect(main).toHaveText("Lyres libres");
    } finally {
      await command(page.request, "motion.unfreeze");
      await page.context().close();
    }
  });

  test("Live, edit mode: a slide within a tap's tolerance waits for its click before the panel comes", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
    try {
      const cdp = await page.context().newCDPSession(page);
      await page.getByRole("button", { name: "Modifier la disposition" }).click();
      await page.getByRole("button", { name: "Grille magnétique" }).click(); // off: a quarter of a cell is enough to move
      const panel = page.locator(".dashboards section.editor");
      await expect(panel).toHaveCount(0);
      const cell = page.locator(".dgrid.fine.editing > .cell").first();
      await cell.scrollIntoViewIfNeeded();
      const from = await centre(cell);
      const style = await cell.getAttribute("style");
      const clicks = await watchClicks(page);
      const times = await watchTimes(page);
      await hold(cdp, from);
      for (let i = 1; i <= 4; i++) await touch(cdp, "touchMove", [{ x: from.x + i * 3, y: from.y, id: 1 }]); // 12 px
      await expect.poll(() => cell.getAttribute("style")).not.toBe(style); // it changed cell
      await lift(cdp);
      await expect(panel).toBeVisible();
      await page.waitForTimeout(GHOST_CLICK_MS);
      const t = await times();
      // the panel came after the lift's click (or after the ghost window when none came), so the click never reached it
      if (t.click !== undefined) expect(t.panel!).toBeGreaterThanOrEqual(t.click);
      else expect(t.panel! - t.up!).toBeGreaterThanOrEqual(GHOST_CLICK_MS - 20);
      expect((await clicks()).filter((c) => c === "panel")).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  test("Live, edit mode: the panel of several widgets acts on them, not on a widget a finger holds meanwhile", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
    try {
      const cdp = await page.context().newCDPSession(page);
      await page.getByRole("button", { name: "Modifier la disposition" }).click();
      const cells = page.locator(".dgrid.fine.editing > .cell");
      const ids = await cells.evaluateAll((els) => els.slice(0, 3).map((el) => el.getAttribute("data-widget")!));
      expect(ids).toHaveLength(3);
      const cell = (id: string) => page.locator(`.dgrid.fine.editing > .cell[data-widget="${id}"]`);
      // A and B selected, by the tablet's « ＋ Sélection »
      const pickAdd = page.getByRole("button", { name: "＋ Sélection" });
      await pickAdd.click();
      for (const id of ids.slice(0, 2)) {
        const at = await centre(cell(id));
        await page.touchscreen.tap(at.x, at.y);
        await page.waitForTimeout(GHOST_CLICK_MS); // the panel comes in after the tap and moves the grid: the next widget is measured after it
      }
      await pickAdd.click();
      const many = page.locator(".dashboards section.editor.many");
      await expect(many).toBeVisible();
      // a finger holds C: it is selected, the panel still shows A and B
      await cell(ids[2]!).scrollIntoViewIfNeeded();
      await hold(cdp, await centre(cell(ids[2]!)));
      await page.waitForTimeout(300);
      await expect(cell(ids[2]!)).toHaveClass(/\bselected\b/);
      await expect(many).toBeVisible();
      // the panel's « remove », by the keyboard while the finger is down: A and B go, C stays
      await many.getByRole("button", { name: "Supprimer les widgets sélectionnés" }).focus();
      await page.keyboard.press("Enter");
      await expect(cell(ids[0]!)).toHaveCount(0);
      await expect(cell(ids[1]!)).toHaveCount(0);
      await expect(cell(ids[2]!)).toHaveCount(1);
      // the gesture on C called off (Escape): only the gesture goes back, A and B stay removed
      await page.keyboard.press("Escape");
      await page.waitForTimeout(150);
      await expect(cell(ids[0]!)).toHaveCount(0);
      await expect(cell(ids[1]!)).toHaveCount(0);
      await expect(cell(ids[2]!)).toHaveCount(1);
      await lift(cdp);
      await page.waitForTimeout(GHOST_CLICK_MS);
      // the removal is a step of its own to undo: A and B come back
      await page.getByRole("button", { name: "Défaire" }).click();
      await expect(cell(ids[0]!)).toHaveCount(1);
      await expect(cell(ids[1]!)).toHaveCount(1);
      await expect(cell(ids[2]!)).toHaveCount(1);
    } finally {
      await page.context().close();
    }
  });

  test("Live, edit mode: a second finger on the grid neither moves nor drops the widget the first one holds", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
    try {
      const cdp = await page.context().newCDPSession(page);
      await page.getByRole("button", { name: "Modifier la disposition" }).click();
      const cells = page.locator(".dgrid.fine.editing > .cell");
      const [a, b] = [cells.nth(0), cells.nth(1)];
      await a.scrollIntoViewIfNeeded();
      const first: Finger = { ...(await centre(a)), id: 1 };
      const second: Finger = { ...(await centre(b)), id: 2 };
      const [styleA, styleB] = [await a.getAttribute("style"), await b.getAttribute("style")];
      await touch(cdp, "touchStart", [first]);
      await page.waitForTimeout(100);
      await touch(cdp, "touchStart", [first, second]); // a second finger lands on another widget
      for (let i = 1; i <= 6; i++) await touch(cdp, "touchMove", [first, { ...second, y: second.y + i * 30 }]); // and slides down
      await page.waitForTimeout(150);
      expect(await a.getAttribute("style")).toBe(styleA); // the held widget did not follow the other finger
      expect(await b.getAttribute("style")).toBe(styleB); // nor was the other widget taken
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [{ ...second, y: second.y + 180 }] }); // the second finger lifts
      // the first still holds A: it moves it
      for (let i = 1; i <= 6; i++) await touch(cdp, "touchMove", [{ ...first, x: first.x + i * 25 }]);
      await expect.poll(() => a.getAttribute("style")).not.toBe(styleA);
      await lift(cdp);
    } finally {
      await page.context().close();
    }
  });

  test("Live, edit mode: a second finger's tap on another widget, over before the first lifts, leaves the panel waiting", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
    try {
      const cdp = await page.context().newCDPSession(page);
      await page.getByRole("button", { name: "Modifier la disposition" }).click();
      const panel = page.locator(".dashboards section.editor");
      await expect(panel).toHaveCount(0);
      const cells = page.locator(".dgrid.fine.editing > .cell");
      await cells.nth(0).scrollIntoViewIfNeeded();
      const first: Finger = { ...(await centre(cells.nth(0))), id: 1 };
      const second: Finger = { ...(await centre(cells.nth(1))), id: 2 };
      await touch(cdp, "touchStart", [first]);
      await page.waitForTimeout(200);
      await touch(cdp, "touchStart", [first, second]);
      await page.waitForTimeout(100);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [second] }); // its tap ends, its click comes
      await page.waitForTimeout(GHOST_CLICK_MS + 200); // its press is over by now, the first finger's is not
      expect(await held(page)).toBe(true);
      await expect(panel).toHaveCount(0);
      await lift(cdp);
      await expect(panel).toBeVisible();
    } finally {
      await page.context().close();
    }
  });

  test("Lieu: only the finger's own click is eaten: a key's never, a mouse's passes, and neither ends the wait for the finger's", async ({ browser }) => {
    const page = await phone(browser);
    try {
      const cdp = await page.context().newCDPSession(page);
      await openPage(page, "Lieu", true);
      const name = page.getByRole("row").filter({ hasText: "Lyre" }).getByText("Lyre", { exact: true });
      await name.scrollIntoViewIfNeeded();
      const clicks = await watchClicks(page);
      await hold(cdp, await centre(name));
      const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
      await expect(menu).toBeVisible({ timeout: 2000 });
      const words = menu.locator(".invert-label").first();
      const invert = menu.getByRole("button", { name: /Inverser X/ });
      await liftByHand(page); // the finger lifts; its click is yet to come
      await clickByHand(menu.locator("h3").first(), { key: true }); // a key's click meanwhile: passes, and the wait goes on
      await clickByHand(menu.locator("h3").first(), { pointerId: 1, pointerType: "mouse" }); // a mouse's: passes too
      // a mouse pressing meanwhile (in the menu, which stays open) does not end the wait for the finger's own click
      await menu.locator("h3").first().evaluate((el) => el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse", pointerId: 1, isPrimary: true })));
      expect(await clicks()).toEqual(["menu", "menu"]);
      await clickByHand(words); // then the finger's own click, late, on « Inverser X »: eaten
      await page.waitForTimeout(100);
      await expect(invert).toHaveAttribute("aria-pressed", "false");
      expect(await clicks()).toEqual(["menu", "menu"]);
      await lift(cdp);
    } finally {
      await page.context().close();
    }
  });

  test("« Figer les lyres »: after a finger's long press, the keyboard toggles the lock again", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
    try {
      const cdp = await page.context().newCDPSession(page);
      const main = page.getByTestId("motion-lock-bar").locator(".motion-lock-main");
      const menu = page.getByRole("menu", { name: "Niveau du verrou des lyres" });
      await expect(main).toHaveText("Lyres libres");
      await hold(cdp, await centre(main));
      await expect(menu).toBeVisible({ timeout: 2000 });
      await lift(cdp);
      await page.waitForTimeout(GHOST_CLICK_MS);
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
      await main.focus();
      await page.keyboard.press("Enter");
      await expect(main).not.toHaveText("Lyres libres");
    } finally {
      await command(page.request, "motion.unfreeze");
      await page.context().close();
    }
  });

  test("Live, edit mode: a touchcancel of some other touch leaves a finger's press held", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
    try {
      const cdp = await page.context().newCDPSession(page);
      await page.getByRole("button", { name: "Modifier la disposition" }).click();
      const panel = page.locator(".dashboards section.editor");
      const cell = page.locator(".dgrid.fine.editing > .cell").first();
      await cell.scrollIntoViewIfNeeded();
      await hold(cdp, await centre(cell));
      await expect.poll(() => held(page)).toBe(true);
      await page.evaluate(() => window.dispatchEvent(new Event("touchcancel")));
      await page.waitForTimeout(GHOST_CLICK_MS + 100);
      expect(await held(page)).toBe(true);
      await expect(panel).toHaveCount(0);
      await lift(cdp);
      await expect(panel).toBeVisible();
    } finally {
      await page.context().close();
    }
  });

  test("Lieu: two rows pressed by two fingers: the first lifting early leaves the second's long press to open its menu", async ({ browser }) => {
    const page = await phone(browser);
    try {
      const cdp = await page.context().newCDPSession(page);
      await openPage(page, "Lieu", true);
      const row = (text: string) => page.getByRole("row").filter({ hasText: text }).getByText(text, { exact: true });
      await row("Lyre").scrollIntoViewIfNeeded();
      const first: Finger = { ...(await centre(row("Bar 1"))), id: 1 };
      const second: Finger = { ...(await centre(row("Lyre"))), id: 2 };
      await touch(cdp, "touchStart", [first]);
      await page.waitForTimeout(150);
      await touch(cdp, "touchStart", [first, second]);
      await page.waitForTimeout(200);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [first] }); // the first lifts before its 600 ms
      const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
      await expect(menu).toBeVisible({ timeout: 2000 });
      await expect(menu).toContainText("Lyre");
      await lift(cdp);
    } finally {
      await page.context().close();
    }
  });

  test("Live: a press the browser cancels before its 600 ms opens no menu", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 }, user: "regisseur", pin: "1234" });
    try {
      const cdp = await page.context().newCDPSession(page);
      const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
      await hold(cdp, await centre(button));
      await page.waitForTimeout(200);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] }); // the system took the gesture
      await page.waitForTimeout(700);
      await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toHaveCount(0);
      expect(await held(page)).toBe(false);
    } finally {
      await page.context().close();
    }
  });

  test("a first finger landing ends what an earlier press left held (its release lost)", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 }, user: "regisseur", pin: "1234" });
    try {
      const cdp = await page.context().newCDPSession(page);
      const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
      await hold(cdp, await centre(button));
      await expect.poll(() => held(page)).toBe(true);
      // a primary finger comes down: no other finger can be down, whatever this page missed (the release of the first)
      await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", pointerId: 4242, isPrimary: true })));
      expect(await held(page)).toBe(false);
      await page.waitForTimeout(700);
      // its long press went with it: no menu opens after the press it belonged to was given up
      await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toHaveCount(0);
      await lift(cdp);
    } finally {
      await page.context().close();
    }
  });

  test("Lieu: a mouse's right-click on another row leaves a finger's long press under way to open its menu", async ({ browser }) => {
    const page = await phone(browser);
    try {
      const cdp = await page.context().newCDPSession(page);
      await openPage(page, "Lieu", true);
      const row = (text: string) => page.getByRole("row").filter({ hasText: text }).getByText(text, { exact: true });
      await row("Lyre").scrollIntoViewIfNeeded();
      const other = await centre(row("Bar 1"));
      await hold(cdp, await centre(row("Lyre")));
      await page.waitForTimeout(150);
      await page.mouse.click(other.x, other.y, { button: "right" }); // a mouse opens Bar 1's menu meanwhile
      const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
      await expect(menu).toContainText("Bar 1");
      // the finger's long press was not taken for the mouse's: at 600 ms it opens its own
      await expect(menu).toContainText("Lyre", { timeout: 2000 });
      await lift(cdp);
    } finally {
      await page.context().close();
    }
  });

  test("Live, edit mode: a menu the browser opens from a second finger marks that finger's press, not the first one's", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
    try {
      const cdp = await page.context().newCDPSession(page);
      await page.getByRole("button", { name: "Modifier la disposition" }).click();
      const cells = page.locator(".dgrid.fine.editing > .cell");
      await cells.nth(0).scrollIntoViewIfNeeded();
      const first: Finger = { ...(await centre(cells.nth(0))), id: 1 };
      const second: Finger = { ...(await centre(cells.nth(1))), id: 2 };
      const clicks = await watchClicks(page);
      await touch(cdp, "touchStart", [first]);
      await page.waitForTimeout(150);
      await touch(cdp, "touchStart", [first, second]);
      await page.waitForTimeout(100);
      // the browser's own menu, from the second finger (its pointerId)
      await cells.nth(1).evaluate((el, p) => {
        const pointerId = (window as unknown as { __down: number }).__down;
        el.dispatchEvent(new PointerEvent("contextmenu", { bubbles: true, cancelable: true, pointerId, pointerType: "touch", clientX: p.x, clientY: p.y, view: window }));
      }, second);
      await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toBeVisible();
      // the second finger lifts and its click comes, by hand (Chrome sends no click for one finger of two): eaten
      await liftByHand(page);
      await clickByHand(cells.nth(1));
      await page.waitForTimeout(100);
      expect(await clicks()).toEqual([]);
      expect(await held(page)).toBe(true); // the first finger, still down, keeps its own press
      await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    } finally {
      await page.context().close();
    }
  });

  test("Live, edit mode: a selecting tap (« ＋ Sélection ») is held too", async ({ browser }) => {
    const page = await phone(browser, { viewport: { width: 820, height: 1180 } });
    try {
      const cdp = await page.context().newCDPSession(page);
      await page.getByRole("button", { name: "Modifier la disposition" }).click();
      await page.getByRole("button", { name: "＋ Sélection" }).click();
      const cell = page.locator(".dgrid.fine.editing > .cell").first();
      await cell.scrollIntoViewIfNeeded();
      await hold(cdp, await centre(cell));
      await expect.poll(() => held(page)).toBe(true);
      await lift(cdp);
      await expect(cell).toHaveClass(/\bselected\b/);
    } finally {
      await page.context().close();
    }
  });
});
