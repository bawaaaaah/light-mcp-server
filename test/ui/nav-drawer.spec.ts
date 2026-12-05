import { devices, type Browser, type Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";

/**
 * The page drawer below 1000 px (phone, tablet in portrait), in WebKit with the iPhone and iPad profiles:
 * a one-line header with ☰ and « ◉ Live », the five groups in a drawer, closed by a choice, Escape, the
 * backdrop or a swipe, the focus kept inside and handed back to ☰, « ◉ Live » fixed at the bottom of the other
 * pages, « Compte » in place of ☰ for a volunteer.
 */
// the worker's browser is WebKit for this spec: its contexts are watched for native dialogs like any other spec's
test.use({ browserName: "webkit", trace: "off", screenshot: "off" });
test.setTimeout(90_000);
const base = `http://127.0.0.1:${process.env.UI_PORT ?? 8799}`;
let browser: Browser;
test.beforeAll(({ browser: workerBrowser }) => {
  browser = workerBrowser;
});

test("the worker's browser is WebKit, and a native dialog in it is caught by the shared fixture", async ({ nativeDialogs }) => {
  expect(browser.browserType().name()).toBe("webkit");
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.setContent("<body></body>");
    expect(await page.evaluate(() => confirm("Vraiment ?"))).toBe(false);
  } finally {
    await context.close();
  }
  expect(nativeDialogs).toEqual(["confirm: Vraiment ?"]);
  nativeDialogs.length = 0;
});

async function open(device: string, user: string, pin: string, viewport?: { width: number; height: number }): Promise<Page> {
  const context = await browser.newContext({ ...devices[device]!, ...(viewport && { viewport }), locale: "fr-FR", baseURL: base });
  const page = await context.newPage();
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption(user);
  await page.getByPlaceholder(/PIN/).fill(pin);
  await page.locator("form.pin-login button[type=submit]").click();
  await expect(page.locator("header.top")).toBeVisible();
  return page;
}
const burger = (page: Page) => page.getByRole("button", { name: "Ouvrir le menu" });
const drawer = (page: Page) => page.getByRole("dialog", { name: "Navigation" });

