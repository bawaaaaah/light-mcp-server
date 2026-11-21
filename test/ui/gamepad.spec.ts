import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

const headers = { authorization: "Bearer ui-test-token" };
const zoomHead = "t10-gamepad-opens";
const reverseHead = "t10-gamepad-closes";
const source = {
  kind: "import",
  base64: Buffer.from(`<FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">
    <Manufacturer>Test</Manufacturer><Model>Gamepad Zoom</Model><Type>Moving Head</Type>
    <Channel Name="Pan" Preset="PositionPan"/><Channel Name="Tilt" Preset="PositionTilt"/>
    <Channel Name="Wide" Preset="BeamZoomSmallBig"/><Channel Name="Narrow" Preset="BeamZoomBigSmall"/>
    <Mode Name="Wide"><Channel Number="0">Pan</Channel><Channel Number="1">Tilt</Channel><Channel Number="2">Wide</Channel></Mode>
    <Mode Name="Narrow"><Channel Number="0">Pan</Channel><Channel Number="1">Tilt</Channel><Channel Number="2">Narrow</Channel></Mode>
  </FixtureDefinition>`).toString("base64"),
};

async function command<T = unknown>(request: APIRequestContext, name: string, data: object = {}): Promise<T> {
  const response = await request.post(`/api/plugins/light/commands/${name}`, { headers, data });
  if (!response.ok()) throw new Error(await response.text());
  return ((await response.json()) as { result: T }).result;
}

test.beforeAll(async ({ request }) => {
  const { version, draft } = await command<{ version: string; draft: object }>(request, "library.edit.open", { source });
  const args = { source, version, draft };
  const { token } = await command<{ token: string }>(request, "library.edit", { ...args, dryRun: true });
  await command(request, "library.edit", { ...args, token });
  for (const [id, name, mode, address] of [[zoomHead, "Lyre A", "Wide", 100], [reverseHead, "Lyre B", "Narrow", 120]] as const) {
    await command(request, "venue.fixture.put", { fixture: { id, name, manufacturer: "Test", model: "Gamepad Zoom", mode, universe: 2, address } });
  }
});

test.afterEach(async ({ request }) => {
  await command(request, "position.release", { fixtures: [zoomHead, reverseHead, "spot"] });
});

test.afterAll(async ({ request }) => {
  for (const id of [zoomHead, reverseHead]) {
    const faders = await command<{ id: string; channels: { fixture: string }[] }[]>(request, "fader.list");
    for (const fader of faders.filter((f) => f.channels.some((c) => c.fixture === id))) await command(request, "fader.delete", { id: fader.id });
    await command(request, "venue.fixture.delete", { id });
  }
  const { definitions: rows } = await command<{ definitions: { id: string; manufacturer: string; model: string }[] }>(request, "library.list");
  const testDefinition = rows.find((row) => row.manufacturer === "Test" && row.model === "Gamepad Zoom");
  if (testDefinition) await command(request, "library.delete", { id: testDefinition.id, force: true });
});

interface Controller {
  axes: number[];
  buttons: number[];
  reads: number;
  connected: boolean;
  hidden: boolean;
}
type GamepadWindow = typeof globalThis & { controller: Controller };

async function driver(page: Page, token = "ui-test-token") {
  await page.addInitScript(() => {
    const controller = { axes: [0, 0, 0, 0], buttons: Array<number>(17).fill(0), reads: 0, connected: true, hidden: false };
    (globalThis as GamepadWindow).controller = controller;
    Object.defineProperty(document, "hidden", { get: () => controller.hidden });
    Object.defineProperty(navigator, "getGamepads", { value: () => {
      controller.reads++;
      return [controller.connected ? { id: "synthetic-pad", index: 0, connected: true, mapping: "standard", axes: controller.axes,
        buttons: controller.buttons.map((value) => ({ value, pressed: value > 0.5 })) } : null];
    } });
  });
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  page.on("request", (request) => {
    if (!request.headers()["x-light-show-generation"]) return;
    calls.push({ name: request.url().split("/").pop()!, args: request.postDataJSON() as Record<string, unknown> });
  });
  await page.goto(`/#token=${token}`);
  await page.getByRole("button", { name: "Manette", exact: true }).click();
  const left = page.getByLabel("Stick gauche");
  const right = page.getByLabel("Stick droit");
  await left.selectOption(zoomHead);
  await expect(right.locator(`option[value="${zoomHead}"]`)).toHaveCount(0);
  await right.selectOption(reverseHead);
  const tick = (inputs: Partial<Controller>) => page.evaluate((values) => {
    Object.assign((globalThis as GamepadWindow).controller, values);
    if (values.hidden !== undefined) document.dispatchEvent(new Event("visibilitychange"));
  }, inputs);
  const reads = () => page.evaluate(() => (globalThis as GamepadWindow).controller.reads);
  const start = page.getByRole("button", { name: "Activer", exact: true });
  const active = page.getByText("Manette active", { exact: true });
  const writes = () => calls.filter(({ name }) => name !== "position.list" && name !== "fader.list");
  return { left, right, tick, reads, start, active, writes, calls };
}

