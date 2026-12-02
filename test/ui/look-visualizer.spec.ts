import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures.js";
import { openPage } from "./nav.js";
import { phone } from "./phone.js";

/**
 * « Visualiser » in the look editor (docs/specs/ui-dashboards.md): the draft played on the stage plan from frames the
 * server computes with the show's own code (`look.frames`). Changing the move in the editor changes the beams and the
 * pan/tilt shown, and nothing reaches the output: the DMX of the moving head's universe stays as it was. Computer and
 * touch phone (44 px controls). Everything made here is put back at the end.
 */
const PORT = Number(process.env.UI_PORT ?? 8799);
const LOOK = "visu-look";
type Fixture = { id: string; name: string; position?: { x: number; y: number; z: number }; mount?: string };

function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console: ${m.text()}`);
  });
  return errors;
}

async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}

async function desk<T = unknown>(page: Page, name: string, args: unknown = {}): Promise<T> {
  const res = await page.request.post(`http://127.0.0.1:${PORT}/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data: args });
  return ((await res.json()) as { result: T }).result;
}

/** The moving head hung over the stage, a canvas on it and a still look; everything put back after. */
async function withLook(page: Page, body: () => Promise<void>): Promise<void> {
  const spot = (await desk<Fixture[]>(page, "venue.fixture.list")).find((f) => f.id === "spot")!;
  await desk(page, "venue.fixture.put", { fixture: { ...spot, position: { x: 0, y: 1, z: 5 }, mount: "hung" } });
  await desk(page, "venue.canvas.put", { canvas: { id: "visu-canvas", name: "Visu lyre", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] } });
  await desk(page, "look.put", { look: { id: LOOK, name: "Visu lyre", canvas: "visu-canvas", technique: { kind: "plat", color: "#ff0000" }, move: { shape: "fixe", center: { pan: 0.5, tilt: 0.3 }, size: { pan: 0.25, tilt: 0.2 }, every: { seconds: 2 } } } });
  try {
    await body();
  } finally {
    await desk(page, "look.delete", { id: LOOK, force: true });
    await desk(page, "venue.canvas.delete", { id: "visu-canvas", force: true });
    await desk(page, "venue.fixture.put", { fixture: spot });
  }
}

/** Universe 2 (the moving head's) as the engine renders it. */
const universe2 = async (page: Page) => (await desk<{ values: number[] }>(page, "dmx.get", { universe: 2 })).values.join(",");

async function openEditor(page: Page): Promise<Locator> {
  await openPage(page, "Show");
  await page.getByRole("button", { name: "Modifier Visu lyre" }).click();
  const editor = page.locator(".look-editor");
  await expect(editor).toBeVisible();
  return editor;
}

const head = (editor: Locator) => editor.locator('[data-testid="visu-head"][data-fixture="spot"]');
const pan = async (editor: Locator) => Number(await head(editor).getAttribute("data-pan"));
/** The visualizer in view, captured with the page around it (an element capture inside the scrolling dialog shows what is under it). */
async function shot(page: Page, editor: Locator, path: string): Promise<void> {
  await editor.getByTestId("look-visualizer").evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.screenshot({ path });
}
const beam = (editor: Locator) => editor.locator('.stage-plan [data-beam="spot"] polygon');