for (const device of ["iPhone 15", "iPad (gen 7)"]) {
  test(`${device}: one-line header, drawer with the five groups, choice, Escape, backdrop`, async () => {
    const page = await open(device, "regisseur", "1234");
    const header = page.locator("header.top");
    // one line, ☰ and ◉ Live big enough for a thumb, no strip of tabs left
    const box = (await header.boundingBox())!;
    expect(box.height).toBeLessThanOrEqual(72);
    const menu = (await burger(page).boundingBox())!;
    expect(menu.width).toBeGreaterThanOrEqual(44);
    expect(menu.height).toBeGreaterThanOrEqual(44);
    const live = page.locator("button.live-button"); // on the Live only: it says where we are, named « Live »
    await expect(live).toHaveAttribute("aria-current", "page");
    await expect(live).toHaveAccessibleName("Live"); // it says where we are, it does not promise to take us there
    expect(await page.evaluate("document.documentElement.scrollWidth")).toBeLessThanOrEqual(devices[device]!.viewport.width);
    await expect(drawer(page)).toBeHidden();
    // --chrome-top follows the header, and the Live's own bar sits under it
    const top = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--chrome-top")));
    expect(Math.abs(top - box.height)).toBeLessThan(2);

    await burger(page).click();
    await expect(drawer(page)).toBeVisible();
    await expect(page.locator(".nav-title")).toHaveText(["Jouer", "Concevoir", "Connecter", "Données", "Système"]);
    await expect(drawer(page).locator("button[aria-current=page]")).toHaveText("Live");
    for (const item of await drawer(page).locator("nav.pages button").all()) expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
    // the focus is inside, Tab keeps it there, Escape gives it back to ☰
    await expect(drawer(page).locator(":focus")).toHaveCount(1);
    for (let i = 0; i < 25; i++) await page.keyboard.press("Tab");
    await expect(drawer(page).locator(":focus")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(drawer(page)).toBeHidden();
    await expect(burger(page)).toBeFocused();

    // a choice goes there and closes the drawer; the header names the page; ◉ Live is one tap away
    await burger(page).click();
    await drawer(page).getByRole("button", { name: "Réglages" }).click();
    await expect(drawer(page)).toBeHidden();
    await expect(burger(page)).toBeFocused();
    await expect(page.locator(".page-title")).toHaveText("Réglages");
    await expect(live).toHaveCount(0); // the fixed « ◉ Live » at the bottom takes over on the other pages
    await page.locator("button.live-fab").click();
    await expect(page.locator(".page-title")).toHaveCount(0); // « ◉ Live » says it, the show's name keeps the room
    await expect(live).toHaveAttribute("aria-current", "page");
    await expect(page.locator("button.live-fab")).toHaveCount(0);

    // a tap on the backdrop closes it
    await burger(page).click();
    await page.mouse.click(devices[device]!.viewport.width - 8, 300);
    await expect(drawer(page)).toBeHidden();
    await page.context().close();
  });
}

test("iPhone 15: « ◉ Live » is fixed at the bottom of every page but the Live, and the show badge is finger-sized", async () => {
  const page = await open("iPhone 15", "regisseur", "1234");
  const fab = page.locator("button.live-fab");
  await expect(fab).toHaveCount(0); // nothing over the playing area
  const badge = (await page.locator("header.top .show-name").boundingBox())!;
  expect(badge.height).toBeGreaterThanOrEqual(44);
  expect(badge.x).toBeGreaterThan((await burger(page).boundingBox())!.x + 44); // kept apart from ☰
  await openPage(page, "Réglages");
  await expect(fab).toBeVisible();
  await expect(page.getByRole("button", { name: "Revenir au Live" })).toHaveCount(1); // the fixed button says what it does
  await expect(page.locator("button.live-button")).toHaveCount(0);
  const { width, height } = devices["iPhone 15"]!.viewport;
  const at = (await fab.boundingBox())!;
  expect(at.height).toBeGreaterThanOrEqual(44);
  expect(at.y + at.height).toBeLessThanOrEqual(height);
  expect(at.x + at.width).toBeLessThanOrEqual(width);
  expect(at.y).toBeGreaterThan(height / 2); // in the lower half, under the thumb
  await page.evaluate("window.scrollTo(0, document.body.scrollHeight)");
  expect(Math.round((await fab.boundingBox())!.y)).toBe(Math.round(at.y)); // fixed
  await fab.click();
  await expect(fab).toHaveCount(0);
  await expect(page.locator("button.live-button")).toHaveAttribute("aria-current", "page");
  await page.context().close();
});

test("iPad (gen 7): a drawer left open does not come back after a turn to landscape and back", async () => {
  const page = await open("iPad (gen 7)", "regisseur", "1234");
  await burger(page).click();
  await expect(drawer(page)).toBeVisible();
  await page.setViewportSize({ width: 1180, height: 820 }); // landscape: the side bar
  await expect(page.locator("button.menu-button")).toHaveCount(0);
  await page.setViewportSize({ width: 820, height: 1180 }); // portrait again
  await expect(burger(page)).toBeVisible();
  await expect(drawer(page)).toBeHidden();
  await expect(page.locator(".app")).not.toHaveClass(/drawer-open/);
  expect(await page.evaluate("document.querySelector('.main-col').inert")).toBe(false);
  await page.context().close();
});

test("iPhone 15 landscape: the drawer shows the pages as tiles, and its foot scrolls with them", async () => {
  const page = await open("iPhone 15 landscape", "regisseur", "1234");
  await burger(page).click();
  const tiles = await drawer(page).locator("nav.pages .tab").all();
  expect(tiles.length).toBe(14);
  const height = devices["iPhone 15 landscape"]!.viewport.height;
  const cols = new Set<number>();
  for (const tile of tiles) {
    const b = (await tile.boundingBox())!;
    expect(b.height).toBeGreaterThanOrEqual(47.5);
    cols.add(Math.round(b.x));
  }
  expect(cols.size).toBeGreaterThanOrEqual(3); // a grid, not one column
  await drawer(page).locator(".drawer-body").evaluate((el) => (el.scrollTop = el.scrollHeight));
  const out = (await drawer(page).getByRole("button", { name: "Quitter" }).boundingBox())!;
  expect(out.y + out.height).toBeLessThanOrEqual(height);
  await page.context().close();
});

test("iPhone 15: a swipe to the left closes the drawer, a short drag does not", async () => {
  const page = await open("iPhone 15", "regisseur", "1234");
  await burger(page).click();
  await expect(drawer(page)).toBeVisible();
  await expect.poll(async () => (await drawer(page).boundingBox())!.x).toBe(0); // the slide is over
  // Playwright's touchscreen only taps: the swipe is dispatched as the touch pointer events Safari makes for a finger,
  // on the drawer's title bar (no tile to be clicked)
  const swipe = (from: number, to: number) =>
    page.locator("aside.sidebar .brand").evaluate(
      (el, [x0, x1]) => {
        const fire = (type: string, x: number) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "touch", pointerId: 7, isPrimary: true, clientX: x, clientY: 30 }));
        fire("pointerdown", x0!);
        fire("pointermove", (x0! + x1!) / 2);
        fire("pointermove", x1!);
        fire("pointerup", x1!);
      },
      [from, to],
    );
  await swipe(250, 220);
  await expect(drawer(page)).toBeVisible();
  // WebKit takes the gesture for a scroll and cancels it: the swipe made so far counts for nothing
  await page.locator("aside.sidebar .brand").evaluate((el) => {
    const fire = (type: string, x: number) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "touch", pointerId: 8, isPrimary: true, clientX: x, clientY: 30 }));
    fire("pointerdown", 280);
    fire("pointermove", 100);
    fire("pointercancel", 100);
    fire("pointerup", 60); // a stray end after the cancel closes nothing
  });
  await expect(drawer(page)).toBeVisible();
  expect((await drawer(page).boundingBox())!.x).toBe(0); // in place, not left shifted
  await swipe(280, 60);
  await expect(drawer(page)).toBeHidden();
  await page.context().close();
});

