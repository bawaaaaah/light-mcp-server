import { decode, encode } from "@msgpack/msgpack";
import { expect, test, type WebSocketRoute } from "@playwright/test";
import type { LiveBeam } from "../../src/plugins/light/venue/venue.js";

test("a local 2D gobo mask follows illuminated floor hits on the venue and live plans", async ({ page }) => {
  const asset = { id: "a".repeat(64), format: "svg" } as const;
  const missing = { id: "b".repeat(64), format: "png" } as const;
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
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path fill="white" d="M32 2 60 60 4 60Z"/></svg>';
    const result = id === asset.id ? { found: true, mime: "image/svg+xml", base64: Buffer.from(svg).toString("base64") } : { found: false };
    await route.fulfill({ json: { ok: true, result } });
  });
  let stream: WebSocketRoute | undefined;
  let color = "#78deaa";
  const beam: LiveBeam = { x: 0.707, y: 0, z: -0.707, to: { x: 1, y: 2, z: 0 }, angle: 24, gobo: asset, goboOnFloor: true };
  const frame = () => Buffer.from(encode({ t: "evt", topic: "light:preview", data: {
    fixtures: Object.fromEntries(ids.map((id) => [id, [color]])),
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
  await page.getByRole("button", { name: "Lieu", exact: true }).click();
  const plan = page.locator("#venue-stage");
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
  await expect(cones.first()).toHaveAttribute("fill", color);
  await expect(spots.first()).toHaveAttribute("mask", /url\(#/);
  await plan.getByRole("button", { name: "Face", exact: true }).click();
  await expect(spots).toHaveCount(2);
  await plan.getByRole("button", { name: "Dessus", exact: true }).click();
  delete beam.goboOnFloor;
  stream!.send(frame());
  await expect(spots).toHaveCount(0);
  await expect(cones).toHaveCount(2);
  beam.goboOnFloor = true;
  color = "#000000";
  stream!.send(frame());
  await expect(cones).toHaveCount(0);
  color = "#ffe040";
  beam.gobo = missing;
  stream!.send(frame());
  await expect.poll(() => reads).toEqual([asset.id, missing.id]);
  await expect(cones.locator("circle")).toHaveCount(2);
  for (let i = 0; i < 4; i++) stream!.send(frame());
  beam.gobo = asset;
  stream!.send(frame());
  await expect(spots).toHaveCount(2);
  beam.gobo = missing;
  stream!.send(frame());
  await expect(spots).toHaveCount(0);
  beam.gobo = asset;
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await page.getByRole("button", { name: "Scène", exact: true }).click();
  const panel = page.locator(".live-stage-panel");
  const panelToggle = panel.getByRole("button", { name: "Projeter les gobos" });
  await expect(panelToggle).toHaveAttribute("aria-pressed", "true");
  stream!.send(frame());
  await expect(panel.locator(".gobo-spot")).toHaveCount(2);
  await panel.getByRole("button", { name: "Faisceaux", exact: true }).click();
  await expect(panelToggle).toBeDisabled();
  await expect(panel.locator(".gobo-spot")).toHaveCount(0);
  expect(reads).toEqual([asset.id, missing.id]);
});
