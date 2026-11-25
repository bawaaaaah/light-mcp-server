import { devices, expect, test, webkit, type Browser, type Page } from "@playwright/test";

/**
 * The page drawer below 1000 px (phone, tablet in portrait), in WebKit with the iPhone and iPad profiles:
 * a one-line header with ☰ and « ◉ Live », the five groups in a drawer, closed by a choice, Escape, the
 * backdrop or a swipe, the focus kept inside and handed back to ☰.
 */
test.use({ trace: "off", screenshot: "off" });
test.setTimeout(90_000);
const base = `http://127.0.0.1:${process.env.UI_PORT ?? 8799}`;
let browser: Browser;
test.beforeAll(async () => {
  browser = await webkit.launch();
});
test.afterAll(async () => {
  await browser.close();
});

async function open(device: string, user: string, pin: string): Promise<Page> {
  const context = await browser.newContext({ ...devices[device]!, locale: "fr-FR", baseURL: base });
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
    const live = page.getByRole("button", { name: "Revenir au Live" });
    await expect(live).toHaveAttribute("aria-current", "page");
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
    await expect(live).not.toHaveAttribute("aria-current", "page");
    await live.click();
    await expect(page.locator(".page-title")).toHaveText("Live");
    await expect(live).toHaveAttribute("aria-current", "page");

    // a tap on the backdrop closes it
    await burger(page).click();
    await page.mouse.click(devices[device]!.viewport.width - 8, 300);
    await expect(drawer(page)).toBeHidden();
    await page.context().close();
  });
}

test("iPhone 15: a swipe to the left closes the drawer", async () => {
  const page = await open("iPhone 15", "regisseur", "1234");
  await burger(page).click();
  await expect(drawer(page)).toBeVisible();
  // WebKit has no Touch constructor: events carrying the touch lists are enough for the handlers
  await page.evaluate(() => {
    const el = document.querySelector("aside.sidebar")!;
    const fire = (type: string, x: number, y: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const list = [{ clientX: x, clientY: y }];
      Object.defineProperties(event, { touches: { value: type === "touchend" ? [] : list }, changedTouches: { value: list } });
      el.dispatchEvent(event);
    };
    fire("touchstart", 250, 400);
    fire("touchend", 120, 410);
  });
  await expect(drawer(page)).toBeHidden();
  await page.context().close();
});

test("iPhone 15, volunteer: the drawer holds Live and My account only, with language and sign out", async () => {
  const page = await open("iPhone 15", "benevole", "5678");
  await expect(burger(page)).toBeVisible();
  await burger(page).click();
  await expect(drawer(page).locator("nav.pages button")).toHaveText(["Live", "Mon compte"]);
  await expect(drawer(page).getByLabel("Langue")).toBeVisible();
  await drawer(page).getByRole("button", { name: "Mon compte" }).click();
  await expect(page.locator(".page-title")).toHaveText("Mon compte");
  await page.getByRole("button", { name: "Revenir au Live" }).click();
  await expect(page.locator(".page-title")).toHaveText("Live");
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
  await page.evaluate("document.body.style.minHeight = '4000px'"); // something to scroll
  await page.evaluate("window.scrollTo(0, 600)");
  expect(await gap()).toBeGreaterThanOrEqual(0);
  expect(await gap()).toBeLessThanOrEqual(1);
  await page.locator(".dash-top button", { hasText: "✎" }).click();
  await page.evaluate("window.scrollTo(0, 600)");
  expect(await gap()).toBeLessThanOrEqual(1);
  await page.context().close();
});
