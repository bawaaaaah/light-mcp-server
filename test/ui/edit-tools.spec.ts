import type { Browser, CDPSession, Page } from "@playwright/test";
import { command } from "./command.js";
import { expect, test } from "./fixtures.js";
import { editToolsToggle } from "./nav.js";
import { phone } from "./phone.js";
import { TOUCH_PRIMARY_QUERY } from "../../web/src/touch.js";

/**
 * The edit tools of a dashboard fold away under the bar's « Outils » (docs/specs/ui-dashboards.md, « Outils
 * repliables », validated by the user on 2026-12-03): the name, settings and palette are hidden, the bar (undo, redo,
 * save, quit) and the chosen widget's panel stay. A computer opens them; a touch screen folds them at the start of edit
 * mode when, open, they would take more than 40 % of the window's height, opens them otherwise; the user's choice is kept
 * by the device and wins everywhere. The toggle does nothing while a widget or a chip is held. Each test makes its own
 * dashboard and removes it.
 */

const DASH = "edit-tools-dash";

/** Signed in on a window of that size, a touch one (a finger points) or not, on a dashboard taller than the window. */
async function open(browser: Browser, viewport: { width: number; height: number }, touch: boolean, init?: (page: Page) => Promise<unknown>): Promise<Page> {
  const page = await phone(browser, { viewport, touch, user: "regisseur", pin: "1234" });
  if (init) await init(page); // before the reload below: the page reads its stored choices as it loads
  await command(page.request, "dashboard.put", { dashboard: { id: DASH, name: "Outils repliables", columns: 12, widgets: [{ id: "grab", kind: "label", label: "Attrape-moi", x: 0, y: 0, w: 3, h: 1 }, { id: "far", kind: "label", label: "Tout en bas", x: 0, y: 30, w: 3, h: 1 }] } });
  await page.reload();
  await page.locator(".dash-top .bar .tab", { hasText: "Outils repliables" }).click();
  return page;
}

async function close(page: Page): Promise<void> {
  await command(page.request, "dashboard.delete", { id: DASH }).catch(() => undefined);
  await page.context().close();
}

async function enterEdit(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  await expect(page.locator(".dgrid.editing")).toBeVisible();
}

async function leaveEdit(page: Page): Promise<void> {
  // nothing changed: no question comes
  await page.getByRole("button", { name: "Quitter sans enregistrer" }).click();
  await expect(page.locator(".dgrid.editing")).toHaveCount(0);
}

const nameField = (page: Page) => page.getByRole("textbox", { name: "Nom", exact: true });
const palette = (page: Page) => page.locator(".palette");
/** The grid's height in view at the top of the page: from its top edge to the window's bottom. */
const gridInView = (page: Page) => page.locator(".dgrid").evaluate((el) => Math.round(window.innerHeight - el.getBoundingClientRect().top));

type Point = { x: number; y: number };
const centre = async (page: Page, selector: string): Promise<Point> => {
  const box = (await page.locator(selector).first().boundingBox())!;
  return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
};
/**
 * The tools' beginning, their « Nom » field, shows under the bar (not under it, not above the window) and is what a tap
 * there reaches.
 */
async function expectUnderBar(page: Page): Promise<void> {
  const field = nameField(page);
  await expect.poll(async () => page.evaluate(() => {
    const bar = document.querySelector(".dash-top .bar")!.getBoundingClientRect();
    const input = document.querySelector<HTMLInputElement>("#dash-edit-tools .dash-manage input")!;
    const r = input.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return r.top >= bar.bottom - 0.5 && r.bottom <= window.innerHeight && hit === input;
  }), { message: "« Nom » under the bar, in the window, and what a tap reaches" }).toBe(true);
  await expect(field).toBeVisible();
}
const touchAt = (cdp: CDPSession, type: "touchStart" | "touchMove", at: Point) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: [{ ...at, id: 1 }] });
const lift = (cdp: CDPSession) => cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