// A volunteer reaches Live, Lieu and Bibliothèque besides their account (Lieu review), so they keep the drawer; the « Compte »
// shortcut that replaces ☰ is for a role with no more than the Live and its account (unit-tested in web-nav.test.ts).
test("iPhone 15, volunteer: ☰ opens a drawer of their four pages, with language and sign out at its foot", async () => {
  const page = await open("iPhone 15", "benevole", "5678");
  await expect(page.getByRole("button", { name: "Compte", exact: true })).toHaveCount(0);
  await burger(page).click();
  const names = await drawer(page).locator("nav.pages button").allTextContents();
  expect(names.map((n) => n.trim())).toEqual(["Live", "Lieu", "Bibliothèque", "Mon compte"]);
  await expect(drawer(page).getByLabel("Langue")).toBeVisible();
  await drawer(page).getByRole("button", { name: "Mon compte", exact: true }).click();
  await expect(drawer(page)).toBeHidden();
  await expect(page.locator(".page-title")).toHaveText("Mon compte");
  await expect(page.locator("button.live-fab")).toBeVisible();
  await page.locator("button.live-fab").click();
  await expect(page.locator("button.live-fab")).toHaveCount(0);
  await burger(page).click();
  await drawer(page).getByRole("button", { name: "Quitter" }).click();
  await expect(page.locator("form.pin-login")).toBeVisible();
  await page.context().close();
});

test("iPhone 15: the Live's sticky bar follows the header, in play and in edit mode", async () => {
  const page = await open("iPhone 15", "regisseur", "1234");
  const gap = () =>
    page.evaluate(() => {
      const h = document.querySelector("header.top")!.getBoundingClientRect();
      const bar = document.querySelector(".dash-top.pinned, .dash-top > .bar")?.getBoundingClientRect();
      return bar ? Math.round(bar.top - h.bottom) : null;
    });
  await page.evaluate("document.querySelector('.dash-top').parentElement.style.minHeight = '4000px'"); // something to scroll, in the sticky bar's own container
  await page.evaluate("window.scrollTo(0, 600)");
  // WebKit settles a sticky bar a frame after the scroll
  await expect.poll(gap).toBeGreaterThanOrEqual(0);
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await page.locator(".dash-top button", { hasText: "✎" }).click();
  await page.evaluate("window.scrollTo(0, 600)");
  await expect.poll(gap).toBeGreaterThanOrEqual(0);
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await page.context().close();
});

test("iPhone 15: with the drawer open the Live's digit keys do not reach the page behind", async () => {
  const page = await open("iPhone 15", "regisseur", "1234");
  await page.evaluate(() => {
    (window as unknown as { seen: string[] }).seen = [];
    window.addEventListener("keydown", (e) => (window as unknown as { seen: string[] }).seen.push(e.key));
  });
  await burger(page).click();
  await expect(drawer(page).locator(":focus")).toHaveCount(1);
  await page.keyboard.press("2");
  await page.keyboard.press("1");
  expect(await page.evaluate("window.seen.join('')")).toBe("");
  await page.keyboard.press("Escape");
  await expect(drawer(page)).toBeHidden();
  await page.keyboard.press("2"); // closed: the page gets its keys again
  expect(await page.evaluate("window.seen.join('')")).toBe("2");
  await page.context().close();
});