test("Visualiser: the beams and the pan/tilt shown follow the move edited, and no DMX is sent", async ({ page }) => {
  test.setTimeout(60_000); // it waits on purpose: a window refused, then asked again 2 s later
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1280, height: 1400 }); // tall enough for the plan and its readout in one capture
  await login(page);
  await withLook(page, async () => {
    // the output before: steady (nothing plays the head)
    await expect.poll(async () => { const first = await universe2(page); await page.waitForTimeout(300); return first === (await universe2(page)); }).toBe(true);
    const before = await universe2(page);
    const frames: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/commands/look.frames")) frames.push(r.url());
    });
    const editor = await openEditor(page);
    const toggle = editor.getByRole("button", { name: "Visualiser" });
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await expect(editor.getByTestId("look-visualizer")).toBeVisible();
    // the still look, once glided from rest: pan at its centre (0.5), its beam drawn
    await expect.poll(() => pan(editor), { timeout: 8000 }).toBeCloseTo(0.5, 2);
    await expect(head(editor)).toContainText("pan 270,0°");
    await expect(beam(editor)).toHaveCount(1);
    const stillBeam = await beam(editor).getAttribute("points");
    expect(frames.length).toBeGreaterThan(0);
    // a circle instead: the head turns (pan away from the centre, changing), the beam moves
    await editor.locator("select").filter({ has: page.locator('option[value="cercle"]') }).selectOption("cercle");
    await expect.poll(async () => Math.abs((await pan(editor)) - 0.5), { timeout: 8000 }).toBeGreaterThan(0.05);
    const a = await pan(editor);
    await page.waitForTimeout(500);
    const b = await pan(editor);
    expect(a).not.toBe(b);
    expect(await beam(editor).getAttribute("points")).not.toBe(stillBeam);
    // pause holds it; play goes on
    await expect(editor.getByTestId("visu-play")).toHaveAccessibleName("Lecture"); // one label, its state in aria-pressed
    await editor.getByTestId("visu-play").click();
    await expect(editor.getByTestId("visu-play")).toHaveAttribute("aria-pressed", "false");
    await expect(editor.getByTestId("visu-play")).toHaveAccessibleName("Lecture");
    const held = await pan(editor);
    await page.waitForTimeout(400);
    expect(await pan(editor)).toBe(held);
    await editor.getByTestId("visu-play").click();
    await expect(editor.getByTestId("visu-play")).toHaveAttribute("aria-pressed", "true");
    await shot(page, editor, "test-results/visu-1280-top.png");
    // front and 3D views draw the same frames
    await editor.getByRole("button", { name: "Face", exact: true }).click();
    await expect(beam(editor)).toHaveCount(1);
    await shot(page, editor, "test-results/visu-1280-front.png");
    await editor.getByRole("button", { name: "3D", exact: true }).click();
    const view = editor.locator(".stage-3d canvas");
    await expect(view).toBeVisible();
    // seen from above (the 3D view's first framing is the live stage's own)
    const box = (await view.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 1500);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + 120, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(1200);
    await shot(page, editor, "test-results/visu-1280-3d.png");
    // nothing reached the output all along, nor while it plays
    for (let k = 0; k < 3; k++) {
      expect(await universe2(page)).toBe(before);
      await page.waitForTimeout(200);
    }
    // a window refused is said in the visualizer and not asked again on every frame
    await editor.getByRole("button", { name: "Dessus", exact: true }).click();
    const refusedAt: number[] = [];
    await page.route("**/commands/look.frames", (route) => {
      refusedAt.push(performance.now());
      return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "refusé pour l'essai" }) });
    });
    await expect(editor.getByTestId("visu-error")).toHaveText("refusé pour l'essai", { timeout: 6000 });
    // asked again after a refusal, but only after 1 s (the spec; REFUSED_RETRY_MS): measured between the refusals themselves,
    // two intervals at least, not as a count in a fixed window that starts only once the error is shown (a slow render under
    // load let a third, well-paced ask in). Each interval holds the whole 1 s wait plus the trips of the answer and of the next
    // ask, so it is never shorter than the wait: 950 ms only leaves room for the timers' own imprecision
    await expect.poll(() => refusedAt.length, { timeout: 6000 }).toBeGreaterThanOrEqual(3);
    const gaps = refusedAt.slice(1).map((t, i) => t - refusedAt[i]!);
    expect(gaps.filter((gap) => gap < 950), `gaps between refusals: ${gaps.join(", ")} ms`).toEqual([]);
    await page.unroute("**/commands/look.frames");
    await expect(editor.getByTestId("visu-error")).toHaveCount(0);
    // the server busy (a call too close to another): asked again in about 50 ms, not a second
    const times: { refused?: number; next?: number } = {};
    await page.route("**/commands/look.frames", async (route) => {
      if (times.refused === undefined) {
        times.refused = performance.now();
        return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "Aperçu occupé : réessayer" }) });
      }
      times.next ??= performance.now();
      return route.continue();
    });
    await editor.getByTestId("visu-restart").click();
    await expect.poll(() => times.next !== undefined, { timeout: 4000 }).toBe(true);
    expect(times.next! - times.refused!).toBeLessThan(500);
    await page.unroute("**/commands/look.frames");
    // what the server says about the look is shown, the frames kept
    await page.route("**/commands/look.frames", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { result: { errors: string[] } };
      body.result.errors = ["remarque pour l'essai"];
      await route.fulfill({ response, json: body });
    });
    await expect(editor.getByTestId("visu-warnings")).toContainText("remarque pour l'essai", { timeout: 6000 });
    await expect(head(editor)).toBeVisible();
    await page.unroute("**/commands/look.frames");
    // closed: no more frames asked
    await toggle.click();
    await expect(editor.getByTestId("look-visualizer")).toHaveCount(0);
    await page.waitForTimeout(400);
    const asked = frames.length;
    await page.waitForTimeout(1600);
    expect(frames.length).toBe(asked);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    // the look saved is untouched by the draft played
    expect((await desk<{ move: { shape: string } }>(page, "look.get", { id: LOOK })).move.shape).toBe("fixe");
  });
  // the refusals made up above are logged by the browser as failed loads: nothing else
  expect(errors.filter((e) => !/status of 400/.test(e))).toEqual([]);
});

