import type { Browser, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";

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

test("a phone held sideways (844 x 390) keeps the phone's layout: 8 columns, a rail of 100 px, the limits written, a wide widget on the whole row", async ({ browser }) => {
  const page = await touch(browser, 844, 390);
  try {
    await withDcas(page, [{ name: "Face" }, { name: LONG, limits: CLAMP }, { name: "Latéraux", limits: SCALE }, { name: "Douche" }, { name: "Large", w: 12 }], async () => {
      const grid = page.locator(".dgrid");
      await expect(grid).not.toHaveClass(/\bfine\b/); // the phone's grid, in reading order
      const columns = await grid.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
      expect(columns, "8 columns sideways").toBe(8);
      for (const [i, b] of (await boxes(page)).entries()) {
        expect(b.track.height, `DCA ${i}: the rail`).toBeGreaterThanOrEqual(100);
        expect(Math.abs(b.mute.top - b.flash.top), `DCA ${i}: M and F on one row`).toBeLessThanOrEqual(1);
      }
      // a widget as wide as the dashboard takes the whole row
      const [gridBox, wide] = await Promise.all([grid.boundingBox(), page.locator(".dgrid .cell").nth(4).boundingBox()]);
      expect(Math.abs(wide!.x - gridBox!.x), "the wide widget starts the row").toBeLessThanOrEqual(1);
      expect(Math.abs(wide!.x + wide!.width - (gridBox!.x + gridBox!.width)), "and ends it").toBeLessThanOrEqual(1);
      // the limits in text, on their own line, ↕ included
      const limits = page.locator(".dgrid .cell .fader .limits:not(.empty)");
      await expect(limits.nth(0)).toBeVisible();
      await expect(limits.nth(0)).toHaveText("10–90 %");
      await expect(limits.nth(1)).toBeVisible();
      await expect(limits.nth(1)).toHaveText("20–100 % ↕");
      // « ↕ » is named in words, and says them to a finger
      const mark = limits.nth(1).getByRole("button", { name: "course réduite" });
      await expect(mark).toBeVisible();
      await mark.tap();
      const tip = page.locator(".scale-tip:popover-open");
      await expect(tip).toBeVisible();
      await expect(tip).toContainText("Course réduite : toute la course du fader va de 20 à 100 %.");
      // the described fader says it too
      const described = await page.locator(".dgrid .cell").nth(2).locator("input[type=range]").evaluate((el) => document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent ?? "");
      expect(described).toBe("Limites : 20–100 %, course réduite");
    });
  } finally {
    await page.context().close();
  }
});

for (const [width, height] of [
  [844, 390],
  [390, 844],
] as const) {
  test(`the target of « ↕ » takes nothing from M, F or the next cell, and its bubble stays on the screen (${width} x ${height})`, async ({ browser }) => {
    const page = await touch(browser, width, height);
    try {
      // a full row, a ↕ every other cell (the widest limits) and limits without ↕ between: the next cell has no target of
      // its own, so a target that went past its cell's side would answer there; the last ↕ is in the row's last column
      const last = width > 600 ? 8 : 4;
      const dcas = Array.from({ length: last }, (_, i) => ({ name: `DCA ${i + 1}`, limits: i % 2 === (last - 1) % 2 ? SCALE : CLAMP }));
      await withDcas(page, dcas, async () => {
        const marks = page.locator(".dgrid .cell .fader .limits .scale-mark");
        await expect(marks).toHaveCount(last / 2);
        for (const k of [0, last / 2 - 2]) {
          const probe = await marks.nth(k).evaluate((el) => {
            const cell = el.closest(".cell")!.getBoundingClientRect();
            const g = el.getBoundingClientRect();
            const top = el.closest(".fader")!.querySelector("button.mute")!.getBoundingClientRect().top;
            const hitAt = (x: number, py: number) => {
              const hit = document.elementFromPoint(x, py);
              return hit?.closest(".scale-mark") === el ? "this arrow" : (hit?.closest("button")?.className ?? hit?.className ?? "");
            };
            const y = g.top + g.height / 2;
            // just past the cell's right edge, at the glyph's height: the next cell, never this arrow
            const line = el.closest(".limits")!.getBoundingClientRect();
            return { line: [line.left + 3, line.right - 3].map((x) => hitAt(x, y)), right: [1, 2, 4].map((dx) => hitAt(cell.right + dx, y)), under: [1, 3, 6].map((dy) => hitAt(g.left + g.width / 2, top + dy)) };
          });
          for (const hit of probe.right) expect(hit, `DCA ${k + 1}: right of its cell`).not.toBe("this arrow");
          for (const hit of probe.under) expect(hit, `DCA ${k + 1}: under the glyph, the top of M or F`).toMatch(/^(mute|flash)/);
          // and the whole line of limits answers for it, end to end (a target bound to its line, not to the glyph)
          for (const hit of probe.line) expect(hit, `DCA ${k + 1}: the line of limits is the target`).toBe("this arrow");
        }
        // the last arrow at the bottom of the window (the window ends 12 px under it): its bubble opens above it, inside the window
        const mark = marks.nth(last / 2 - 1);
        await mark.evaluate((el) => el.scrollIntoView({ block: "center" }));
        const before = (await mark.boundingBox())!;
        const low = Math.ceil(before.y + before.height + 12);
        await page.setViewportSize({ width, height: low });
        await page.waitForTimeout(300);
        const at = (await mark.boundingBox())!;
        expect(at.y + at.height, "the arrow sits at the bottom of the window").toBeGreaterThan(low - 30);
        await mark.tap();
        const tip = page.locator(".scale-tip:popover-open");
        await expect(tip).toBeVisible();
        await expect(tip).toHaveCSS("visibility", "visible");
        const box = (await tip.boundingBox())!;
        expect(box.y, "inside the window's top").toBeGreaterThanOrEqual(0);
        expect(box.y + box.height, "inside the window's bottom").toBeLessThanOrEqual(low);
        expect(box.y + box.height, "above its arrow").toBeLessThanOrEqual(at.y);
        expect(box.x, "inside the window's left").toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, "inside the window's right").toBeLessThanOrEqual(width);
      });
    } finally {
      await page.context().close();
    }
  });
}

