import { decode, encode } from "@msgpack/msgpack";
import { expect, test, type APIRequestContext, type Page, type WebSocketRoute } from "@playwright/test";

const manufacturer = "Test";
const model = "Dimmer audition";
const fixture = "artnet-test-dimmer";
let sourceId: string;

async function command<T>(request: APIRequestContext, name: string, data: object): Promise<T> {
  const response = await request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data });
  if (!response.ok()) throw new Error(await response.text());
  return ((await response.json()) as { result: T }).result;
}

test.beforeAll(async ({ request }) => {
  const xml = `<FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition">
    <Manufacturer>${manufacturer}</Manufacturer><Model>${model}</Model><Type>Dimmer</Type>
    <Channel Name="Dimmer" Preset="IntensityMasterDimmer"/><Mode Name="Simple"><Channel Number="0">Dimmer</Channel></Mode>
    </FixtureDefinition>`;
  const source = { kind: "import", base64: Buffer.from(xml).toString("base64") };
  const opened = await command<{ version: string; draft: object }>(request, "library.edit.open", { source });
  const args = { source, version: opened.version, draft: opened.draft };
  const { token } = await command<{ token: string }>(request, "library.edit", { ...args, dryRun: true });
  sourceId = (await command<{ id: string }>(request, "library.edit", { ...args, token })).id;
  await command(request, "venue.fixture.put", { fixture: { id: fixture, name: "Gradateur test", manufacturer, model, mode: "Simple", universe: 1, address: 230 } });
});
test.afterAll(async ({ request }) => {
  if (sourceId) {
    await command(request, "venue.fixture.delete", { id: fixture });
    await command(request, "library.delete", { id: sourceId, force: true });
  }
});

type Verb = "prepare" | "start" | "stop";
type Reply = { status: number; body: object };
async function mockPhysical(page: Page, reply: (verb: Verb, body: Record<string, unknown>, socket: WebSocketRoute) => Reply | undefined | Promise<Reply | undefined>) {
  const calls: { verb: Verb; body: Record<string, unknown> }[] = [];
  const endpoint = /\/library\.edit\.audition\.(prepare|start|stop)$/;
  // Fail closed on HTTP, including an accidental retry after a lost WebSocket acknowledgement.
  await page.route(endpoint, async route => {
    await route.abort();
    throw new Error("Physical audition unexpectedly used HTTP: " + route.request().url());
  });
  await page.routeWebSocket(/\/api\/ws/, ws => {
    const server = ws.connectToServer();
    ws.onMessage(async raw => {
      const msg = (typeof raw === "string" ? JSON.parse(raw) : decode(raw)) as { t: string; id: number; method?: string; path?: string; body?: Record<string, unknown> };
      const match = msg.t === "req" && msg.path && endpoint.exec(msg.path);
      if (match) {
        expect(typeof raw).toBe("string"); // JSON control socket, not the binary stream socket
        expect(msg.method).toBe("POST");
        const verb = match[1] as Verb;
        const body = msg.body ?? {};
        calls.push({ verb, body });
        const result = await reply(verb, body, ws);
        if (!result) return;
        const answer = { t: "res", id: msg.id, ...result };
        ws.send(typeof raw === "string" ? JSON.stringify(answer) : Buffer.from(encode(answer)));
      } else server.send(raw);
    });
  });
  return calls;
}

const ok = (result: object): Reply => ({ status: 200, body: { ok: true, result } });
const plan = { token: "test-token", validForMs: 30_000, durationMs: 1000, fixture, name: "Gradateur test",
  mode: "Simple", channel: "Dimmer", offset: 0, universe: 1, address: 230, requested: 22, value: 16 };

async function comparison(page: Page, maySend = true) {
  await page.goto("/#token=ui-test-token");
  await page.getByRole("button", { name: "Bibliothèque", exact: true }).click();
  await page.getByRole("button", { name: `Actions sur ${manufacturer} ${model}`, exact: true }).click();
  await page.getByRole("button", { name: "Modifier la définition…" }).click();
  const editor = page.getByRole("dialog", { name: "Éditeur de définition" });
  await editor.getByRole("tab", { name: "Simulation DMX" }).click();
  const simulate = editor.getByRole("button", { name: "Simuler", exact: true });
  const physical = editor.getByRole("region", { name: "Essai physique Art-Net unicast" });
  const value = editor.getByLabel("Valeur à simuler");
  await value.fill("22");
  await simulate.click();
  await expect(physical).toHaveCount(0);
  await editor.getByLabel("Appareil à comparer").selectOption(fixture);
  await expect(physical).toHaveCount(0);
  await simulate.click();
  if (maySend) await expect(physical).toBeVisible();
  else await expect(editor.getByText("Un essai physique nécessite le droit commands:dmx.")).toBeVisible();
  return { editor, physical, value, simulate, prepare: physical.getByRole("button", { name: "Préparer l’essai" }),
    confirm: physical.getByRole("button", { name: "Confirmer et envoyer sur Art-Net" }), stop: physical.getByRole("button", { name: "Arrêter l’essai" }) };
}

