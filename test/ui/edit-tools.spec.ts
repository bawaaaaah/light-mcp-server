import type { Browser, CDPSession, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { editToolsToggle } from "./nav.js";

/**
 * The edit tools of a dashboard fold away under the bar's « Outils » (docs/specs/ui-dashboards.md, « Outils
 * repliables »): the name, settings and palette are hidden, the bar (undo, redo, save, quit) and the chosen widget's
 * panel stay. Folded at the start of edit mode when, open, they would take more than 40 % of the window's height, open
 * otherwise; the user's choice is kept by the device and wins after that. The toggle does nothing while a widget or a
 * chip is held. Each test makes its own dashboard and removes it.
 */

const DASH = "edit-tools-dash";

async function signIn(browser: Browser, viewport: { width: number; height: number }, touch: boolean): Promise<Page> {
  const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, locale: "fr-FR" });
  const page = await context.newPage();
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button[type=submit]").click();
  await expect(page.locator("header.top")).toBeVisible();
  await api(page, "dashboard.put", { dashboard: { id: DASH, name: "Outils repliables", columns: 12, widgets: [{ id: "grab", kind: "label", label: "Attrape-moi", x: 0, y: 0, w: 3, h: 1 }, { id: "far", kind: "label", label: "Tout en bas", x: 0, y: 30, w: 3, h: 1 }] } });
  await page.reload();
  await page.locator(".dash-top .bar .tab", { hasText: "Outils repliables" }).click();
  return page;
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

async function close(page: Page): Promise<void> {
  await api(page, "dashboard.delete", { id: DASH }).catch(() => undefined);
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
const touchAt = (cdp: CDPSession, type: "touchStart" | "touchMove", at: Point) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: [{ ...at, id: 1 }] });
const lift = (cdp: CDPSession) => cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

test.describe("dashboard edit tools, folded or open", () => {
  test("a tall window starts with the tools open; « Outils » folds and opens them, says so, and from the keyboard", async ({ browser }) => {
    const page = await signIn(browser, { width: 1440, height: 1100 }, false);
    try {
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(toggle).toHaveAttribute("aria-controls", "dash-edit-tools");
      await expect(page.locator("#dash-edit-tools")).toBeVisible();
      await expect(nameField(page)).toBeVisible();
      await expect(palette(page)).toBeVisible();
      await expect(page.getByLabel("Colonnes")).toBeVisible();
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(nameField(page)).toBeHidden();
      await expect(palette(page)).toBeHidden();
      await expect(page.getByLabel("Colonnes")).toBeHidden();
      // the bar stays: undo, redo, save, quit
      for (const label of ["Défaire", "Rétablir", "Enregistrer", "Quitter sans enregistrer"]) await expect(page.locator(".dash-top .bar").getByRole("button", { name: label, exact: true })).toBeVisible();
      // the keyboard: reached by Tab from the dashboards' tabs before it, Enter and Space open and fold
      await page.locator(".dash-top .bar .tab").last().focus();
      await page.keyboard.press("Tab");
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

  test("a short window starts with the tools folded, a tall one open; the choice made is kept by the device and wins", async ({ browser }) => {
    const page = await signIn(browser, { width: 1280, height: 600 }, false);
    try {
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(palette(page)).toBeHidden();
      await leaveEdit(page);
      // the same device, taller: nothing chosen yet, the window decides again at the next edit
      await page.setViewportSize({ width: 1280, height: 1200 });
      await enterEdit(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await leaveEdit(page);
      // short again, the user opens them: kept, over a reload, and wins over the short window
      await page.setViewportSize({ width: 1280, height: 600 });
      await enterEdit(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      expect(await page.evaluate(() => localStorage.getItem("dashboardToolsOpen"))).toBe("true");
      await leaveEdit(page);
      await page.reload();
      await page.locator(".dash-top .bar .tab", { hasText: "Outils repliables" }).click();
      await enterEdit(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(palette(page)).toBeVisible();
      // and folded by choice on the tall window: kept too
      await toggle.click();
      await leaveEdit(page);
      await page.setViewportSize({ width: 1280, height: 1200 });
      await enterEdit(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
    } finally {
      await close(page);
    }
  });

  test("without storage (blocked), the tools still fold and open", async ({ browser }) => {
    const page = await signIn(browser, { width: 1280, height: 600 }, false);
    // blocked once signed in (the sign-in keeps its session there across the reload): the local storage only
    await page.evaluate(() => {
      const proto = Storage.prototype;
      const getItem = Object.getOwnPropertyDescriptor(proto, "getItem")!.value as (this: Storage, key: string) => string | null;
      const setItem = Object.getOwnPropertyDescriptor(proto, "setItem")!.value as (this: Storage, key: string, value: string) => void;
      const blocked = (store: Storage) => {
        if (store === window.localStorage) throw new DOMException("blocked", "SecurityError");
      };
      Storage.prototype.getItem = function (this: Storage, key: string) {
        blocked(this);
        return getItem.call(this, key);
      };
      Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
        blocked(this);
        setItem.call(this, key, value);
      };
    });
    try {
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(palette(page)).toBeVisible();
      expect(await page.evaluate(() => sessionStorage.getItem("token")), "still signed in").toBeTruthy();
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
    } finally {
      await close(page);
    }
  });

  test("iPad upright: folded at the start, a 44 px toggle, and the grid gets far more of the window", async ({ browser }) => {
    const page = await signIn(browser, { width: 820, height: 1180 }, true);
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
      const open = await gridInView(page);
      // measured on 2026-12-03: 1062 px folded, 604 open
      expect(folded - open, "px of grid gained by folding").toBeGreaterThan(400);
      expect(folded, "most of the window is grid").toBeGreaterThan(1180 * 0.8);
    } finally {
      await close(page);
    }
  });

  test("iPad upright, folded: a widget held gets its panel at the lift; the toggle does nothing while a finger holds it", async ({ browser }) => {
    const page = await signIn(browser, { width: 820, height: 1180 }, true);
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

  test("opened in one tap, a chip carried over the bar is not dropped; the toggle does nothing while a chip is carried", async ({ browser }) => {
    const page = await signIn(browser, { width: 1280, height: 600 }, false);
    try {
      await enterEdit(page);
      const toggle = editToolsToggle(page);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await toggle.click(); // one tap, and the palette is there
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