test("sideways at 780 x 360 with a notch's 44 px a side, M and F keep 44 px: the grid scrolls sideways, the page does not", async ({ browser }) => {
  const page = await touch(browser, 780, 360);
  try {
    const dcas = Array.from({ length: 8 }, (_, i) => ({ name: `DCA ${i + 1}` }));
    await withDcas(page, dcas, async () => {
      // the safe areas of a notched phone (env() is not emulated): the margin they would give, 44 px a side
      await page.addStyleTag({ content: "main { padding-inline: 44px !important; }" });
      await page.waitForTimeout(300);
      const columns = await page.locator(".dgrid").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").map(Number.parseFloat));
      expect(columns.length, "8 columns sideways").toBe(8);
      for (const w of columns) expect(w, "a column").toBeGreaterThanOrEqual(88);
      for (const [i, b] of (await boxes(page)).entries()) {
        expect(b.mute.width, `DCA ${i + 1}: M`).toBeGreaterThanOrEqual(44);
        expect(b.flash.width, `DCA ${i + 1}: F`).toBeGreaterThanOrEqual(44);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth), "the page").toBeLessThanOrEqual(780);
    });
  } finally {
    await page.context().close();
  }
});

test("a short upright phone screen (390 x 480) keeps the upright layout: 4 columns, the upright margin", async ({ browser }) => {
  const page = await touch(browser, 390, 480);
  try {
    await withDcas(page, [{ name: "Face" }, { name: "Douche" }, { name: "Large", w: 6 }], async () => {
      await expect(page.locator(".dgrid")).not.toHaveClass(/\bfine\b/);
      expect(await page.locator(".dgrid").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length), "4 columns").toBe(4);
      const margin = await page.locator("main").evaluate((el) => ({ left: Number.parseFloat(getComputedStyle(el).paddingLeft), em: Number.parseFloat(getComputedStyle(el).fontSize) }));
      expect(Math.abs(margin.left - 0.6 * margin.em), "the upright margin (0.6em), not the sideways one (1em)").toBeLessThanOrEqual(0.5);
    });
  } finally {
    await page.context().close();
  }
});