test("prepares without starting, confirms once, and stops the original physical test after a change of input", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install();
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  const calls = await mockPhysical(page, async verb => {
    if (verb === "prepare") return ok(plan);
    if (verb === "start") { await delayed; return ok({ id: "test-run", durationMs: 1000 }); }
    return ok({ stopped: true, restoration: "restored" });
  });
  const { physical, prepare, confirm, stop, value } = await comparison(page);
  expect(calls).toEqual([]);
  await prepare.press("Enter");
  await expect(confirm).toBeVisible();
  await expect(prepare).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(physical).toContainText("Gradateur test");
  await expect(physical).toContainText("Dimmer · Univers 1 · adresse 230");
  await expect(physical.getByText("Octet d’essai avant limites finales", { exact: true })).toBeVisible();
  await expect(physical.locator("dd")).toHaveText(["22", "16", /1\s?000 ms/]);
  expect(calls.map(row => row.verb)).toEqual(["prepare"]);
  const selection = calls[0].body;
  expect(selection).toEqual({ source: { kind: "library", id: sourceId, action: "edit" }, version: expect.any(String), mode: "mode-0", slot: "slot-0", fixture, value: 22 });
  await page.keyboard.press("Tab");
  await expect(confirm).toBeFocused();
  await confirm.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect.poll(() => calls.map(row => row.verb)).toEqual(["prepare", "start"]);
  expect(calls[1].body).toEqual({ ...selection, token: plan.token, confirm: true });
  await value.fill("23");
  await page.clock.pauseAt(new Date(Date.now() + 2000));
  await page.clock.fastForward(1500);
  release();
  await expect(stop).toBeVisible();
  await expect(value).toBeFocused();
  await expect(physical.getByRole("status")).toContainText("La durée prévue est écoulée");
  expect(calls).toHaveLength(2);
  await stop.click();
  await expect(physical.getByRole("status")).toHaveText("Essai arrêté. Aucune restitution en attente côté serveur.");
  expect(calls[2]).toEqual({ verb: "stop", body: { id: "test-run" } });
});

test("reveals the whole stop button above the desktop footer on first activation", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const calls = await mockPhysical(page, verb => {
    if (verb === "prepare") return ok(plan);
    if (verb === "start") return ok({ id: "visible-stop", durationMs: 1000 });
    return ok({ stopped: true, restoration: "restored" });
  });
  const { physical, prepare, confirm, stop } = await comparison(page);
  await prepare.press("Enter");
  await expect(confirm).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(confirm).toBeFocused();
  await confirm.scrollIntoViewIfNeeded();
  const outerScroll = await page.evaluate(() => window.scrollY);
  await confirm.click();
  await expect(stop).toBeInViewport({ ratio: 1 });
  await expect(physical.getByRole("heading")).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(outerScroll);
  await stop.click();
  expect(calls.map(call => call.verb)).toEqual(["prepare", "start", "stop"]);
});

test("invalidates physical consent after expiry, changes and late replies, and explains refusals", async ({ page }) => {
  let attempt = 0;
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const calls = await mockPhysical(page, async (verb, body) => {
    if (verb === "prepare") {
      attempt++;
      if (attempt === 1) return ok({ ...plan, validForMs: 500 });
      if (attempt === 2) await delayed;
      if (attempt === 3) return { status: 403, body: { error: "Commande refusée.", detail: { reason: "session" } } };
      return ok({ ...plan, requested: body.value, token: `consent-${attempt}` });
    }
    return { status: 409, body: { error: "Le patch a changé.", detail: { reason: "patch" } } };
  });
  const { physical, prepare, confirm, value, simulate } = await comparison(page);
  await prepare.click();
  await expect(confirm).toBeVisible();
  await expect(physical.getByRole("status")).toContainText("La préparation a expiré.");
  await expect(confirm).toHaveCount(0);
  expect(calls.map(row => row.verb)).toEqual(["prepare"]);
  await prepare.click();
  await expect.poll(() => attempt).toBe(2);
  await value.fill("23");
  release();
  await expect(physical).toHaveCount(0);
  await simulate.click();
  await prepare.click();
  await expect(physical.getByRole("alert")).toContainText("Commande refusée. (session)");
  await expect(confirm).toHaveCount(0);
  await prepare.click();
  await expect(confirm).toBeVisible();
  await value.fill("24");
  await simulate.click();
  await expect(prepare).toBeEnabled();
  await expect(confirm).toHaveCount(0);
  await prepare.click();
  await confirm.click();
  await expect(physical.getByRole("alert")).toContainText("Le patch a changé. (patch)");
  await expect(prepare).toBeEnabled();
  expect(calls.map(row => row.verb)).toEqual(["prepare", "prepare", "prepare", "prepare", "prepare", "start"]);
  expect(calls.at(-1)?.body).toMatchObject({ value: 24, token: "consent-5" });
});

