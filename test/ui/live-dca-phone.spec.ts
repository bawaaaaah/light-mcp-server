import { expect, test, type Browser, type Page } from "@playwright/test";

/**
 * A DCA on a phone and on a tablet (docs/specs/ui-dashboards.md, decision of 2026-12-01): a phone stays a phone held
 * sideways, the rails of a row line up, the limits are always written on a phone, and the level is never swapped for
 * the limits. Safari's engine with a finger, the browser of the stage phones and tablets. Everything changed on the shared
 * server is put back in a `finally`.
 */

const PORT = Number(process.env.UI_PORT ?? 8799);

test.skip(({ browserName }) => browserName !== "webkit", "written for Safari's engine with a finger (the webkit project)");

type Widget = { id: string; kind: string; x: number; y: number; w: number; h: number; target?: string; label?: string };
type Dashboard = { id: string; name: string; columns: number; widgets: Widget[] };
type Limits = { min: number; max: number; mode?: "scale" };

/** A command as the desk (the master token): the set-up of a test, never what the page under test does. */
async function desk(page: Page, name: string, args: unknown = {}): Promise<unknown> {
  const res = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data: args });
  return ((await res.json()) as { result: unknown }).result;
}

/** A signed-in régisseur on a touch window of this size (a phone below 600 px wide or 500 px high). */
async function touch(browser: Browser, width: number, height: number): Promise<Page> {
  const ctx = await browser.newContext({ hasTouch: true, isMobile: width < 600 || height < 500, viewport: { width, height }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
  const page = await ctx.newPage();
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button[type=submit]").click();
  await expect(page.locator("header.top")).toBeVisible();
  return page;
}

/**
 * Runs `body` on a dashboard « Revue » of DCAs, each its own group (name, limits), placed side by side on the first rows
 * (`w` x `h` cells); the groups and the dashboards are put back afterwards.
 */
async function withDcas(page: Page, dcas: { name: string; limits?: Limits; w?: number; h?: number; label?: string }[], body: () => Promise<void>): Promise<void> {
  const saved = (await desk(page, "dashboard.list")) as Dashboard[];
  const ids = dcas.map((_, i) => `livedca-${i}`);
  try {
    for (const [i, d] of dcas.entries()) {
      await desk(page, "group.put", { group: { id: ids[i], name: d.name, members: { fixtures: ["bar-0"], looks: [], groups: [] }, master: { level: 0.5, mute: false }, exclusive: false, presets: { included: [], excluded: [] }, ...(d.limits ? { limits: d.limits } : {}) } });
    }
    let x = 0;
    const widgets = dcas.map((d, i) => {
      const w = { id: `w${i}`, kind: "group-fader", target: ids[i], x, y: 0, w: d.w ?? 1, h: d.h ?? 4, ...(d.label ? { label: d.label } : {}) };
      x += w.w;
      return w;
    });
    await desk(page, "dashboard.put", { dashboard: { id: "revue", name: "Revue", columns: 12, widgets } });
    await page.reload();
    await page.locator(".dashboards .bar .tab", { hasText: "Revue" }).click();
    await expect(page.locator(".dgrid .cell .fader")).toHaveCount(dcas.length);
    await page.waitForTimeout(300); // the cells measured (ResizeObserver)
    await body();
  } finally {
    for (const d of (await desk(page, "dashboard.list")) as Dashboard[]) if (!saved.some((s) => s.id === d.id)) await desk(page, "dashboard.delete", { id: d.id });
    for (const d of saved) await desk(page, "dashboard.put", { dashboard: d });
    for (const id of ids) await desk(page, "group.delete", { id, force: true });
  }
}

const LONG = "Contres bleus et rouges du fond";
const CLAMP: Limits = { min: 0.1, max: 0.9 };
const SCALE: Limits = { min: 0.2, max: 1, mode: "scale" };

/** The boxes of each DCA's rail, M and F, in the order of the page. */
const boxes = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll(".dgrid .cell .fader")].map((f) => {
      const r = (sel: string) => {
        const b = f.querySelector(sel)!.getBoundingClientRect();
        return { top: b.top, bottom: b.bottom, left: b.left, width: b.width, height: b.height };
      };
      return { track: r(".track"), mute: r("button.mute"), flash: r("button.flash") };
    }),
  );