test("at 375 px on a finger, the Live's small buttons are 44 px: « ↶ Revenir », the Tap's microphone and « ↺ »", async ({ browser }) => {
  const page = await touch(browser, 375, 812);
  const saved = (await desk(page, "dashboard.list")) as Dashboard[];
  try {
    await desk(page, "dashboard.put", { dashboard: { id: "revue", name: "Revue", columns: 12, widgets: [
      { id: "p", kind: "panic", x: 0, y: 0, w: 4, h: 1 },
      { id: "t", kind: "tap", x: 0, y: 1, w: 4, h: 1 },
      { id: "t2", kind: "tap", x: 0, y: 2, w: 2, h: 1 },
    ] } });
    await page.reload();
    await page.locator(".dashboards .bar .tab", { hasText: "Revue" }).click();
    await desk(page, "panic"); // « ↶ Revenir » shows for a minute after a Panic
    await expect(page.locator(".panic-undo")).toBeVisible();
    // « ↺ » shows only while Ableton's clock runs unfollowed: the same button, with the class Tap.tsx puts on its cell
    await page.evaluate(() => {
      for (const cell of document.querySelectorAll(".tap-cell")) {
        cell.classList.add("with-midi");
        const b = document.createElement("button");
        b.className = "to-midi";
        b.type = "button";
        b.innerHTML = '↺ <span class="word">MIDI</span>';
        cell.appendChild(b);
      }
    });
    await page.waitForTimeout(200);
    const sizes = await page.evaluate(() =>
      [".panic-undo", ".tap-cell > .mic", ".tap-cell > .to-midi"].flatMap((sel) =>
        [...document.querySelectorAll<HTMLElement>(sel)]
          .filter((el) => getComputedStyle(el).display !== "none")
          .map((el) => {
            const r = el.getBoundingClientRect();
            const cell = el.closest(".cell")!.getBoundingClientRect();
            return { what: `${sel} in ${el.closest("[data-widget]")?.getAttribute("data-widget")}`, w: r.width, h: r.height, inside: r.left >= cell.left - 0.5 && r.right <= cell.right + 0.5 };
          }),
      ),
    );
    expect(sizes.length, "Revenir, a microphone, two « ↺ »").toBeGreaterThanOrEqual(4);
    for (const s of sizes) {
      expect(s.w, `${s.what}: width`).toBeGreaterThanOrEqual(44);
      expect(s.h, `${s.what}: height`).toBeGreaterThanOrEqual(44);
      expect(s.inside, `${s.what}: inside its cell`).toBe(true);
    }
  } finally {
    await desk(page, "panic.undo");
    for (const d of (await desk(page, "dashboard.list")) as Dashboard[]) if (!saved.some((s) => s.id === d.id)) await desk(page, "dashboard.delete", { id: d.id });
    for (const d of saved) await desk(page, "dashboard.put", { dashboard: d });
    await page.context().close();
  }
});

test("the bubble of « ↕ » closes when the phone is turned", async ({ browser }) => {
  const page = await touch(browser, 844, 390);
  try {
    await withDcas(page, [{ name: "Latéraux", limits: SCALE }], async () => {
      await page.locator(".dgrid .limits .scale-mark").tap();
      const tip = page.locator(".scale-tip:popover-open");
      await expect(tip).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(tip, "closed: placed for the old window, it would float away from its arrow").toHaveCount(0);
    });
  } finally {
    await page.context().close();
  }
});

test("a small phone held sideways (480 x 320): a wide widget takes the whole row, the page does not scroll sideways", async ({ browser }) => {
  const page = await touch(browser, 480, 320);
  try {
    await withDcas(page, [{ name: "Face" }, { name: "Large", w: 6 }, { name: "Plus large", w: 12 }, { name: "Douche", w: 2 }], async () => {
      const grid = page.locator(".dgrid");
      await expect(grid).not.toHaveClass(/\bfine\b/);
      // fewer than 6 columns of 88 px fit (5): the case where a 6-wide widget made an implicit column
      const fit = Math.floor(((await grid.boundingBox())!.width + 2) / 89);
      expect(fit, "the columns of 88 px that fit").toBeLessThan(6);
      // no implicit column added for a widget wider than the row (its tracks would be listed beyond those that fit)
      const tracks = await grid.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
      expect(tracks, "the grid's columns: only those that fit").toBe(fit);
      const g = (await grid.boundingBox())!;
      for (const k of [1, 2]) {
        const cell = (await page.locator(".dgrid .cell").nth(k).boundingBox())!;
        expect(Math.abs(cell.x - g.x), `widget ${k + 1}: starts the row`).toBeLessThanOrEqual(1);
        expect(Math.abs(cell.x + cell.width - (g.x + g.width)), `widget ${k + 1}: ends the row`).toBeLessThanOrEqual(1);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth), "the page").toBeLessThanOrEqual(480);
      expect(await page.locator(".dgrid-scroll").evaluate((el) => el.scrollWidth - el.clientWidth), "the grid's own scroll").toBeLessThanOrEqual(0);
    });
  } finally {
    await page.context().close();
  }
});