test.describe("dashboard edit tools, folded or open", () => {
  test("a computer opens them; « Outils » folds and opens them, says so, and from the keyboard", async ({ browser, browserName }) => {
    const page = await open(browser, { width: 1440, height: 1100 }, false);
    try {
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(toggle).toHaveAttribute("aria-controls", "dash-edit-tools");
      await expect(page.locator("#dash-edit-tools")).toBeVisible();
      await expect(nameField(page)).toBeVisible();
      await expect(palette(page)).toBeVisible();
      // the dashboard's settings stay in the bar on a computer: the name's row keeps one line, as before the toggle
      const row = (await page.locator(".dash-manage").boundingBox())!;
      const button = (await page.locator(".dash-manage button").first().boundingBox())!;
      expect(row.height, "one row of buttons").toBeLessThan(button.height * 2);
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(nameField(page)).toBeHidden();
      await expect(palette(page)).toBeHidden();
      // the bar stays: undo, redo, save, quit, and on a computer the dashboard's settings
      for (const label of ["Défaire", "Rétablir", "Enregistrer", "Quitter sans enregistrer"]) await expect(page.locator(".dash-top .bar").getByRole("button", { name: label, exact: true })).toBeVisible();
      await expect(page.locator(".dash-top .bar").getByLabel("Colonnes")).toBeVisible();
      // the keyboard: reached by Tab from the dashboards' tabs before it (Safari on a Mac tabs to fields only, by default,
      // buttons with ⌥Tab), Enter and Space open and fold
      await page.locator(".dash-top .bar .tab").last().focus();
      await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
      await expect(toggle).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(palette(page)).toBeVisible();
      await page.keyboard.press("Space");
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(palette(page)).toBeHidden();
      // folded, a widget chosen still gets its panel
      await page.locator(".dgrid .cell", { hasText: "Attrape-moi" }).click();
      await expect(page.locator(".dashboards section.editor")).toBeVisible();
    } finally {
      await close(page);
    }
  });

  test("a computer's short window opens them too; folded by choice, they stay folded, over a reload", async ({ browser }) => {
    const page = await open(browser, { width: 1280, height: 600 }, false);
    try {
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(palette(page)).toBeVisible();
      await toggle.click();
      expect(await page.evaluate(() => localStorage.getItem("dashboardToolsOpen"))).toBe("false");
      await leaveEdit(page);
      await page.reload();
      await page.locator(".dash-top .bar .tab", { hasText: "Outils repliables" }).click();
      await enterEdit(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
    } finally {
      await close(page);
    }
  });

  test("a touch screen folds them in a short window, opens them in a tall one; the choice made is kept and wins", async ({ browser }) => {
    const page = await open(browser, { width: 1180, height: 820 }, true);
    try {
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(palette(page)).toBeHidden();
      await expect(page.getByLabel("Colonnes"), "on a touch screen the settings fold with the tools").toBeHidden();
      await leaveEdit(page);
      // the same device, taller: nothing chosen yet, the window decides again at the next edit
      await page.setViewportSize({ width: 1180, height: 1600 });
      await enterEdit(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await leaveEdit(page);
      // short again, the user opens them: kept over a reload, and wins over the short window
      await page.setViewportSize({ width: 1180, height: 820 });
      await enterEdit(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await leaveEdit(page);
      await page.reload();
      await page.locator(".dash-top .bar .tab", { hasText: "Outils repliables" }).click();
      await enterEdit(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(palette(page)).toBeVisible();
      // opened, the settings sit together: « Couleurs auto » never alone on a line
      const columns = (await page.locator(".dash-manage").getByText("Colonnes").boundingBox())!;
      const colours = (await page.locator(".dash-manage").getByRole("button", { name: "Couleurs auto" }).boundingBox())!;
      expect(Math.abs(columns.y + columns.height / 2 - (colours.y + colours.height / 2)), "on the same line").toBeLessThan(4);
    } finally {
      await close(page);
    }
  });

  test("a touch screen measures the tools the same with the page scrolled and the tools unpinned", async ({ browser }) => {
    const page = await open(browser, { width: 1180, height: 820 }, true);
    try {
      await enterEdit(page);
      const pin = page.getByRole("button", { name: "Épingler les outils" });
      if ((await pin.getAttribute("aria-pressed")) === "true") await pin.click();
      await expect(editToolsToggle(page)).toHaveAttribute("aria-expanded", "false");
      await leaveEdit(page);
      await page.locator(".dgrid .cell", { hasText: "Tout en bas" }).scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
      await enterEdit(page);
      expect(await page.evaluate(() => window.scrollY), "still scrolled down").toBeGreaterThan(300);
      await expect(editToolsToggle(page)).toHaveAttribute("aria-expanded", "false");
    } finally {
      await close(page);
    }
  });

  test("entering and leaving edit mode keeps the page where it was (WebKit sent it back to the top)", async ({ browser }) => {
    const page = await open(browser, { width: 1180, height: 820 }, true);
    // pressed where they are, by the pointer: a locator's click first scrolls a button into view, and for a button in the
    // sticky bar both engines scroll the page to the bar's place in the flow (Playwright's doing, not the page's)
    const press = async (name: string) => {
      const box = (await page.getByRole("button", { name, exact: true }).boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    };
    const settledY = async () => {
      await page.waitForTimeout(300); // what comes under the grid on leaving may come a moment later
      return page.evaluate(() => window.scrollY);
    };
    try {
      await page.locator(".dgrid .cell", { hasText: "Tout en bas" }).scrollIntoViewIfNeeded();
      const live = await page.evaluate(() => window.scrollY);
      expect(live, "scrolled down the Live").toBeGreaterThan(1000);
      await press("Modifier la disposition");
      await expect(page.locator(".dgrid.editing")).toBeVisible();
      expect(Math.abs((await settledY()) - live), "edit mode opens where the Live was").toBeLessThanOrEqual(1);
      await press("Quitter sans enregistrer");
      await expect(page.locator(".dgrid.editing")).toHaveCount(0);
      expect(Math.abs((await settledY()) - live), "and the Live comes back where it was").toBeLessThanOrEqual(1);
    } finally {
      await close(page);
    }
  });

  test("a phone, scrolled down: « Outils » opens them in view, not above the window", async ({ browser }) => {
    const page = await open(browser, { width: 375, height: 812 }, true);
    try {
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByRole("button", { name: "Épingler les outils" }), "not pinned on a phone").toHaveAttribute("aria-pressed", "false");
      await page.locator(".dgrid .cell", { hasText: "Tout en bas" }).scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(600);
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expectUnderBar(page);
    } finally {
      await close(page);
    }
  });

  test("a phone held sideways, scrolled down: « Outils » opens them with their beginning under the bar", async ({ browser }) => {
    const page = await open(browser, { width: 844, height: 390 }, true);
    try {
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await page.locator(".dgrid .cell", { hasText: "Tout en bas" }).scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expectUnderBar(page);
    } finally {
      await close(page);
    }
  });

  test("without storage for the choice (blocked from the page's start), the tools still fold and open", async ({ browser }) => {
    // the choice's key only, from the first script of every load: its read and its write throw, and are counted
    const page = await open(browser, { width: 1280, height: 600 }, false, (p) => p.addInitScript(() => {
      const w = window as unknown as { __toolsReads: number; __toolsWrites: number };
      w.__toolsReads = 0;
      w.__toolsWrites = 0;
      const proto = Storage.prototype;
      const getItem = Object.getOwnPropertyDescriptor(proto, "getItem")!.value as (this: Storage, key: string) => string | null;
      const setItem = Object.getOwnPropertyDescriptor(proto, "setItem")!.value as (this: Storage, key: string, value: string) => void;
      Storage.prototype.getItem = function (this: Storage, key: string) {
        if (this === window.localStorage && key === "dashboardToolsOpen") {
          w.__toolsReads++;
          throw new DOMException("blocked", "SecurityError");
        }
        return getItem.call(this, key);
      };
      Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
        if (this === window.localStorage && key === "dashboardToolsOpen") {
          w.__toolsWrites++;
          throw new DOMException("blocked", "SecurityError");
        }
        setItem.call(this, key, value);
      };
    }));
    try {
      const counts = () => page.evaluate(() => {
        const w = window as unknown as { __toolsReads: number; __toolsWrites: number };
        return { reads: w.__toolsReads, writes: w.__toolsWrites };
      });
      expect((await counts()).reads, "the page tried to read the kept choice").toBeGreaterThan(0);
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(palette(page)).toBeHidden();
      expect((await counts()).writes, "and to keep the new one").toBeGreaterThan(0);
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
    } finally {
      await close(page);
    }
  });

  test("a finger on an empty cell of the grid keeps « Outils » from folding or opening, from the keyboard too", async ({ browser, browserName }) => {
    test.skip(browserName !== "chromium", "real touches through the Chrome DevTools Protocol");
    const page = await open(browser, { width: 820, height: 1180 }, true);
    try {
      const cdp = await page.context().newCDPSession(page);
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      // an empty cell: the middle of the grid's width, a few rows down, under no widget
      const grid = (await page.locator(".dgrid").boundingBox())!;
      const empty = { x: Math.round(grid.x + grid.width * 0.6), y: Math.round(grid.y + 200) };
      expect(await page.evaluate(({ x, y }) => !document.elementFromPoint(x, y)?.closest(".cell") && !!document.elementFromPoint(x, y)?.closest(".dgrid"), empty), "an empty cell").toBe(true);
      await touchAt(cdp, "touchStart", empty);
      const top = (await page.locator(".dgrid").boundingBox())!.y;
      await toggle.focus();
      await page.keyboard.press("Enter");
      await page.waitForTimeout(100);
      await expect(toggle, "nothing opens over the finger").toHaveAttribute("aria-expanded", "false");
      expect(Math.abs((await page.locator(".dgrid").boundingBox())!.y - top), "the grid did not move under it").toBeLessThan(1);
      await lift(cdp);
      await page.waitForTimeout(100);
      await toggle.focus();
      await page.keyboard.press("Enter");
      await expect(toggle, "the finger gone, it opens").toHaveAttribute("aria-expanded", "true");
    } finally {
      await close(page);
    }
  });

  test("the pointer is read again at each edit's start, never during one", async ({ browser }) => {
    // the touch query answers what the test says (window.__touch), as a tablet docked to a mouse, then undocked
    const page = await open(browser, { width: 1180, height: 820 }, false, (p) => p.addInitScript((query) => {
      const w = window as unknown as { __touch: boolean };
      w.__touch = false;
      const own = window.matchMedia.bind(window);
      window.matchMedia = (q: string) => {
        const list = own(q);
        if (q !== query) return list;
        return new Proxy(list, {
          get: (target, key): unknown => {
            if (key === "matches") return w.__touch;
            const value: unknown = Reflect.get(target, key, target);
            return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
          },
        });
      };
    }, TOUCH_PRIMARY_QUERY));
    const setTouch = (on: boolean) => page.evaluate((v) => ((window as unknown as { __touch: boolean }).__touch = v), on);
    try {
      const toggle = editToolsToggle(page);
      const barColumns = page.locator(".dash-top .bar").getByLabel("Colonnes");
      await enterEdit(page);
      await expect(toggle, "a mouse: open").toHaveAttribute("aria-expanded", "true");
      await expect(barColumns, "a mouse: the settings in the bar").toBeVisible();
      await leaveEdit(page);
      await setTouch(true);
      await enterEdit(page);
      await expect(toggle, "a finger now: folded").toHaveAttribute("aria-expanded", "false");
      await expect(barColumns, "a finger: the settings fold with the tools").toHaveCount(0);
      // during the edit, nothing follows the pointer
      await setTouch(false);
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(barColumns).toHaveCount(0);
      await expect(page.locator(".dash-manage").getByLabel("Colonnes")).toBeVisible();
    } finally {
      await close(page);
    }
  });

  test("on a touch screen, folding from a focused « Nom » leaves the focus on « Outils », not on the page", async ({ browser }) => {
    const page = await open(browser, { width: 820, height: 1180 }, true);
    try {
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await toggle.tap();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await nameField(page).focus();
      await expect(nameField(page)).toBeFocused();
      await toggle.tap();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(toggle, "the focus stays on the toggle").toBeFocused();
    } finally {
      await close(page);
    }
  });

  test("iPad upright: folded at the start, a 44 px toggle, and the grid gets far more of the window", async ({ browser }) => {
    const page = await open(browser, { width: 820, height: 1180 }, true);
    try {
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      const box = (await toggle.boundingBox())!;
      expect(box.height, "as high as a finger").toBeGreaterThanOrEqual(43.5);
      expect(box.width, "as wide as a finger").toBeGreaterThanOrEqual(43.5);
      const folded = await gridInView(page);
      await toggle.click();
      await expect(palette(page)).toBeVisible();
      const opened = await gridInView(page);
      // measured on 2026-12-03: 1062 px folded, 604 open
      expect(folded - opened, "px of grid gained by folding").toBeGreaterThan(400);
      expect(folded, "most of the window is grid").toBeGreaterThan(1180 * 0.8);
    } finally {
      await close(page);
    }
  });

  test("iPad upright, folded: a widget held gets its panel at the lift; the toggle does nothing while a finger holds it", async ({ browser, browserName }) => {
    test.skip(browserName !== "chromium", "real touches through the Chrome DevTools Protocol");
    const page = await open(browser, { width: 820, height: 1180 }, true);
    try {
      const cdp = await page.context().newCDPSession(page);
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      const cell = page.locator(".dgrid .cell", { hasText: "Attrape-moi" });
      const before = (await cell.boundingBox())!;
      await touchAt(cdp, "touchStart", await centre(page, '[data-widget="grab"]'));
      await page.waitForTimeout(700);
      // held: pressed by the other hand (or a stray tap), the toggle changes nothing, nothing moves under the finger
      await toggle.evaluate((el: HTMLElement) => el.click());
      await page.waitForTimeout(100);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      expect(Math.abs((await cell.boundingBox())!.y - before.y)).toBeLessThan(1);
      await expect(page.locator(".dashboards section.editor")).toHaveCount(0);
      await lift(cdp);
      // the finger gone: the panel comes, outside what folds; the toggle works again
      await expect(page.locator(".dashboards section.editor")).toBeVisible();
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(page.locator(".dashboards section.editor")).toBeVisible();
    } finally {
      await close(page);
    }
  });

  test("a chip carried over the bar is not dropped; the toggle does nothing while a chip is carried", async ({ browser }) => {
    const page = await open(browser, { width: 1280, height: 600 }, false);
    try {
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      const chip = page.locator(".palette .chips:not(.bound) .chip").first();
      await expect(chip).toBeVisible();
      const cells = await page.locator(".dgrid .cell").count();
      const box = (await chip.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      const bar = (await page.locator(".dash-top .bar .tab").first().boundingBox())!;
      await page.mouse.move(bar.x + bar.width + 40, bar.y + bar.height / 2, { steps: 10 });
      await expect(page.locator(".drag-ghost")).toBeVisible();
      await toggle.evaluate((el: HTMLElement) => el.click());
      await expect(toggle, "nothing folds under a carried chip").toHaveAttribute("aria-expanded", "true");
      await page.mouse.up();
      await expect(page.locator(".drag-ghost")).toHaveCount(0);
      await page.waitForTimeout(200);
      await expect(page.locator(".dgrid .cell"), "dropped over the bar: nothing added").toHaveCount(cells);
    } finally {
      await close(page);
    }
  });
});
