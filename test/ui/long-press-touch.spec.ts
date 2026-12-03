import type { CDPSession, Locator, Page } from "@playwright/test";
import { command } from "./command.js";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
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

/**
 * From now on, every click that reaches the document is recorded: where it landed (« menu », « panel », « widget » or
 * its tag); and the pointer id of the last press, for a lift made by hand that names the finger really down.
 */
async function watchClicks(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const w = window as unknown as { __clicks: string[]; __down: number };
    w.__clicks = [];
    window.addEventListener("pointerdown", (e) => (w.__down = e.pointerId), true);
    document.addEventListener("click", (e) => {
      const el = e.target as Element;
      w.__clicks.push(el.closest("[role=dialog], [role=menu]") ? "menu" : el.closest("section.editor") ? "panel" : el.closest(".dgrid .cell") ? "widget" : el.tagName.toLowerCase());
    });
  });
  return () => page.evaluate(() => [...(window as unknown as { __clicks: string[] }).__clicks]);
}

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
      // the click of the release reaches nothing: whatever the finger was over in the menu is not chosen
      await page.waitForTimeout(GHOST_CLICK_MS);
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
      const t0 = Date.now();
      await lift(cdp);
      await expect(panel).toBeVisible();
      expect(Date.now() - t0).toBeLessThan(GHOST_CLICK_MS - 150); // no ghost window to sit out: a move is never followed by a click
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
      await lift(cdp);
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
});