test("iPhone 15 landscape: the open page is scrolled into view when the drawer opens on a page of the last group", async () => {
  const page = await open("iPhone 15 landscape", "regisseur", "1234");
  await burger(page).click();
  await drawer(page).getByRole("button", { name: "Mon compte" }).click();
  await expect(page.locator(".page-title")).toHaveText("Mon compte");
  await page.locator(".drawer-body").evaluate((el) => (el.scrollTop = 0)); // the tile click had scrolled it; the closed drawer is still in the page
  await burger(page).click();
  const active = drawer(page).locator("button[aria-current=page]");
  await expect(active).toBeFocused();
  const [tile, body] = [(await active.boundingBox())!, (await drawer(page).locator(".drawer-body").boundingBox())!];
  expect(tile.y).toBeGreaterThanOrEqual(body.y - 1);
  expect(tile.y + tile.height).toBeLessThanOrEqual(body.y + body.height + 1);
  await page.context().close();
});

test("iPhone 15: a turn to landscape, still under the threshold, closes an open drawer", async () => {
  const page = await open("iPhone 15", "regisseur", "1234");
  await burger(page).click();
  await expect(drawer(page)).toBeVisible();
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(drawer(page)).toBeHidden();
  await expect(page.locator(".app")).toHaveClass(/narrow/);
  await expect(page.locator(".app")).not.toHaveClass(/drawer-open/);
  expect(await page.evaluate("document.querySelector('.main-col').inert")).toBe(false);
  await page.context().close();
});

const command = (name: string, data: unknown = {}) =>
  fetch(`${base}/api/plugins/light/commands/${name}`, { method: "POST", headers: { authorization: "Bearer ui-test-token", "content-type": "application/json" }, body: JSON.stringify(data) }).then((r) => r.json());

/** What of an element shows: its box cut by the header's status area and by the window. */
const shown = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((els) => {
    const status = document.querySelector("header.top .status")!.getBoundingClientRect();
    return els
      .filter((el) => el.getBoundingClientRect().width > 0)
      .map((el) => {
        const r = el.getBoundingClientRect();
        const w = Math.min(r.right, status.right, innerWidth) - Math.max(r.left, status.left, 0);
        return { name: (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 30), w: Math.round(r.width), h: Math.round(r.height), visibleW: Math.round(w) };
      });
  });

for (const device of ["iPhone 15", "iPhone 15 landscape", "iPad (gen 7)"]) {
  test(`${device}: the header's state badges and the lock always show whole, finger-sized, with their real words`, async () => {
    // the real states: three parked channels, the output in standby
    for (const channel of [1, 2, 3]) await command("dmx.set", { universe: 1, channel, value: 100 });
    await command("output.standby", { on: true });
    try {
      const page = await open(device, "regisseur", "1234");
      await expect(page.locator("header .status-compact")).toBeVisible();
      for (const where of ["Live", "Connexion IA"]) {
        if (where !== "Live") await openPage(page, where);
        const parts = await shown(page, "header.top .status > button, header.top .status .motion-lock > button, header.top .status > .status-compact");
        expect(parts.length).toBeGreaterThanOrEqual(3);
        for (const part of parts) {
          expect(part.visibleW, `« ${part.name} » is cut at ${where} (${part.visibleW} of ${part.w} px)`).toBe(part.w);
          expect(part.h, `« ${part.name} » is under 44 px high`).toBeGreaterThanOrEqual(44);
          expect(part.w, `« ${part.name} » is under 44 px wide`).toBeGreaterThanOrEqual(44);
        }
        expect(await page.evaluate("document.documentElement.scrollWidth")).toBeLessThanOrEqual(devices[device]!.viewport.width);
        expect((await page.locator("header.top").boundingBox())!.height).toBeLessThanOrEqual(72); // still one line
      }
      // two states under one badge « ⚠ 2 »: it opens the list with the words and where each leads
      const badge = page.locator("header .status-compact");
      await expect(badge).toContainText("2");
      await badge.click();
      const list = page.getByRole("dialog", { name: "États en cours" });
      await expect(list).toContainText("Veille");
      await expect(list).toContainText("3 canal(aux) forcé(s)");
      for (const button of await list.getByRole("button").all()) {
        const b = (await button.boundingBox())!;
        expect(b.height, `a button of the list is ${b.height} px high`).toBeGreaterThanOrEqual(44);
        expect(b.width, `a button of the list is ${b.width} px wide`).toBeGreaterThanOrEqual(44);
      }
      await list.getByRole("button", { name: "Ouvrir" }).click(); // the parked channels lead to the console
      await expect(list).toBeHidden();
      await expect(page.locator(".page-title")).toHaveText("Console DMX");
      await page.context().close();
    } finally {
      await command("output.standby", { on: false });
      await command("dmx.release", {});
    }
  });
}