test("T10: explicit arming, relative sticks, opposite zoom directions, bumper and safe shutdown", async ({ page, request }, info) => {
  await page.setViewportSize({ width: 1260, height: 820 });
  await command(request, "position.set", { fixtures: [zoomHead], pan: 0.3, tilt: 0.55 });
  await command(request, "position.set", { fixtures: [reverseHead], pan: 0.4, tilt: 0.7 });
  const { left, right, tick, reads, start, active, writes, calls } = await driver(page);
  expect(await reads()).toBe(0);
  await tick({ axes: [1, 0, 0, -1] });
  await start.click();
  await expect(page.getByText(/Recentrez les sticks/)).toBeVisible();
  expect(writes()).toEqual([]);
  await tick({ axes: [0, 0, 0, 0] });
  await expect(active).toBeVisible();
  await page.screenshot({ path: info.outputPath("gamepad.png") });
  await tick({ axes: [1, 0, 0, -1] });
  await expect.poll(() => writes().filter(({ name }) => name === "position.set").length).toBeGreaterThanOrEqual(2);
  await tick({ axes: [0, 0, 0, 0], buttons: [0, 0, 0, 0, 0, 0, 0.5, 0.5] });
  const moves = writes().filter(({ name }) => name === "position.set");
  expect(moves[0]!.args.fixtures).toEqual([zoomHead]);
  expect(moves[0]!.args.pan).toBeCloseTo(0.315, 2);
  expect(moves[0]!.args.tilt).toBeUndefined();
  expect(moves[1]!.args.fixtures).toEqual([reverseHead]);
  expect(moves[1]!.args.tilt).toBeCloseTo(0.685, 2);
  expect(moves[1]!.args.pan).toBeUndefined();
  await expect.poll(() => writes().filter(({ name }) => name === "fader.channel").length).toBe(2);
  const faders = writes().filter(({ name }) => name === "fader.channel");
  expect(faders[0]!.args).toMatchObject({ fixture: zoomHead, offset: 2, level: 121 / 255 });
  expect(faders[1]!.args).toMatchObject({ fixture: reverseHead, offset: 2, level: 134 / 255 });
  await tick({ axes: [1, 0, 0, 0], buttons: [0, 0, 0, 0, 1, 0, 0.5, 0.5] });
  await expect(left).toHaveValue("spot");
  await expect(right).toHaveValue(reverseHead);
  await expect(page.getByText(/Recentrez les sticks/)).toBeVisible();
  expect(writes().some(({ args }) => (args.fixtures as string[] | undefined)?.includes("spot"))).toBe(false);
  await tick({ axes: [0, 0, 0, 0], buttons: Array<number>(17).fill(0) });
  await expect(active).toBeVisible();
  await tick({ axes: [1, 0, 0, 0] });
  await expect.poll(() => writes().some(({ args }) => (args.fixtures as string[] | undefined)?.includes("spot"))).toBe(true);
  await tick({ hidden: true });
  await expect(start).toBeDisabled();
  const hiddenReads = await reads();
  const hiddenCalls = calls.length;
  await page.waitForTimeout(180);
  expect(await reads()).toBe(hiddenReads);
  expect(calls).toHaveLength(hiddenCalls);
  await tick({ hidden: false, axes: [0, 0, 0, 0] });
  await start.click();
  await expect(active).toBeVisible();
  await tick({ connected: false });
  await expect(page.getByText(/Aucune manette standard détectée/)).toBeVisible();
  const stoppedReads = await reads();
  await tick({ connected: true, axes: [1, 0, 1, 0] });
  await page.waitForTimeout(180);
  expect(await reads()).toBe(stoppedReads);
  expect(writes().every(({ name }) => ["position.set", "fader.channel", "fader.level"].includes(name))).toBe(true);
});