test("a phone held sideways (844 x 390) keeps the phone's layout: a rail of 100 px, the limits written, M and F side by side", async ({ browser }) => {
  const page = await touch(browser, 844, 390);
  try {
    await withDcas(page, [{ name: "Face" }, { name: LONG, limits: CLAMP }, { name: "Latéraux", limits: SCALE }, { name: "Douche" }], async () => {
      const grid = page.locator(".dgrid");
      await expect(grid).not.toHaveClass(/\bfine\b/); // the phone's grid, in reading order
      const columns = await grid.evaluate((g) => getComputedStyle(g).gridTemplateColumns.split(" ").length);
      expect(columns, "as many columns of 88 px as fit sideways").toBeGreaterThanOrEqual(8);
      for (const [i, b] of (await boxes(page)).entries()) {
        expect(b.track.height, `DCA ${i}: the rail`).toBeGreaterThanOrEqual(100);
        expect(Math.abs(b.mute.top - b.flash.top), `DCA ${i}: M and F on one row`).toBeLessThanOrEqual(1);
      }
      // the limits in text, on their own line, ↕ included
      const limits = page.locator(".dgrid .cell .fader .limits:not(.empty)");
      await expect(limits.nth(0)).toBeVisible();
      await expect(limits.nth(0)).toHaveText("10–90 %");
      await expect(limits.nth(1)).toBeVisible();
      await expect(limits.nth(1)).toHaveText("20–100 % ↕");
      // « ↕ » is named in words, and says them to a finger
      const mark = limits.nth(1).getByRole("button", { name: "course réduite" });
      await expect(mark).toBeVisible();
      // its target never takes a touch meant for M or F, just under it
      const under = await mark.evaluate((el) => {
        const fader = el.closest(".fader")!;
        const g = el.getBoundingClientRect();
        const top = fader.querySelector("button.mute")!.getBoundingClientRect().top;
        return [1, 3, 6].map((dy) => document.elementFromPoint(g.left + g.width / 2, top + dy)?.closest("button")?.className ?? "");
      });
      for (const hit of under) expect(hit, "under the glyph, the top of M or F").toMatch(/^(mute|flash)/);
      await mark.tap();
      const tip = page.locator(".scale-tip:popover-open");
      await expect(tip).toBeVisible();
      await expect(tip).toContainText("Course réduite : toute la course du fader va de 20 à 100 %.");
      const box = (await tip.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(844);
      // the described fader says it too
      const described = await page.locator(".dgrid .cell").nth(2).locator("input[type=range]").evaluate((el) => document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent ?? "");
      expect(described).toBe("Limites : 20–100 %, course réduite");
    });
  } finally {
    await page.context().close();
  }
});

test("upright (390 x 844), the rails of DCAs of the same size in one row have the same top and bottom", async ({ browser }) => {
  const page = await touch(browser, 390, 844);
  try {
    // a short name and a long one, no limits, limits, limits with ↕: what made the rails differ
    await withDcas(page, [{ name: "Face" }, { name: LONG, limits: CLAMP }, { name: "Douche", limits: SCALE }, { name: "Lyres", label: "Lyres jardin et cour du fond" }], async () => {
      await expect(page.locator(".dgrid")).not.toHaveClass(/\bfine\b/);
      const tracks = (await boxes(page)).map((b) => b.track);
      expect(new Set(tracks.map((t) => Math.round(t.top / 40))).size, "the four DCAs share a row").toBe(1);
      for (const [i, t] of tracks.entries()) {
        expect(Math.abs(t.top - tracks[0]!.top), `DCA ${i}: the rail's top`).toBeLessThanOrEqual(1);
        expect(Math.abs(t.bottom - tracks[0]!.bottom), `DCA ${i}: the rail's bottom`).toBeLessThanOrEqual(1);
      }
    });
  } finally {
    await page.context().close();
  }
});

test("on a tablet (820 x 1180) the level is never replaced by the limits when touched, and is not a stop of the keyboard", async ({ browser }) => {
  const page = await touch(browser, 820, 1180);
  try {
    // the narrowest DCA with the widest limits: where the limits fit neither on their line nor beside the level
    await withDcas(page, [{ name: LONG, limits: SCALE, h: 3 }, { name: LONG, limits: CLAMP, h: 3 }], async () => {
      await expect(page.locator(".dgrid")).toHaveClass(/\bfine\b/); // a tablet, not a phone
      const quiet = page.locator(".dgrid .cell .fader.limits-quiet");
      expect(await quiet.count(), "the case is reached: the limits only in the marks and the titles").toBeGreaterThan(0);
      for (let i = 0; i < 2; i++) {
        const fader = page.locator(".dgrid .cell .fader").nth(i);
        const level = fader.locator(".level-line");
        await expect(level).not.toHaveAttribute("tabindex");
        await expect(level).not.toHaveAttribute("role");
        await level.tap();
        await page.waitForTimeout(150);
        await expect(fader.locator(".level-num"), `DCA ${i}: the level stays`).toBeVisible();
        await expect(fader.locator(".level-num")).toHaveText("50%");
        await expect(level).not.toBeFocused();
        if (await fader.evaluate((f) => f.classList.contains("limits-quiet"))) await expect(fader.locator(".limits-inline"), `DCA ${i}: no range in its place`).toBeHidden();
        // from the fader, Tab goes to M, never to the level
        await fader.locator("input[type=range]").focus();
        await page.keyboard.press("Tab");
        expect(await page.evaluate(() => document.activeElement?.className ?? ""), `DCA ${i}: Tab from the fader`).not.toContain("level-line");
        expect(await level.evaluate((el) => el.tabIndex), `DCA ${i}: the level's tab index`).toBe(-1);
        // the limits are still said: the rail's marks (clamp), the level's title, the fader's description
        await expect(fader.locator(".value.dca")).toHaveAttribute("title", /Limites : (20–100 %, course réduite|10–90 %)/);
      }
    });
  } finally {
    await page.context().close();
  }
});

for (const [width, height] of [
  [360, 780],
  [390, 844],
  [844, 390],
] as const) {
  test(`M and F of a DCA are 44 px wide at least (${width} x ${height})`, async ({ browser }) => {
    const page = await touch(browser, width, height);
    try {
      await withDcas(page, [{ name: "Face" }, { name: LONG, limits: CLAMP }, { name: "Douche", limits: SCALE }, { name: "Lyres" }], async () => {
        for (const [i, b] of (await boxes(page)).entries()) {
          expect(b.mute.width, `DCA ${i}: M`).toBeGreaterThanOrEqual(44);
          expect(b.flash.width, `DCA ${i}: F`).toBeGreaterThanOrEqual(44);
          expect(b.mute.height, `DCA ${i}: M's height`).toBeGreaterThanOrEqual(44);
          expect(Math.abs(b.mute.top - b.flash.top), `DCA ${i}: side by side`).toBeLessThanOrEqual(1);
        }
        // and the page does not scroll sideways for them
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      });
    } finally {
      await page.context().close();
    }
  });
}