test("drops the WS ticket on disconnect and never resends a start whose reply was lost", async ({ page }) => {
  let socket: WebSocketRoute | undefined;
  let count = 0;
  const calls = await mockPhysical(page, async (verb, _body, ws) => {
    socket = ws;
    if (verb === "prepare") return ok({ ...plan, token: `socket-ticket-${++count}` });
    if (verb === "start") { await ws.close(); return; }
    throw new Error("Unexpected stop");
  });
  const { physical, prepare, confirm } = await comparison(page);
  await prepare.click();
  await expect(confirm).toBeVisible();
  await socket!.close();
  await expect(physical.getByText(/La liaison de contrôle est interrompue/)).toBeVisible();
  await expect(confirm).toHaveCount(0);
  await expect(prepare).toBeEnabled();
  await expect(confirm).toHaveCount(0);
  await prepare.click();
  await confirm.click();
  await expect(physical.getByText("L’état de l’essai est inconnu. Vérifiez la sortie.")).toBeVisible();
  await expect(physical.getByRole("alert")).toHaveText("Aucune réponse confirmée sur la liaison de contrôle.");
  await expect(prepare).toBeEnabled(); // reconnected: only an explicit new preparation is possible
  await expect(confirm).toHaveCount(0);
  expect(calls.map(call => call.verb)).toEqual(["prepare", "prepare", "start"]);
  expect(calls[2].body.token).toBe("socket-ticket-2");
});

test("ends a late start by its own id when the operator has left the panel", async ({ page }) => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const calls = await mockPhysical(page, async verb => {
    if (verb === "prepare") return ok(plan);
    if (verb === "start") { await pending; return ok({ id: "late-test", durationMs: 1000 }); }
    return ok({ stopped: false, restoration: "not-active" });
  });
  const { editor, prepare, confirm } = await comparison(page);
  await prepare.click();
  await confirm.click();
  await expect.poll(() => calls.length).toBe(2);
  await editor.getByRole("tab", { name: "Canaux" }).click();
  release();
  await expect.poll(() => calls.at(-1)).toEqual({ verb: "stop", body: { id: "late-test" } });
});

test("keeps simulation available without permission to send an Art-Net test", async ({ page }) => {
  const calls = await mockPhysical(page, () => { throw new Error("Unexpected hardware command"); });
  await page.route("**/api/auth/me", async route => {
    const response = await route.fetch();
    const me = await response.json() as Record<string, unknown>;
    await route.fulfill({ response, json: { ...me, rights: ["show:write", "dashboards:view"] } });
  });
  const { editor, physical } = await comparison(page, false);
  await expect(editor.getByRole("region", { name: "Résultat de la simulation" })).toContainText("Univers 1 · adresse 230");
  await expect(physical).toHaveCount(0);
  expect(calls).toEqual([]);
});

const touchTest = test.extend({ hasTouch: true, viewport: { width: 390, height: 844 } });
touchTest("reports a failed restoration after an explicit stop on a phone", async ({ page }) => {
  const calls = await mockPhysical(page, verb => {
    if (verb === "prepare") return ok(plan);
    if (verb === "start") return ok({ id: "failed-restore", durationMs: 1000 });
    return ok({ stopped: true, restoration: "restoration-failed" });
  });
  const { physical, prepare, confirm, stop } = await comparison(page);
  await prepare.tap();
  expect((await confirm.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await confirm.tap();
  expect((await stop.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await stop.tap();
  await expect(physical.getByRole("alert")).toHaveText("Le retour à la sortie normale n’est pas confirmé. Vérifiez l’appareil.");
  await expect(stop).toHaveCount(0);
  expect(calls.map(row => row.verb)).toEqual(["prepare", "start", "stop"]);
});