test("T10: stale HTTP generation refuses a movement before mutating the active show", async ({ request }) => {
  const state = await request.get("/api/plugins/light/state", { headers });
  const { show, showGeneration } = (await state.json()) as { show: { id: string }; showGeneration: string };
  const other = await command<{ id: string }>(request, "show.create", { name: "T10 Show échange", venue: "current" });
  try {
    await command(request, "show.open", { id: show.id });
    const response = await request.post("/api/plugins/light/commands/position.set", {
      headers: { ...headers, "x-light-show-generation": showGeneration },
      data: { fixtures: [zoomHead], pan: 0.1 },
    });
    expect(response.status()).toBe(409);
    const list = await command<{ manual: unknown }[]>(request, "position.list", { fixtures: [zoomHead] });
    expect(list[0]?.manual).toBeNull();
  } finally {
    await command(request, "show.open", { id: show.id });
    await command(request, "show.delete", { id: other.id });
  }
});


test("T10: stopping drops the pending stick movement while a sent-position read is delayed", async ({ page }) => {
  const { tick, reads, start, active, writes } = await driver(page);
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/commands/position.list", async (route) => {
    if (route.request().headers()["x-light-show-generation"]) await delayed;
    await route.continue().catch(() => undefined); // the browser may have aborted this request already
  });
  await start.click();
  await expect(active).toBeVisible();
  const moving = page.waitForRequest((request) => request.url().endsWith("/position.list") && Boolean(request.headers()["x-light-show-generation"]));
  await tick({ axes: [1, 0, 0, 0] });
  await moving;
  await tick({ axes: [-1, 0, 0, 0] });
  await page.getByRole("button", { name: "Arrêter", exact: true }).click();
  const readsAtStop = await reads();
  release();
  await page.waitForTimeout(180);
  expect(writes()).toEqual([]);
  expect(await reads()).toBe(readsAtStop);
});


interface TestFader { id: string; name: string; channels: { fixture: string; offset: number }[]; level: number }

test("T10: a delayed level refuses a reassigned fader and delayed creation refuses a repatched zoom", async ({ request }) => {
  const [head] = await command<{ zoom: object }[]>(request, "position.list", { fixtures: [zoomHead] });
  const zoom = head!.zoom;
  const original = await command<TestFader>(request, "fader.channel", { fixture: zoomHead, offset: 2 });
  const reassigned = { ...original, channels: [{ fixture: reverseHead, offset: 0 }], level: 0.25 };
  await command(request, "fader.put", { fader: reassigned });
  try {
    const delayed = await request.post("/api/plugins/light/commands/fader.level", { headers, data: { id: original.id, level: 0.9, zoom } });
    expect(delayed.status()).toBe(422);
    const faders = await command<TestFader[]>(request, "fader.list");
    expect(faders.find(({ id }) => id === original.id)).toMatchObject({ level: 0.25, channels: reassigned.channels });
  } finally {
    await command(request, "fader.delete", { id: original.id });
  }
  const patch = await command<{ id: string; address: number }[]>(request, "venue.fixture.list");
  const fixture = patch.find(({ id }) => id === zoomHead)!;
  await command(request, "venue.fixture.put", { fixture: { ...fixture, address: fixture.address + 10 } });
  try {
    const delayed = await request.post("/api/plugins/light/commands/fader.channel", { headers, data: { fixture: zoomHead, offset: 2, level: 0.9, zoom } });
    expect(delayed.status()).toBe(422);
    const faders = await command<TestFader[]>(request, "fader.list");
    expect(faders.some((fader) => fader.channels.some(({ fixture: id, offset }) => id === zoomHead && offset === 2))).toBe(false);
  } finally {
    await command(request, "venue.fixture.put", { fixture });
  }
});

test("T10: Panic invalidates a pending position write before it can claim a head again", async ({ request }) => {
  const state = await request.get("/api/plugins/light/state", { headers });
  const { showGeneration } = (await state.json()) as { showGeneration: string };
  await command(request, "position.set", { fixtures: [zoomHead], pan: 0.4 });
  await command(request, "panic");
  try {
    const delayed = await request.post("/api/plugins/light/commands/position.set", {
      headers: { ...headers, "x-light-show-generation": showGeneration },
      data: { fixtures: [zoomHead], pan: 0.7 },
    });
    expect(delayed.status()).toBe(409);
    const list = await command<{ manual: unknown }[]>(request, "position.list", { fixtures: [zoomHead] });
    expect(list[0]?.manual).toBeNull();
  } finally {
    await command(request, "panic.undo");
  }
});