const states = async (on: boolean) => {
  if (on) {
    for (const channel of [1, 2, 3]) await command("dmx.set", { universe: 1, channel, value: 100 });
    await command("output.standby", { on: true });
  } else {
    await command("output.standby", { on: false });
    await command("dmx.release", {});
  }
};

test("iPhone 15, volunteer: on its account page the state badge and the lock show whole, whatever the page's name", async () => {
  await states(true);
  try {
    const page = await open("iPhone 15", "benevole", "5678");
    await openPage(page, "Mon compte", true);
    await expect(page.locator(".page-title")).toHaveText("Mon compte");
    const parts = await shown(page, "header.top .status > button, header.top .status .motion-lock > button, header.top .status > .status-compact");
    expect(parts.length).toBeGreaterThanOrEqual(3);
    for (const part of parts) {
      expect(part.visibleW, `« ${part.name} » is cut (${part.visibleW} of ${part.w} px)`).toBe(part.w);
      expect(part.h).toBeGreaterThanOrEqual(44);
    }
    await page.context().close();
  } finally {
    await states(false);
  }
});

test("iPhone 15: the list of states, closed by the states ending, does not come back with the next one", async () => {
  await states(true);
  try {
    const page = await open("iPhone 15", "regisseur", "1234");
    await page.locator("header .status-compact").click();
    await expect(page.getByRole("dialog", { name: "États en cours" })).toBeVisible();
    await page.keyboard.press("Escape"); // shut, then reopened and left open below
    await page.locator("header .status-compact").click();
    await expect(page.getByRole("dialog", { name: "États en cours" })).toBeVisible();
    await states(false); // nothing left to report: the badge, and the list with it, go
    await expect(page.locator("header .status-compact")).toHaveCount(0);
    await command("output.standby", { on: true }); // one comes back
    await expect(page.locator("header .status-compact")).toBeVisible();
    await expect(page.getByRole("dialog", { name: "États en cours" })).toHaveCount(0);
    await page.context().close();
  } finally {
    await states(false);
  }
});

test("a 320 px window with states: the header stays one line, nothing scrolls sideways, every part shows whole", async () => {
  await states(true);
  try {
    const page = await open("iPhone 15", "regisseur", "1234", { width: 320, height: 568 });
    await expect(page.locator("header .status-compact")).toBeVisible(); // the states have reached the page
    for (const where of ["Live", "Connexion IA"]) {
      if (where !== "Live") await openPage(page, where);
      const parts = await shown(page, "header.top .status > button, header.top .status .motion-lock > button, header.top .status > .status-compact");
      expect(parts.length).toBeGreaterThanOrEqual(3);
      for (const part of parts) {
        expect(part.visibleW, `« ${part.name} » is cut at ${where} (${part.visibleW} of ${part.w} px)`).toBe(part.w);
        expect(part.h).toBeGreaterThanOrEqual(44);
      }
      expect(await page.evaluate("document.documentElement.scrollWidth"), `${where} scrolls sideways`).toBeLessThanOrEqual(320);
      expect((await page.locator("header.top").boundingBox())!.height).toBeLessThanOrEqual(72);
    }
    await page.context().close();
  } finally {
    await states(false);
  }
});

test("the page's name in the header is read in full, or with an ellipsis, or not shown: never a stub of a letter", async () => {
  await states(true);
  try {
    // the volunteer's account page at 320 px with a state: the name has almost no room left
    const narrow = await open("iPhone 15", "benevole", "5678", { width: 320, height: 568 });
    await openPage(narrow, "Mon compte", true);
    await expect(narrow.locator(".page-title")).toHaveText("Mon compte"); // still in the page for a screen reader
    const tight = await narrow.locator(".page-title").evaluate((el) => ({ w: Math.round(el.getBoundingClientRect().width), clip: getComputedStyle(el).clipPath }));
    expect(tight.w >= 36 || tight.clip === "inset(50%)", `the name shows as a stub: ${tight.w} px, clip ${tight.clip}`).toBe(true);
    await narrow.context().close();
    // with some room it shows, whole or with an ellipsis
    const wide = await open("iPhone 15", "benevole", "5678");
    await openPage(wide, "Mon compte", true);
    const roomy = await wide.locator(".page-title").evaluate((el) => ({ w: Math.round(el.getBoundingClientRect().width), clip: getComputedStyle(el).clipPath }));
    expect(roomy.clip).toBe("none");
    expect(roomy.w).toBeGreaterThanOrEqual(36);
    await wide.context().close();
  } finally {
    await states(false);
  }
});

