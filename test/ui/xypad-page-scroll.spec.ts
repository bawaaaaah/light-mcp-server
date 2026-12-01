import { expect, test, type Locator, type Page } from "@playwright/test";
import { openPage } from "./nav.js";

/**
 * A drag begun in an XY pad must not scroll the page, wherever the mouse goes (the pad holds the pointer by capture)
 * nor under the wheel / trackpad; at rest the wheel over the pad still scrolls the page. Desktop (mouse, no touch),
 * one run per project (Chromium, WebKit, Firefox). The press sends the pad's position to the shared server (the heads
 * move): each test hands every head back to the looks at the end, through the API, in a `finally`.
 */

async function login(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1200, height: 700 });
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}

const pageY = (page: Page): Promise<number> => page.evaluate(() => window.scrollY);

/** Makes the page long and scrolls it a little (the pad, when given, is brought near the top of the window); returns where it is. */
async function scrollable(page: Page, pad?: Locator): Promise<number> {
  await page.evaluate(() => {
    const spacer = document.createElement("div");
    spacer.style.height = "3000px";
    document.body.appendChild(spacer);
  });
  const by = pad ? (await pad.evaluate((el) => el.getBoundingClientRect().top)) - 100 : 300;
  await page.evaluate((dy) => scrollBy(0, dy), by);
  const y = await pageY(page);
  expect(y, "the page scrolled").toBeGreaterThan(0);
  return y;
}

const command = async (page: Page, name: string, args: unknown = {}): Promise<unknown> => {
  const res = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data: args });
  return ((await res.json()) as { result: unknown }).result;
};

/** Every head back to the looks (what « Rendre la main » does), the pad having moved them. */
async function handBack(page: Page): Promise<void> {
  const heads = (await command(page, "position.list")) as { id: string }[];
  await command(page, "position.releaseTop", { fixtures: heads.map((h) => h.id) });
}