for (const touch of [true, false]) test(`Visualiser on a phone (${touch ? "touch" : "narrow window, mouse"}): 44 px controls, the plan and the readout fit`, async ({ browser }) => {
  const page = await phone(browser, { user: "regisseur", pin: "1234", touch });
  const errors = watchErrors(page);
  await withLook(page, async () => {
    const editor = await openEditor(page);
    await editor.getByRole("button", { name: "Visualiser" }).click();
    await expect(editor.getByTestId("look-visualizer")).toBeVisible();
    await expect.poll(() => pan(editor), { timeout: 8000 }).toBeCloseTo(0.5, 2);
    for (const b of [editor.getByRole("button", { name: "Visualiser" }), editor.getByTestId("visu-play"), editor.getByTestId("visu-restart"), editor.getByTestId("visu-mode-alone"), editor.getByTestId("visu-mode-live")]) {
      const box = (await b.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(44);
    }
    await shot(page, editor, `test-results/visu-375${touch ? "" : "-mouse"}.png`);
    await editor.getByTestId("visu-mode-live").click();
    await expect(editor.getByTestId("look-visualizer")).toHaveAttribute("data-mode", "live");
    await expect.poll(() => pan(editor), { timeout: 8000 }).toBeCloseTo(0.5, 2);
    await shot(page, editor, `test-results/visu-375${touch ? "" : "-mouse"}-live.png`);
    await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  });
  expect(errors).toEqual([]);
  await page.close();
});

test("Visualiser « Avec ce qui joue »: the draft over what plays (grand master, a head set by hand), « Seul » without it", async ({ page }) => {
  const errors = watchErrors(page);
  const refusals: string[] = [];
  page.on("response", (r) => void (r.status() === 422 && r.text().then((t) => refusals.push(`${r.url()} ${t}`), () => undefined)));
  await page.setViewportSize({ width: 1280, height: 1400 });
  await login(page);
  await withLook(page, async () => {
    // its own start, whatever the specs before left: the head unfrozen and given back to rest (an earlier spec may hold it
    // by hand: released at the end, it would not come back to where it was), the grand master as it is, put back after
    const { grandMaster } = await desk<{ grandMaster: number }>(page, "show.settings");
    await desk(page, "motion.unfreeze", { fixtures: ["spot"] });
    await desk(page, "position.home", { fixtures: ["spot"] });
    await expect.poll(async () => { const first = await universe2(page); await page.waitForTimeout(300); return first === (await universe2(page)); }, { timeout: 8000 }).toBe(true);
    const before = await universe2(page);
    await desk(page, "grandmaster.set", { level: 0 });
    await desk(page, "position.set", { fixtures: ["spot"], pan: 0.2, tilt: 0.2 });
    try {
      const editor = await openEditor(page);
      // the first window refused: said, then the window of the moment asked again after the delay
      await page.route("**/commands/look.frames", (route) => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "refusé pour l'essai" }) }));
      await editor.getByRole("button", { name: "Visualiser" }).click();
      await expect(editor.getByTestId("visu-error")).toBeVisible();
      await page.unroute("**/commands/look.frames");
      await expect(editor.getByTestId("visu-error")).toHaveCount(0, { timeout: 6000 });
      // « Seul » by default: at full, at the look's centre
      await expect(editor.getByTestId("visu-mode-alone")).toHaveAttribute("aria-checked", "true");
      await expect.poll(() => pan(editor), { timeout: 8000 }).toBeCloseTo(0.5, 2);
      await expect(head(editor)).toHaveAttribute("data-level", "1");
      // paused, then over what plays: the frames of « Seul » go at once, and a first refusal is asked again on its own timer
      await editor.getByTestId("visu-play").click();
      await expect(editor.getByTestId("visu-play")).toHaveAttribute("aria-pressed", "false");
      let held = 0;
      await page.route("**/commands/look.frames", async (route) => {
        held++;
        if (held === 1) return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "refusé pour l'essai" }) });
        await new Promise((done) => setTimeout(done, 600)); // slow enough to see the frames of before gone
        return route.continue();
      });
      await editor.getByTestId("visu-mode-live").click();
      await expect(head(editor)).toHaveCount(0);
      await expect(editor.getByTestId("visu-error")).toBeVisible();
      // over what plays: the grand master at 0 (dark), the head where the hand put it (the hand is above a look), still paused
      await expect.poll(() => pan(editor), { timeout: 8000 }).toBeCloseTo(0.2, 2);
      await expect(editor.getByTestId("visu-play")).toHaveAttribute("aria-pressed", "false");
      await page.unroute("**/commands/look.frames");
      await expect(head(editor)).toHaveAttribute("data-level", "0");
      await expect(head(editor)).toHaveAttribute("data-state", "dark");
      await shot(page, editor, "test-results/visu-1280-live.png");
      // still nothing sent but what the hand set: the output is what plays, not the draft
      const playing = await universe2(page);
      await page.waitForTimeout(600);
      expect(await universe2(page)).toBe(playing);
      // a path with no stop yet: nothing to show, nothing asked
      let asked = 0;
      page.on("request", (r) => void (r.url().includes("/commands/look.frames") && asked++));
      await editor.getByTestId("move-aim-path").click();
      await expect(editor.getByTestId("visu-nothing")).toBeVisible();
      await expect(head(editor)).toHaveCount(0); // the frames of the draft before are dropped
      await page.waitForTimeout(500);
      const settled = asked;
      await page.waitForTimeout(1500);
      expect(asked).toBe(settled);
      await editor.getByRole("button", { name: "Fermer", exact: true }).click();
    } finally {
      await desk(page, "grandmaster.set", { level: grandMaster });
      await desk(page, "position.release", { fixtures: ["spot"] });
    }
    await expect.poll(() => universe2(page), { timeout: 8000 }).toBe(before);
  });
  expect(refusals).toEqual([]);
  expect(errors.filter((e) => !/status of 400/.test(e))).toEqual([]); // the refusal made up above
});