test("iPhone 15: one state alone is one compact badge that goes where the wide badge went", async () => {
  for (const channel of [1, 2, 3]) await command("dmx.set", { universe: 1, channel, value: 100 });
  try {
    const page = await open("iPhone 15", "regisseur", "1234");
    const badge = page.locator("header .status-compact");
    await expect(badge).toHaveText("🔧3");
    await expect(badge).toHaveAttribute("aria-label", "3 canal(aux) forcé(s)");
    await badge.click();
    await expect(page.locator("main")).toBeVisible();
    await expect(page.locator(".app")).toHaveClass(/with-live-fab/); // left the Live: it opened the console
    await page.context().close();
  } finally {
    await command("dmx.release", {});
  }
});

test("iPad (gen 7) landscape: with a touch screen the side bar's tabs and the header's session controls are 44 px", async () => {
  const page = await open("iPad (gen 7) landscape", "regisseur", "1234");
  await expect(page.locator("nav.pages")).toBeVisible();
  const targets = await page.evaluate(() =>
    [...document.querySelectorAll("nav.pages .tab, header.top .right button, header.top .right select")].map((el) => {
      const r = el.getBoundingClientRect();
      return { name: (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 24), w: Math.round(r.width), h: Math.round(r.height) };
    }),
  );
  expect(targets.length).toBeGreaterThan(14);
  for (const t of targets) {
    expect(t.h, `« ${t.name} » is ${t.h} px high`).toBeGreaterThanOrEqual(44);
    expect(t.w, `« ${t.name} » is ${t.w} px wide`).toBeGreaterThanOrEqual(44);
  }
  await page.context().close();
});

test("iPhone 15: the last line of a long page can be scrolled clear of the fixed « ◉ Live »", async () => {
  const page = await open("iPhone 15", "regisseur", "1234");
  await openPage(page, "Réglages");
  await expect(page.locator("main .page-loading")).toHaveCount(0);
  await page.waitForTimeout(800); // the page's own lists
  const fab = (await page.locator("button.live-fab").boundingBox())!;
  await expect
    .poll(async () => {
      await page.evaluate("window.scrollTo(0, document.documentElement.scrollHeight)");
      return page.evaluate(() => Math.max(...[...document.querySelectorAll("main *")].filter((e) => e.getBoundingClientRect().height > 0).map((e) => e.getBoundingClientRect().bottom)));
    })
    .toBeLessThanOrEqual(fab.y);
  await page.context().close();
});

test("iPhone 15: a session lost behind the open drawer unlocks the page, and the drawer is closed after signing in again", async () => {
  const context = await browser.newContext({ ...devices["iPhone 15"]!, locale: "fr-FR", baseURL: base });
  const page = await context.newPage();
  // the calls the page makes once signed in are held, then refused: the session is gone (revoked, expired)
  let refuse!: () => void;
  const held = new Promise<void>((done) => (refuse = done));
  let holding = true;
  await page.route("**/api/plugins/light/**", async (route) => {
    if (!holding) return route.continue();
    await held;
    return route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "session ended" }) });
  });
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button[type=submit]").click();
  await expect(page.locator("header.top")).toBeVisible();
  await burger(page).click();
  await expect(drawer(page)).toBeVisible();
  expect(await page.evaluate("document.body.style.overflow")).toBe("hidden");
  holding = false;
  refuse();
  await expect(page.locator("form.pin-login")).toBeVisible();
  // the sign-in page scrolls again (the lock went with the drawer)
  expect(await page.evaluate("document.body.style.overflow")).not.toBe("hidden");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button[type=submit]").click();
  await expect(page.locator("header.top")).toBeVisible();
  await expect(drawer(page)).toBeHidden();
  await expect(page.locator(".app")).not.toHaveClass(/drawer-open/);
  await expect(page.locator(".app")).not.toHaveClass(/drawer-anim/); // nothing slides on its own after signing in
  expect(await page.evaluate("document.body.style.overflow")).not.toBe("hidden");
  await context.close();
});