test("T10: a level-only operator discovers a fader created after their first pull", async ({ page, request }) => {
  const roleResponse = await request.post("/api/auth/roles", { headers, data: { name: "T10 Opérateur zoom", rights: ["dashboards:view", "commands:position", "commands:level"] } });
  expect(roleResponse.ok()).toBe(true);
  const { id: role } = (await roleResponse.json()) as { id: string };
  const userResponse = await request.post("/api/auth/users", { headers, data: { name: "T10 opérateur", role, pin: "8613" } });
  expect(userResponse.ok()).toBe(true);
  const { id: user } = (await userResponse.json()) as { id: string };
  try {
    const login = await request.post("/api/auth/login", { data: { user, pin: "8613" } });
    expect(login.ok()).toBe(true);
    const { token } = (await login.json()) as { token: string };
    const { start, active, tick, calls, writes } = await driver(page, token);
    await start.click();
    await expect(active).toBeVisible();
    const lookup = page.waitForResponse((response) => response.url().endsWith("/fader.list") && Boolean(response.request().headers()["x-light-show-generation"]));
    await tick({ buttons: [0, 0, 0, 0, 0, 0, 0.4, 0] });
    await lookup;
    await page.waitForTimeout(150);
    expect(calls.filter(({ name }) => name === "fader.list")).toHaveLength(1);
    expect(writes()).toEqual([]);
    const fader = await command<TestFader>(request, "fader.channel", { fixture: zoomHead, offset: 2 });
    await tick({ buttons: Array<number>(17).fill(0) });
    await page.waitForTimeout(70);
    await tick({ buttons: [0, 0, 0, 0, 0, 0, 0.8, 0] });
    await expect.poll(() => writes().some(({ name, args }) => name === "fader.level" && args.id === fader.id)).toBe(true);
    expect(calls.filter(({ name }) => name === "fader.list")).toHaveLength(2);
    await page.getByRole("button", { name: "Arrêter", exact: true }).click();
  } finally {
    await request.delete(`/api/auth/users/${user}`, { headers });
    await request.delete(`/api/auth/roles/${role}`, { headers });
  }
});


test("T10: zoom fader creation checks level rights again before applying its initial value", async ({ request }) => {
  const roleResponse = await request.post("/api/auth/roles", { headers, data: { name: "T10 Éditeur test", rights: ["dashboards:view", "show:write", "commands:level"] } });
  expect(roleResponse.ok()).toBe(true);
  const { id: role } = (await roleResponse.json()) as { id: string };
  const userResponse = await request.post("/api/auth/users", { headers, data: { name: "T10 édition", role, pin: "8614" } });
  expect(userResponse.ok()).toBe(true);
  const { id: user } = (await userResponse.json()) as { id: string };
  const fixture = reverseHead;
  const faders = await command<TestFader[]>(request, "fader.list");
  for (const fader of faders.filter((f) => f.channels.some((c) => c.fixture === fixture && c.offset === 2))) await command(request, "fader.delete", { id: fader.id });
  try {
    const login = await request.post("/api/auth/login", { data: { user, pin: "8614" } });
    expect(login.ok()).toBe(true);
    const { token } = (await login.json()) as { token: string };
    const [head] = await command<{ zoom: object }[]>(request, "position.list", { fixtures: [fixture] });
    const updated = await request.patch(`/api/auth/roles/${role}`, { headers, data: { rights: ["dashboards:view", "show:write"] } });
    expect(updated.ok()).toBe(true);
    const endpoint = "/api/plugins/light/commands/fader.channel";
    const target = { fixture, offset: 2, level: 0.75 };
    const editor = { authorization: `Bearer ${token}` };
    const denied = await request.post(endpoint, { headers: editor, data: { ...target, zoom: head!.zoom } });
    expect(denied.status()).toBe(403);
    const after = await command<TestFader[]>(request, "fader.list");
    expect(after.some((fader) => fader.channels.some(({ fixture: id, offset }) => id === fixture && offset === 2))).toBe(false);
    const ordinary = await request.post(endpoint, { headers: editor, data: target });
    expect(ordinary.ok()).toBe(true);
    expect((await ordinary.json()) as unknown).toMatchObject({ result: { created: true, level: 0.75 } });
  } finally {
    await request.delete(`/api/auth/users/${user}`, { headers });
    await request.delete(`/api/auth/roles/${role}`, { headers });
  }
});
