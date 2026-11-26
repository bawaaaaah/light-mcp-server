import { decode, encode } from "@msgpack/msgpack";
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { openPage } from "./nav.js";
import type { LiveBeam } from "../../src/plugins/light/venue/venue.js";

async function goboScene(page: Page) {
  const asset = { id: "a".repeat(64), format: "svg" } as const;
  const missing = { id: "b".repeat(64), format: "png" } as const;
  const closed = { id: "c".repeat(64), format: "svg" } as const;
  const ids = ["bar-0", "bar-1"];
  const reads: string[] = [];
  const fixtureList = "**/commands/venue.fixture.list";
  await page.route(fixtureList, async (route) => {
    const response = await route.fetch();
    const body = await response.json() as { result: { id: string; position?: { x: number; y: number; z: number } }[] };
    for (const fixture of body.result) if (ids.includes(fixture.id)) fixture.position = { x: -1, y: 2, z: 2 };
    await route.fulfill({ response, json: body });
  });
  await page.route("**/commands/library.gobo.get", async (route) => {
    expect(route.request().headers().authorization).toMatch(/^Bearer /);
    const { id } = route.request().postDataJSON() as { id: string };
    reads.push(id);
    const shape = id === closed.id ? '<rect width="64" height="64" fill="black"/>' : '<path fill="white" d="M32 2 60 60 4 60Z"/>';
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${shape}</svg>`;
    const result = id === asset.id || id === closed.id ? { found: true, mime: "image/svg+xml", base64: Buffer.from(svg).toString("base64") } : { found: false };
    await route.fulfill({ json: { ok: true, result } });
  });
  let stream: WebSocketRoute | undefined;
  const output = { color: "#78deaa" };
  const beam: LiveBeam = { x: 0.707, y: 0, z: -0.707, to: { x: 1, y: 2, z: 0 }, angle: 24, gobo: asset, goboOnFloor: true };
  const frame = () => Buffer.from(encode({ t: "evt", topic: "light:preview", data: {
    fixtures: Object.fromEntries(ids.map((id) => [id, [output.color]])),
    beams: Object.fromEntries(ids.map((id) => [id, beam])),
  } }));
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      if (Buffer.isBuffer(message)) {
        const msg = decode(message) as { t: string; topic?: string };
        if (msg.t === "evt" && msg.topic === "light:preview") {
          stream = ws;
          ws.send(frame());
          return;
        }
      }
      ws.send(message);
    });
  });
  await page.goto("/#token=ui-test-token");
  await openPage(page, "Lieu", true);
  const plan = page.locator("#venue-stage");
  return { plan, output, asset, closed, missing, reads, beam, send: () => stream!.send(frame()) };
}

test("a local 2D gobo mask follows illuminated floor hits on the venue and live plans", async ({ page }) => {
  const { plan, output, asset, missing, reads, beam, send } = await goboScene(page);
  const toggle = plan.getByRole("button", { name: "Projeter les gobos" });
  const spots = plan.locator(".gobo-spot");
  const cones = plan.locator(".light-cone");
  await expect(cones).toHaveCount(2);
  expect(reads).toEqual([]);
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  expect(await page.evaluate(() => localStorage.getItem("stageProjectGobos"))).toBeNull();
  await toggle.click();
  await expect(spots).toHaveCount(2);
  expect(reads).toEqual([asset.id]);
  await expect(cones.first()).toHaveAttribute("fill", output.color);
  await expect(spots.first()).toHaveAttribute("mask", /url\(#/);
  await plan.getByRole("button", { name: "Face", exact: true }).click();
  await expect(spots).toHaveCount(2);
  await plan.getByRole("button", { name: "Dessus", exact: true }).click();
  delete beam.goboOnFloor;
  send();
  await expect(spots).toHaveCount(0);
  await expect(cones).toHaveCount(2);
  beam.goboOnFloor = true;
  output.color = "#000000";
  send();
  await expect(cones).toHaveCount(0);
  output.color = "#ffe040";
  beam.gobo = missing;
  send();
  await expect.poll(() => reads).toEqual([asset.id, missing.id]);
  await expect(cones.locator("circle")).toHaveCount(2);
  for (let i = 0; i < 4; i++) send();
  beam.gobo = asset;
  send();
  await expect(spots).toHaveCount(2);
  beam.gobo = missing;
  send();
  await expect(spots).toHaveCount(0);
  beam.gobo = asset;
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await page.getByRole("button", { name: "Plan de scène", exact: true }).click();
  const panel = page.locator(".live-stage-panel");
  const panelToggle = panel.getByRole("button", { name: "Projeter les gobos" });
  await expect(panelToggle).toHaveAttribute("aria-pressed", "true");
  send();
  await expect(panel.locator(".gobo-spot")).toHaveCount(2);
  await panel.getByRole("button", { name: "Faisceaux", exact: true }).click();
  await expect(panelToggle).toBeDisabled();
  await expect(panel.locator(".gobo-spot")).toHaveCount(0);
  expect(reads).toEqual([asset.id, missing.id]);
});

test("a shared 3D gobo texture colours the floor hit and clears with the beam or the local switch", async ({ page }) => {
  await page.addInitScript(() => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The wrapper forwards the original image as its receiver.
    const decodeImage = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = function () {
      if (this.src.startsWith("data:image/")) performance.mark("test-gobo-decode");
      return decodeImage.call(this);
    };
    // eslint-disable-next-line @typescript-eslint/unbound-method -- The wrapper forwards the original WebGL context as its receiver.
    const releaseTexture = WebGL2RenderingContext.prototype.deleteTexture;
    const released = new WeakSet<WebGLTexture>();
    WebGL2RenderingContext.prototype.deleteTexture = function (texture) {
      if (texture) {
        if (released.has(texture)) performance.mark("test-duplicate-release");
        released.add(texture);
        performance.mark("test-texture-release");
      }
      releaseTexture.call(this, texture);
    };
  });
  const marks = (name: string) => page.evaluate(key => performance.getEntriesByName(key).length, name);
  await page.route("**/commands/stage.zone.list", route => route.fulfill({ json: { ok: true, result: [
    { id: "floor", name: "Floor", type: "stage", polygon: [[-4, -2], [4, -2], [4, 5], [-4, 5]], floorHeight: 0.45, protected: false },
  ] } }));
  const { plan, output, asset, closed, missing, reads, beam, send } = await goboScene(page);
  output.color = "#00ffff";
  beam.to.z = 0.45;
  beam.angle = 40;
  const cones = plan.locator(".light-cone");
  await expect(cones).toHaveCount(2);
  send();
  await expect(cones.first()).toHaveAttribute("fill", output.color);
  await plan.getByRole("button", { name: "3D", exact: true }).click();
  const canvas = plan.getByRole("img", { name: "Scène en 3D" });
  const toggle = plan.getByRole("button", { name: "Projeter les gobos" });
  await expect(canvas).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  const light = () => canvas.evaluate(element => {
    const source = element as HTMLCanvasElement;
    const sample = document.createElement("canvas");
    sample.width = 320;
    sample.height = Math.round(320 * source.height / source.width);
    const context = sample.getContext("2d")!;
    context.drawImage(source, 0, 0, sample.width, sample.height);
    const pixels = context.getImageData(0, 0, sample.width, sample.height).data;
    let count = 0;
    let x = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i]! > 100 || pixels[i + 1]! < 210 || pixels[i + 2]! < 210) continue;
      count++;
      x += (i / 4) % sample.width;
    }
    return { count, x: count ? x / count : 0 };
  });
  // The fixture heads and transparent cones are already visible before the patterned disc.
  await expect.poll(async () => (await light()).count).toBeGreaterThan(0);
  const baseline = (await light()).count;
  expect(reads).toEqual([]);
  await toggle.click();
  await expect.poll(async () => (await light()).count).toBeGreaterThan(baseline + 15);
  const first = await light();
  expect(reads).toEqual([asset.id]);
  for (let i = 0; i < 5; i++) send();
  await expect.poll(async () => (await light()).count).toBe(first.count);
  expect(await marks("test-gobo-decode")).toBe(1);
  beam.gobo = closed;
  send();
  await expect.poll(() => marks("test-gobo-decode")).toBe(2);
  await expect.poll(async () => (await light()).count).toBe(baseline);
  beam.gobo = asset;
  send();
  await expect.poll(async () => (await light()).count).toBe(first.count);
  delete beam.goboOnFloor;
  send();
  await expect.poll(async () => (await light()).count).toBe(baseline);
  beam.goboOnFloor = true;
  beam.gobo = missing;
  send();
  await expect.poll(() => reads).toEqual([asset.id, closed.id, missing.id]);
  expect((await light()).count).toBe(baseline);
  beam.gobo = asset;
  beam.to.x = -2;
  send();
  await expect.poll(async () => (await light()).x).toBeLessThan(first.x - 5);
  await expect.poll(async () => (await light()).count).toBeGreaterThan(baseline + 10);
  output.color = "#000000";
  send();
  await expect.poll(async () => (await light()).count).toBe(0);
  output.color = "#00ffff";
  beam.to.x = 1;
  send();
  await expect.poll(async () => (await light()).count).toBe(first.count);
  const releases = await marks("test-texture-release");
  await toggle.click();
  await expect.poll(async () => (await light()).count).toBe(baseline);
  await expect.poll(() => marks("test-texture-release")).toBeGreaterThan(releases);
  expect(await marks("test-gobo-decode")).toBe(2);

  // Leaving 3D while the projector is on must release its texture before the renderer loses its resource table.
  await toggle.click();
  await expect.poll(async () => (await light()).count).toBe(first.count);
  const beforeExit = await marks("test-texture-release");
  await plan.getByRole("button", { name: "Dessus", exact: true }).click();
  await expect(canvas).toHaveCount(0);
  await expect.poll(() => marks("test-texture-release")).toBeGreaterThan(beforeExit);
  await plan.getByRole("button", { name: "3D", exact: true }).click();
  await expect(canvas).toBeVisible();
  await expect.poll(async () => (await light()).count).toBe(first.count);
  expect(await marks("test-duplicate-release")).toBe(0);
  expect(reads).toEqual([asset.id, closed.id, missing.id]);
});