test("editing on a phone held sideways (844 x 390): the cells keep the finger's rows, nothing of a DCA is cut", async ({ browser }) => {
  const page = await touch(browser, 844, 390);
  try {
    await withDcas(page, [{ name: "Face" }, { name: LONG, limits: CLAMP }, { name: "Latéraux", limits: SCALE }, { name: "Douche", h: 3 }], async () => {
      await page.getByRole("button", { name: "Modifier la disposition" }).click();
      await expect(page.locator(".dgrid.fine.editing")).toBeVisible();
      await page.locator(".dgrid .cell").first().evaluate((el) => el.scrollIntoView({ block: "center" }));
      const cut = await page.evaluate(() =>
        [...document.querySelectorAll(".dgrid .cell")].flatMap((cell, i) => {
          const c = cell.getBoundingClientRect();
          return [...cell.querySelectorAll(".row button, .dca-label, .level-line, .track")]
            .filter((el) => getComputedStyle(el).display !== "none")
            .map((el) => ({ el, r: el.getBoundingClientRect() }))
            .filter(({ r }) => r.left < c.left - 0.5 || r.right > c.right + 0.5 || r.top < c.top - 0.5 || r.bottom > c.bottom + 0.5)
            .map(({ el }) => `DCA ${i + 1}: ${el.className || el.tagName}`);
        }),
      );
      expect(cut, "M, F, the name, the level and the rail inside their cell").toEqual([]);
      for (const [i, b] of (await boxes(page)).entries()) {
        expect(b.mute.height, `DCA ${i}: M whole`).toBeGreaterThanOrEqual(44);
        expect(b.flash.height, `DCA ${i}: F whole`).toBeGreaterThanOrEqual(44);
      }
    });
  } finally {
    await page.context().close();
  }
});

test("a tablet held sideways with its keyboard up (1180 x 480) stays a tablet, a phone sideways (844 x 390) is a phone", async ({ browser }) => {
  for (const [width, height, phone] of [
    [1180, 480, false],
    [844, 390, true],
  ] as const) {
    const page = await touch(browser, width, height);
    try {
      await withDcas(page, [{ name: "Face" }], async () => {
        if (phone) await expect(page.locator(".dgrid")).not.toHaveClass(/\bfine\b/);
        else await expect(page.locator(".dgrid")).toHaveClass(/\bfine\b/);
        // a tablet's bar sits closer (0.35em, styles.css), as the CSS says it too
        const bar = await page.locator(".dashboards .bar").evaluate((el) => ({ gap: Number.parseFloat(getComputedStyle(el).columnGap), em: Number.parseFloat(getComputedStyle(el).fontSize) }));
        if (!phone) expect(Math.abs(bar.gap - 0.35 * bar.em), `${width} x ${height}: a tablet's bar`).toBeLessThanOrEqual(0.5);
      });
    } finally {
      await page.context().close();
    }
  }
});

test("a phone's page keeps its side margin clear of the safe areas (a notch, rounded corners)", async ({ browser }) => {
  const page = await touch(browser, 844, 390);
  try {
    // the margin as written for each phone: env() cannot be emulated, so the rule is read where the browser keeps it
    const rules = await page.evaluate(() => {
      const found: string[] = [];
      const walk = (list: CSSRuleList, media: string) => {
        for (const rule of [...list]) {
          if (rule instanceof CSSMediaRule) walk(rule.cssRules, rule.conditionText);
          else if (rule instanceof CSSStyleRule && rule.selectorText === "main" && matchMedia(media || "all").matches) {
            const left = rule.style.getPropertyValue("padding-inline-start") || rule.style.getPropertyValue("padding-left") || rule.style.getPropertyValue("padding-inline");
            if (left) found.push(left);
          }
        }
      };
      for (const sheet of [...document.styleSheets]) {
        try {
          walk(sheet.cssRules, "");
        } catch {
          // a sheet from elsewhere: not ours
        }
      }
      return found;
    });
    expect(rules.at(-1), "the last margin that applies to a phone held sideways").toMatch(/max\(1em, env\(safe-area-inset-left/);
    expect(await page.locator("main").evaluate((el) => Number.parseFloat(getComputedStyle(el).paddingLeft))).toBeGreaterThanOrEqual(15);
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
