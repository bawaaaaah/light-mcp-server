import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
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

/** The pad's manual position, as the server holds it, of every head that has one. */
const manuals = async (page: Page): Promise<{ pan: number; tilt: number }[]> =>
  ((await command(page, "position.list")) as { manual?: { pan: number; tilt: number } | null }[]).flatMap((h) => (h.manual ? [h.manual] : []));

test("a mouse drag that leaves the pad far below keeps driving it, held at its edge, and the page still", async ({ page }) => {
  await login(page);
  const pad = page.locator(".xy .pad").first();
  await expect(pad).toBeVisible();
  const rest = await scrollable(page, pad);
  try {
    const box = (await pad.boundingBox())!;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    // far below the pad, then far above it: the pad follows to its bottom edge (tilt 0), then its top edge (tilt 1)
    for (const [ty, tilt] of [[box.y + box.height + 400, 0], [Math.max(2, box.y - 400), 1]] as const) {
      for (let i = 1; i <= 8; i++) await page.mouse.move(cx, cy + ((ty - cy) * i) / 8);
      await expect.poll(async () => (await manuals(page)).map((m) => m.tilt), { message: `tilt held at ${tilt}` }).toEqual(expect.arrayContaining([tilt]));
      await stays(page, rest, `mouse out at y ${ty}`);
    }
    await page.mouse.up();
    await wheelScrolls(page, cx, cy, rest);
  } finally {
    await handBack(page);
  }
});

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true });

  /**
   * The contract a touch browser relies on (Chromium and WebKit): while a finger drags the pad, every cancelable
   * `touchmove` aimed at the pad (touch events stay aimed at the element the finger started on, out of its frame too) is
   * cancelled (no page scroll, no rubber band) and the pad keeps following the finger out of its frame, held at its
   * edge; released (pointerup or pointercancel), the touchmoves pass again. The finger is a synthetic pointer (no browser
   * here drives a real one in WebKit): its capture is a no-op, as in the test above. A real iPhone remains to be tried
   * (docs/tests-mac.md).
   */
  test("a finger's drag cancels the pad's touchmoves until it is released", async ({ page }) => {
    await login(page);
    const pad = page.locator(".xy .pad").first();
    await expect(pad).toBeVisible();
    try {
      const box = (await pad.boundingBox())!;
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      const finger = (type: string, y: number) =>
        pad.evaluate((el, a) => el.dispatchEvent(new PointerEvent(a.type, { pointerId: 11, pointerType: "touch", isPrimary: true, bubbles: true, cancelable: true, clientX: a.x, clientY: a.y, button: 0, buttons: a.type === "pointerup" ? 0 : 1 })), { type, x: cx, y });
      /** Whether a touchmove aimed at the pad now is cancelled. */
      const cancelled = () => pad.evaluate((el) => {
        const move = new Event("touchmove", { bubbles: true, cancelable: true });
        el.dispatchEvent(move);
        return move.defaultPrevented;
      });
      await pad.evaluate((el) => void (el.setPointerCapture = () => undefined));
      expect(await cancelled(), "at rest the page scrolls").toBe(false);
      for (const end of ["pointerup", "pointercancel"]) {
        await finger("pointerdown", cy);
        expect(await cancelled(), "during the drag").toBe(true);
        await finger("pointermove", box.y + box.height + 500); // far below the pad
        await expect.poll(async () => (await manuals(page)).map((m) => m.tilt)).toEqual(expect.arrayContaining([0]));
        expect(await cancelled(), "the finger out of the pad").toBe(true);
        await finger(end, box.y + box.height + 500);
        expect(await cancelled(), `after ${end}`).toBe(false);
      }
    } finally {
      await handBack(page);
    }
  });

  /**
   * Safari honours only a non-passive touch listener already there when the gesture starts: the pad's is put on at mount,
   * before any touch (read through Chromium's DevTools protocol; the listener is the same in every engine).
   */
  test("the pad holds a non-passive touchmove listener from its mount, before any touch", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "event listeners read through the DevTools protocol");
    await login(page);
    const pad = page.locator(".xy .pad").first();
    await expect(pad).toBeVisible();
    const cdp = await page.context().newCDPSession(page);
    try {
      await pad.evaluate((el) => void ((window as unknown as { xyPad: Element }).xyPad = el));
      const { result } = (await cdp.send("Runtime.evaluate", { expression: "window.xyPad" })) as { result: { objectId: string } };
      const { listeners } = (await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId })) as { listeners: { type: string; passive: boolean }[] };
      expect(listeners.filter((l) => l.type === "touchmove").map((l) => l.passive)).toEqual([false]);
    } finally {
      await cdp.detach();
    }
  });

  /** A pad that takes no gesture (every head frozen hard) gives the finger back to the page: it scrolls from there. */
  test("a disabled pad lets a finger scroll the page from it", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "touch input through the DevTools protocol");
    await login(page);
    const pad = page.locator(".xy .pad").first();
    await expect(pad).toBeVisible();
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", x: number, y: number) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y, id: 1 }] });
    try {
      await command(page, "motion.freeze", { level: "hard" });
      await expect(pad).toHaveAttribute("aria-disabled", "true");
      expect(await pad.evaluate((el) => getComputedStyle(el).touchAction)).toBe("auto");
      const rest = await scrollable(page, pad);
      const box = (await pad.boundingBox())!;
      const cx = box.x + box.width / 2;
      const from = box.y + box.height - 4;
      await touch("touchStart", cx, from);
      for (let i = 1; i <= 12; i++) {
        await touch("touchMove", cx, from - (from - 20) * (i / 12));
        await page.waitForTimeout(16);
      }
      await touch("touchEnd", cx, 20);
      await expect.poll(() => pageY(page)).toBeGreaterThan(rest + 100);
    } finally {
      await cdp.detach();
      await command(page, "motion.unfreeze");
      await handBack(page);
    }
  });

  /** A real finger, from the browser's own input (Chromium's DevTools protocol; WebKit has none: the test above covers it). */
  test("a real finger dragged out of the pad leaves the page still, and scrolls it once released", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "touch input through the DevTools protocol");
    await login(page);
    const pad = page.locator(".xy .pad").first();
    await expect(pad).toBeVisible();
    const rest = await scrollable(page, pad);
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", x: number, y: number) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y, id: 1 }] });
    const swipe = async (x: number, from: number, to: number) => {
      await touch("touchStart", x, from);
      for (let i = 1; i <= 12; i++) {
        await touch("touchMove", x, from + ((to - from) * i) / 12);
        await page.waitForTimeout(16);
      }
    };
    try {
      const box = (await pad.boundingBox())!;
      const cx = box.x + box.width / 2;
      const viewport = page.viewportSize()!;
      // from the pad's middle down to the window's bottom edge, far out of the pad
      await swipe(cx, box.y + box.height / 2, viewport.height - 4);
      await page.waitForTimeout(300);
      await stays(page, rest, "finger out of the pad, below");
      await expect.poll(async () => (await manuals(page)).map((m) => m.tilt)).toEqual(expect.arrayContaining([0]));
      await touch("touchEnd", cx, viewport.height - 4);
      // released: a finger swiped up on the page (left of the content, clear of any widget) scrolls it
      await page.evaluate(() => {
        const strip = document.createElement("div");
        strip.id = "xy-scroll-strip";
        strip.style.cssText = "position:fixed;left:0;top:0;bottom:0;width:24px;z-index:9999";
        document.body.appendChild(strip);
      });
      await swipe(10, viewport.height - 60, 60);
      await touch("touchEnd", 10, 60);
      await expect.poll(() => pageY(page)).toBeGreaterThan(rest + 100);
    } finally {
      await cdp.detach();
      await handBack(page);
    }
  });
});
