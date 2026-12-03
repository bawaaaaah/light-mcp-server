import type { CDPSession, Locator, Page } from "@playwright/test";
import { command } from "./command.js";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
import { phone } from "./phone.js";

/**
 * A finger held on what a long press opens a menu on (components/menu.ts, `holdTouch`), as found on iOS: while it is down
 * nothing on the page can be selected and iOS offers no callout, the menu opening under it included; the click that
 * ends the press (sent where the finger lifts, into the menu opened under it) reaches nothing; and on a dashboard being
 * edited, the selected widget's panel waits for the finger to lift instead of pushing the grid down under it.
 * Like iOS, Chromium sends a click when a long touch lifts: the specs watch where it goes.
 */

type Point = { x: number; y: number };

const centre = async (target: Locator): Promise<Point> => {
  const box = (await target.boundingBox())!;
  return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
};

/** The computed `user-select` of an element (Chromium and WebKit both report it). */
const userSelect = (target: Locator) => target.evaluate((el) => getComputedStyle(el).userSelect || getComputedStyle(el).webkitUserSelect);

/** No browser here knows `-webkit-touch-callout` (only iOS does): the rule served for a held finger is read instead. */
async function servedCalloutRule(page: Page): Promise<boolean> {
  const hrefs = await page.evaluate(() => [...document.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]")].map((l) => l.href));
  for (const href of hrefs) {
    const css = await (await page.request.get(href)).text();
    if (/html\.touch-held[^{]*\{[^}]*-webkit-touch-callout:\s*none/.test(css)) return true;
  }
  return false;
}

/** From now on, every click that reaches the document is recorded: where it landed (« menu », « panel », « widget » or its tag). */
async function watchClicks(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __clicks: string[] }).__clicks = seen;
    document.addEventListener("click", (e) => {
      const el = e.target as Element;
      seen.push(el.closest("[role=dialog]") ? "menu" : el.closest("section.editor") ? "panel" : el.closest(".dgrid .cell") ? "widget" : el.tagName.toLowerCase());
    });
  });
  return () => page.evaluate(() => [...(window as unknown as { __clicks: string[] }).__clicks]);
}

async function hold(cdp: CDPSession, at: Point): Promise<void> {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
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
      await page.waitForTimeout(500);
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
      await page.waitForTimeout(500);
      expect(await clicks()).toEqual([]);
      await expect(menu).toBeVisible();
      expect(await userSelect(menu.locator("h3"))).not.toBe("none");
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
      await expect(main).toHaveText("Lyres libres");
      await hold(cdp, await centre(main));
      const menu = page.getByRole("menu", { name: "Niveau du verrou des lyres" });
      await expect(menu).toBeVisible({ timeout: 2000 });
      const hardest = menu.getByRole("menuitemradio", { name: /Tout figer/ });
      expect(await userSelect(hardest)).toBe("none");
      // the finger lifts over a level of the menu (iOS: where the menu opened under it): its click chooses nothing
      await hardest.evaluate((item) => {
        window.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch" }));
        item.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, view: window }));
      });
      await page.waitForTimeout(400);
      await expect(main).toHaveText("Lyres libres");
      await lift(cdp);
      await expect(menu).toBeVisible();
      await expect(main).toHaveText("Lyres libres");
    } finally {
      await command(page.request, "motion.unfreeze");
      await page.context().close();
    }
  });
});