/** Presses the mouse at the pad's centre and checks that the drag holds the page (the wheel does nothing). */
async function dragFrom(page: Page, pad: Locator, rest: number): Promise<{ cx: number; cy: number; pointerId: number }> {
  const box = (await pad.boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await pad.evaluate((el) => {
    el.addEventListener("pointerdown", (e) => void ((window as unknown as { padPointer: number }).padPointer = (e as PointerEvent).pointerId), { once: true });
  });
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  // the press is seen by the page (WebKit reports it a moment after the call returns) before the wheel is turned
  await page.waitForFunction(() => (window as unknown as { padPointer?: number }).padPointer !== undefined);
  const pointerId = await page.evaluate(() => (window as unknown as { padPointer: number }).padPointer);
  await page.waitForTimeout(200); // WebKit's scrolling thread learns of a new wheel listener a moment after it is added
  await page.mouse.wheel(0, 250);
  await page.waitForTimeout(300);
  await stays(page, rest, "wheel during the drag");
  return { cx, cy, pointerId };
}

/** The page has not scrolled (a wheel notch is 250 px here; a pixel or two of drift is the layout settling, not a scroll). */
async function stays(page: Page, rest: number, why: string): Promise<void> {
  expect(Math.abs((await pageY(page)) - rest), why).toBeLessThan(20);
}

async function wheelScrolls(page: Page, cx: number, cy: number, rest: number): Promise<void> {
  await page.mouse.move(cx, cy);
  await page.mouse.wheel(0, 250);
  await expect.poll(() => pageY(page)).toBeGreaterThan(rest + 100);
}

test("a drag in the XY pad keeps the page still, the wheel at rest still scrolls it", async ({ page }) => {
  await login(page);
  const pad = page.locator(".xy .pad").first();
  await expect(pad).toBeVisible();
  const rest = await scrollable(page);
  try {
    const box = (await pad.boundingBox())!;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    for (const [tx, ty] of [[cx, box.y - 90], [cx, box.y + box.height + 300], [box.x - 300, cy], [1190, 695]]) {
      for (let i = 1; i <= 6; i++) await page.mouse.move(cx + ((tx - cx) * i) / 6, cy + ((ty - cy) * i) / 6);
      await page.waitForTimeout(150);
      await stays(page, rest, `mouse out at ${tx},${ty}`);
    }
    await page.mouse.wheel(0, 250);
    await page.waitForTimeout(300);
    await stays(page, rest, "wheel during the drag");
    await page.mouse.up();
    // the drag over, the wheel scrolls the page again
    await wheelScrolls(page, cx, cy, rest);
  } finally {
    await handBack(page);
  }
});

test("the window losing the focus during a drag gives the wheel back to the page", async ({ page }) => {
  await login(page);
  const pad = page.locator(".xy .pad").first();
  await expect(pad).toBeVisible();
  const rest = await scrollable(page);
  try {
    const { cx, cy } = await dragFrom(page, pad, rest);
    await page.evaluate(() => window.dispatchEvent(new Event("blur")));
    await wheelScrolls(page, cx, cy, rest);
    await page.mouse.up();
  } finally {
    await handBack(page);
  }
});

test("a pointer capture lost during a drag gives the wheel back to the page", async ({ page }) => {
  await login(page);
  const pad = page.locator(".xy .pad").first();
  await expect(pad).toBeVisible();
  const rest = await scrollable(page);
  try {
    const { cx, cy, pointerId } = await dragFrom(page, pad, rest);
    // the event the browser fires when the capture is lost (an explicit release fires it in Chromium only: not seen
    // from a script in Firefox), sent by hand so that it is the same in the three engines
    await pad.evaluate((el, id) => el.dispatchEvent(new PointerEvent("lostpointercapture", { pointerId: id, bubbles: true })), pointerId);
    await wheelScrolls(page, cx, cy, rest);
    await page.mouse.up();
  } finally {
    await handBack(page);
  }
});

test("a pad changing head in the middle of a drag gives the wheel back once the mouse is released", async ({ page }) => {
  await login(page);
  // the assistant lists the heads placed in the venue: place « spot » and add a second head of the same model, and put
  // the venue back at the end
  type Fixture = { id: string; name: string; manufacturer: string; model: string; mode: string; universe: number; address: number };
  const spot = ((await command(page, "venue.fixture.list")) as Fixture[]).find((f) => f.id === "spot")!;
  const put = (fixture: Fixture, x: number): Promise<unknown> => command(page, "venue.fixture.put", { fixture: { ...fixture, position: { x, y: 2, z: 5 }, mount: "hung" } });
  try {
    await put(spot, 0);
    await put({ ...spot, id: "spot-b", name: "Lyre B", address: 20 }, -2);
    await switchingTarget(page);
  } finally {
    await command(page, "position.home", {});
    await command(page, "venue.fixture.delete", { id: "spot-b", force: true });
    await command(page, "venue.fixture.put", { fixture: spot });
    await handBack(page);
  }
});

async function switchingTarget(page: Page): Promise<void> {
  await page.reload();
  await expect(page.locator("header.top")).toBeVisible();
  await openPage(page, "Lieu");
  await page.getByText("Calibrer les lyres").click();
  const box = page.locator(".calibration");
  await box.getByRole("tab", { name: "Guidée" }).click();
  const pad = box.locator(".calibration-pad .xy .pad");
  await expect(pad).toBeVisible();
  const heads = box.locator(".fields select").first();
  const options = await heads.locator("option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
  expect(options.length, "two heads to switch between").toBeGreaterThan(1);
  await pad.scrollIntoViewIfNeeded();
  const rest = await scrollable(page, pad);
  const { cx, cy } = await dragFrom(page, pad, rest);
  await heads.selectOption(options[1]!); // the pad's target changes under the held mouse
  await wheelScrolls(page, cx, cy, rest); // the button still down: the dropped drag holds the wheel no more
  await page.mouse.up();
}

test("a mouse click during a finger's drag leaves the finger's drag, and its hold on the wheel, alone", async ({ page }) => {
  await login(page);
  const pad = page.locator(".xy .pad").first();
  await expect(pad).toBeVisible();
  const rest = await scrollable(page);
  try {
    const box = (await pad.boundingBox())!;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const touch = (type: string, pointerId: number, pointerType: string, x: number) =>
      pad.evaluate((el, a) => el.dispatchEvent(new PointerEvent(a.type, { pointerId: a.pointerId, pointerType: a.pointerType, isPrimary: true, bubbles: true, cancelable: true, clientX: a.x, clientY: a.y, button: 0, buttons: 1 })), { type, pointerId, pointerType, x, y: cy });
    // a synthetic finger is no active pointer of the browser: taking its capture would throw, so the pad's call is a no-op here
    await pad.evaluate((el) => void (el.setPointerCapture = () => undefined));
    await touch("pointerdown", 7, "touch", cx);
    await page.waitForTimeout(200);
    await page.mouse.move(cx + 20, cy);
    await page.mouse.down(); // a mouse press while the finger is down
    await page.mouse.up();
    await page.mouse.wheel(0, 250);
    await page.waitForTimeout(300);
    await stays(page, rest, "wheel after the mouse click, the finger still down");
    await touch("pointermove", 7, "touch", cx + 30); // the finger's drag goes on
    await touch("pointerup", 7, "touch", cx + 30);
    await wheelScrolls(page, cx, cy, rest);
  } finally {
    await handBack(page);
  }
});
