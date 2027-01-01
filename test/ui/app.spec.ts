import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { request as pwRequest, type APIRequestContext, type Download, type Locator, type Page, type Request, type Route, type WebSocketRoute } from "@playwright/test";
import { expect, pauseClock, test as base } from "./fixtures.js";
import { afterResize, OFF_CENTRE, openEditTools, openFixturePanel, openPage } from "./nav.js";
import { command as runCommand } from "./command.js";
import { discardDraft, dismissQuestion, onDialog, onceDialog, pressYes } from "./dialogs.js";

/** The UI test server's port, as playwright.config.ts starts it (UI_PORT, 8799 by default). */
const PORT = Number(process.env.UI_PORT ?? 8799);

/** Collects page errors and console errors; every test asserts there are none. */
function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    // a refused request is logged without saying which: its address is added, to tell an expected refusal from another
    if (m.type() === "error") errors.push(`console: ${m.text()}${/Failed to load resource/.test(m.text()) ? ` (${m.location().url})` : ""}`);
  });
  return errors;
}

/** PINs set by test/ui/server.ts, and the user each one belongs to. */
const PIN_USERS: Record<string, string> = { "1234": "regisseur", "9999": "admin", "5678": "benevole", "1357": "lecture" };

async function login(page: Page, pin = "1234", user = PIN_USERS[pin]!): Promise<void> {
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption(user);
  await page.getByPlaceholder(/PIN/).fill(pin);
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
}

/** Reads a universe through the API with the session token of the page. */
async function dmx(page: Page, universe = 1): Promise<number[]> {
  return page.evaluate(async (u) => {
    const token = sessionStorage.getItem("token");
    const res = await fetch("/api/plugins/light/commands/dmx.get", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ universe: u }) });
    return ((await res.json()) as { result: { values: number[] } }).result.values;
  }, universe);
}

/**
 * Runs a command with the session token of the page. The app reloads itself when the open show
 * changes (a switch, a restore): a call caught by that reload waits for it and runs again.
 */
/** A dashboard as dashboard.list returns it, with the widget fields the tests read or patch. */
type TestDashboard = { id: string; widgets: { id: string; kind: string; x: number; y: number; w: number; h: number; target?: string; label?: string; mode?: string; color?: string }[] };

async function api(page: Page, name: string, args: unknown = {}): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await page.evaluate(
        async ([n, a]) => {
          const res = await fetch(`/api/plugins/light/commands/${n}`, { method: "POST", headers: { authorization: `Bearer ${sessionStorage.getItem("token")}`, "content-type": "application/json" }, body: JSON.stringify(a) });
          return ((await res.json()) as { result: unknown }).result;
        },
        [name, args] as const,
      );
    } catch (err) {
      if (attempt >= 3 || !/Execution context was destroyed|navigation/i.test(String(err))) throw err;
      await page.waitForLoadState("load");
    }
  }
}

/** Commands through a request context of their own: no page needed, so a test cut by the timeout (page closed) can still put everything back. */
type Desk = { call: (name: string, args?: unknown) => Promise<unknown> };

/** Registers how to undo a change, once the change is about to be made (or the state saved); the undos run last in, first out, with a client of their own. */
type Restore = (label: string, undo: (desk: Desk) => Promise<unknown>) => void;

/**
 * The tests that change the show's state take `desk` (commands through a request context of their own) and `restore`.
 * The undos run in the fixture's teardown, which the runner awaits, timeout or not. After a timeout the runner starts it
 * without waiting for the test's body, which may still be writing: the teardown first refuses the body's `desk` calls,
 * waits for those in flight, closes the page, and only then undoes, each undo in a try of its own, with an internal client.
 * The teardown has a time limit of its own (RESTORE_TIMEOUT) apart from the test's 30 s. A failure is reported after the test's own error.
 */
const RESTORE_TIMEOUT = 120_000;
const test = base.extend<{ context_: APIRequestContext; gate: { closing: boolean; inFlight: Set<Promise<unknown>> }; desk: Desk; restore: Restore }>({
  context_: async ({ baseURL }, provide) => {
    const ctx = await pwRequest.newContext({ baseURL });
    await provide(ctx);
    await ctx.dispose();
  },
  gate: async ({ context_: _ctx }, provide) => provide({ closing: false, inFlight: new Set() }),
  desk: async ({ context_: ctx, gate }, provide) =>
    provide({
      call: (name, args) => {
        if (gate.closing) return Promise.reject(new Error(`${name}: refused, the test is being torn down`));
        const run = runCommand(ctx, name, args);
        gate.inFlight.add(run);
        return run.finally(() => gate.inFlight.delete(run));
      },
    }),
  restore: [
    async ({ context_: ctx, gate, page }, provide) => {
      const undos: [string, (desk: Desk) => Promise<unknown>][] = [];
      await provide((label, undo) => void undos.push([label, undo]));
      gate.closing = true; // the body may still be running (a timeout does not wait for it): it writes nothing more
      await Promise.allSettled([...gate.inFlight]);
      await page.close().catch(() => undefined); // nor through the page
      const internal: Desk = { call: (name, args) => runCommand(ctx, name, args) };
      const failed: string[] = [];
      for (const [label, undo] of undos.reverse()) {
        try {
          await undo(internal);
        } catch (err) {
          failed.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (failed.length) throw new Error(`restoration steps that failed:\n${failed.join("\n")}`);
    },
    { timeout: RESTORE_TIMEOUT },
  ],
});

/** The ids of the venues on the machine. */
const venueIds = async (d: Desk): Promise<string[]> => ((await d.call("venue.list")) as { id: string }[]).map((v) => v.id);

/** Deletes the venues a test left behind (an import or a detach makes one): those not in `before` that no show plays on (venue.delete refuses any other). */
async function deleteNewVenues(d: Desk, before: readonly string[]): Promise<void> {
  for (const venue of (await d.call("venue.list")) as { id: string; shows: string[] }[]) {
    if (!before.includes(venue.id) && venue.shows.length === 0) await d.call("venue.delete", { id: venue.id });
  }
  expect((await venueIds(d)).sort(), "no venue left behind").toEqual([...before].sort());
}

/** The ids of the looks being played now. */
const activeLooks = async (desk: Desk): Promise<string[]> => ((await desk.call("look.list")) as { id: string; active?: boolean }[]).filter((l) => l.active).map((l) => l.id);

/**
 * For a test that starts looks through the interface: registers, before it does, the stop of exactly what it started
 * (the looks playing at the end that were not playing at the start), so the specs after it find a quiet output.
 */
async function stopWhatStarts(desk: Desk, restore: Restore): Promise<void> {
  const before = new Set(await activeLooks(desk));
  restore("started looks stopped", async (d) => {
    for (const id of await activeLooks(d)) if (!before.has(id)) await d.call("look.stop", { id });
  });
}

/**
 * The bytes of a download the server served (export.download, T57: a single-use link, so the test cannot fetch it
 * again, and a route does not see a download's request). Read from the browser's own download, bounded: a download
 * left unfinished on a loaded machine has no time limit of its own.
 */
async function downloadedBytes(download: Download, timeoutMs = 15_000): Promise<Buffer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of await download.createReadStream()) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  })();
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`download of ${download.suggestedFilename()} unfinished after ${timeoutMs} ms`)), timeoutMs); });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits out the launch guard, then launches from the preview sheet and waits for it to close. */
async function launchFromSheet(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(450);
  const dialog = page.getByRole("dialog", { name: `Aperçu avant lancement : ${name}` });
  await dialog.getByRole("button", { name: "Lancer" }).click();
  await expect(dialog).toHaveCount(0);
}

/** Leaves the edit mode without saving; what was changed is asked about first, and given up. */
async function leaveEdit(page: Page): Promise<void> {
  const cancel = onceDialog(page, (dialog) => dialog.accept());
  try {
    await page.getByRole("button", { name: "Quitter sans enregistrer" }).click();
    // with nothing changed no question comes: the watcher is stopped once the mode is left, not left waiting for a later question
    await expect(page.getByRole("button", { name: "Quitter sans enregistrer" })).toHaveCount(0);
  } finally {
    await cancel();
  }
}

/** A bare look for the folder tests, seeded over the five looks of the imported show. */
function folderLook(id: string, name: string, tags: string[], canvas: string) {
  return { id, name, canvas, technique: { kind: "plat", color: "#ff0000" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 }, tags };
}

/** The `dossier:` tags of a look; every other tag is left alone by the folder commands. */
const folderTags = (tags: string[]) => tags.filter((t) => t.startsWith("dossier:"));

test("signs in with the token by default, and the menu bar's token link signs in at once", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto("/");
  await page.getByPlaceholder(/Jeton/).fill("ui-test-token");
  await page.locator("form.token-login button").click();
  await expect(page.locator(".role")).toHaveText("Administrateur du lieu");
  await page.screenshot({ path: "test-results/login-token.png" });
  await page.getByRole("button", { name: "Quitter" }).click();
  await expect(page.locator("form.token-login")).toBeVisible();
  await page.screenshot({ path: "test-results/login.png" });
  await page.goto("about:blank");
  await page.goto("/#token=ui-test-token");
  await expect(page.locator(".role")).toHaveText("Administrateur du lieu");
  expect(page.url()).not.toContain("ui-test-token");
  expect(errors.filter((e) => !e.includes("status of 401"))).toEqual([]);
});

test("share link: Settings builds it from a user and a PIN, and it signs in as that user", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "9999");
  await openPage(page, "Réglages");
  const share = page.locator(".share-link");
  await share.locator("select").selectOption("benevole");
  await share.getByPlaceholder("PIN").fill("5678");
  const link = (await share.locator("code.link").textContent())!;
  expect(link).toMatch(/\/#user=benevole&pin=5678$/);
  // a QR code of it, on request, for a tablet's camera
  await share.getByRole("button", { name: "QR code" }).click();
  const qr = share.getByRole("img", { name: "QR code du lien de partage" });
  await expect(qr).toBeVisible();
  // read back with a QR decoder (jsQR) from its pixels: what a camera would get
  await page.addScriptTag({ path: fileURLToPath(new URL("../../node_modules/jsqr/dist/jsQR.js", import.meta.url)) });
  const read = (await page.evaluate(`(async () => {
    const svg = document.querySelector(".share-link svg.qr-code");
    const img = new Image();
    img.src = "data:image/svg+xml;utf8," + encodeURIComponent(new XMLSerializer().serializeToString(svg));
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 440;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, 440, 440);
    const found = jsQR(ctx.getImageData(0, 0, 440, 440).data, 440, 440);
    return found ? found.data : "";
  })()`)) as string;
  expect(read).toBe(link);
  await page.screenshot({ path: "test-results/share-link.png", fullPage: true });
  await page.getByRole("button", { name: "Quitter" }).click();
  await expect(page.locator("form.token-login")).toBeVisible();
  await page.goto("about:blank");
  await page.goto(link);
  await expect(page.locator(".role")).toHaveText("Bénévole");
  expect(page.url()).not.toContain("pin=");
  await page.getByRole("button", { name: "Quitter" }).click();
  await expect(page.locator("form.token-login")).toBeVisible();
  await page.goto("about:blank");
  await page.goto(link.replace("5678", "0001"));
  await expect(page.getByText(/PIN incorrect/)).toBeVisible();
  expect(errors.filter((e) => !e.includes("status of 401"))).toEqual([]);
});

test("AI connection page: the token holder gets ready-to-paste snippets, a volunteer has no such page", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto("/#token=ui-test-token");
  await openPage(page, "Connexion IA");
  await expect(page.locator(".connect-fields")).toContainText("/mcp");
  await expect(page.locator(".code-block").first()).toContainText("claude mcp add --transport http light");
  await expect(page.locator(".code-block").first()).not.toContainText("ui-test-token");
  await page.getByRole("button", { name: "Afficher" }).click();
  await expect(page.locator(".connect-fields")).toContainText("ui-test-token");
  // the nginx example is the README's (one source): its download location keeps the links' tokens out of the logs
  const nginx = page.locator(".code-block", { hasText: "server_name lumiere.example.com;" });
  await expect(nginx).toContainText("location /api/plugins/light/public/download/ {");
  await expect(nginx).toContainText("access_log off;");
  await page.screenshot({ path: "test-results/connect.png", fullPage: true });
  await page.getByRole("button", { name: "Quitter" }).click();
  await expect(page.locator("form.token-login")).toBeVisible();
  await login(page, "5678");
  await expect(page.locator("nav.pages button", { hasText: "Connexion IA" })).toHaveCount(0);
  expect(errors.filter((e) => !e.includes("status of 401"))).toEqual([]);
});

test("files: a new show opens on every screen, keeps backups, resets, and the first show comes back", async ({ page }) => {
  const errors = watchErrors(page);
  onDialog(page, (d) => void d.accept());
  await login(page, "9999");
  await openPage(page, "Fichiers");
  const files = page.locator(".files");
  await files.getByPlaceholder("Nom du show", { exact: true }).fill("Essai");
  await files.getByRole("button", { name: "Créer et ouvrir" }).click();
  await expect(page.locator("header .show-name")).toHaveText("Essai"); // the app reloaded on the new show
  expect(((await api(page, "look.list")) as unknown[]).length).toBe(0);
  await files.getByPlaceholder("Libellé (facultatif)").fill("test");
  await files.getByRole("button", { name: "Enregistrer une sauvegarde" }).click();
  await expect(files.locator(".backups")).toContainText(/essai-.*-test\.lightshow/);
  await files.getByRole("button", { name: "Réinitialiser le show" }).click();
  await expect(files.getByText("Show réinitialisé")).toBeVisible();
  await page.screenshot({ path: "test-results/files.png", fullPage: true });
  const reloaded = page.waitForEvent("load"); // the header shows the name a moment before the app reloads onto it
  await files.locator(".shows tr", { hasText: "Show" }).first().getByRole("button", { name: "Ouvrir" }).click();
  await reloaded;
  await expect(page.locator("header .show-name")).toHaveText("Show");
  expect(((await api(page, "look.list")) as unknown[]).length).toBeGreaterThan(0);
  await files.locator(".shows tr", { hasText: "Essai" }).getByRole("button", { name: "Supprimer" }).click();
  await expect(files.locator(".shows")).not.toContainText("Essai");
  expect(errors).toEqual([]);
});

test("snapshots: save the whole state, choose it as Panic's safe state, Panic brings it back", async ({ page }) => {
  const errors = watchErrors(page);
  onDialog(page, (d) => void d.accept());
  await login(page);
  await api(page, "look.stopall");
  await api(page, "look.go", { id: "hole" });
  await api(page, "group.level", { id: "master", level: 0.6 });
  await openPage(page, "Show");
  const box = page.locator(".snapshots");
  await box.getByPlaceholder("Nom de l'instantané").fill("Accueil");
  await box.getByRole("button", { name: "Enregistrer l'état actuel" }).click();
  await expect(box.locator("tr", { hasText: "Accueil" })).toContainText("1 look(s)");
  await page.getByLabel(/Secours \(Panic\)/).selectOption({ label: "Accueil" });
  await expect(box.locator("tr", { hasText: "Accueil" })).toContainText("secours");
  await page.screenshot({ path: "test-results/snapshots.png", fullPage: true });
  await api(page, "look.stopall");
  await api(page, "look.go", { id: "masks" });
  await api(page, "group.level", { id: "master", level: 1 });
  await api(page, "panic");
  const state = (await api(page, "look.list")) as { id: string; active?: boolean }[];
  expect(state.filter((l) => l.active).map((l) => l.id)).toEqual(["hole"]);
  expect(((await api(page, "group.list")) as { id: string; master?: { level: number } }[]).find((g) => g.id === "master")?.master?.level).toBe(0.6);
  await api(page, "show.settings.set", { safeSnapshot: undefined });
  await api(page, "snapshot.delete", { id: "accueil" });
  await api(page, "look.stopall");
  await api(page, "group.level", { id: "master", level: 1 });
  expect(errors).toEqual([]);
});

test("users: the administrator adds a user with a PIN and a security key, who then signs in with the key", async ({ page }) => {
  const errors = watchErrors(page);
  onDialog(page, (d) => void d.accept());
  // a virtual FIDO2 key (Chromium's WebAuthn emulation), on localhost: keys need a hostname, not an IP
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "usb", hasResidentKey: true, hasUserVerification: true, isUserVerified: true } });
  const origin = `http://localhost:${PORT}`;
  await page.goto(`${origin}/#token=ui-test-token`);
  await openPage(page, "Réglages");
  const users = page.locator(".users");
  await users.getByLabel("Nom de l'utilisateur").fill("Régie test");
  await users.getByLabel("Rôle", { exact: true }).selectOption("regisseur");
  await users.getByLabel("PIN (facultatif)").fill("2468");
  await users.getByRole("button", { name: "Ajouter l'utilisateur" }).click();
  const row = users.locator(".users-table tr", { hasText: "Régie test" });
  await expect(row).toContainText("PIN ✔");
  await row.getByRole("button", { name: "Ajouter une clé" }).click();
  await expect(users.getByText("Clé enregistrée")).toBeVisible();
  await expect(users.locator(".keys-table")).toContainText("Clé de Régie test");
  await page.screenshot({ path: "test-results/users.png", fullPage: true });
  await page.getByRole("button", { name: "Quitter" }).click();
  await page.getByRole("button", { name: "Entrer avec une clé de sécurité" }).click();
  await expect(page.locator(".role")).toHaveText("Régie test");
  expect(((await api(page, "show.settings")) as { grandMaster: number }).grandMaster).toBeGreaterThanOrEqual(0); // a régisseur session works
  // the PIN works too, for that user only
  await page.getByRole("button", { name: "Quitter" }).click();
  await page.locator("form.pin-login select").selectOption({ label: "Régie test" });
  await page.getByPlaceholder(/PIN/).fill("2468");
  await page.locator("form.pin-login button").click();
  await expect(page.locator(".role")).toHaveText("Régie test");
  // a password in the PIN's place leaves the key as it is: both ways in work
  await page.getByRole("button", { name: "Quitter" }).click();
  await page.goto("about:blank");
  await page.goto(`${origin}/#token=ui-test-token`);
  await openPage(page, "Réglages");
  await row.getByLabel("Type Régie test").selectOption("password");
  await row.getByLabel("Mot de passe Régie test", { exact: true }).fill("mot-de-passe-de-test");
  await row.getByRole("button", { name: "Enregistrer le mot de passe Régie test" }).click();
  await expect(row).toContainText("Mot de passe ✔");
  await expect(row).toContainText("1 clé");
  await page.getByRole("button", { name: "Quitter" }).click();
  await page.getByRole("button", { name: "Entrer avec une clé de sécurité" }).click();
  await expect(page.locator(".role")).toHaveText("Régie test");
  await page.getByRole("button", { name: "Quitter" }).click();
  await page.locator("form.pin-login select").selectOption({ label: "Régie test" });
  await page.getByPlaceholder("Mot de passe").fill("mot-de-passe-de-test");
  await page.locator("form.pin-login button").click();
  await expect(page.locator(".role")).toHaveText("Régie test");
  // clean up as the administrator
  await page.getByRole("button", { name: "Quitter" }).click();
  await page.goto("about:blank");
  await page.goto(`${origin}/#token=ui-test-token`);
  await openPage(page, "Réglages");
  await page.locator(".users-table tr", { hasText: "Régie test" }).getByRole("button", { name: "Supprimer" }).click();
  await expect(page.locator(".users-table")).not.toContainText("Régie test");
  expect(errors.filter((e) => !e.includes("status of 401"))).toEqual([]);
});

test("guided import: a .qxf added from the browser, then a QLC+ workspace into a new show of its own", async ({ page, desk, restore }) => {
  const errors = watchErrors(page);
  await login(page, "9999");
  type ShowRow = { id: string; name: string; active: boolean };
  type AddedDefinition = { folder: "shared" | "venue"; file: string; unchanged?: true; previous?: string };
  const shows = async (d: Desk) => (await d.call("show.list")) as ShowRow[];
  const definitionIds = async (d: Desk) => ((await d.call("library.list")) as { definitions: { id: string }[] }).definitions.map((x) => x.id).sort();
  const trashIds = async (d: Desk) => ((await d.call("library.trash")) as { id: string }[]).map((x) => x.id).sort();
  const showsBefore = await shows(desk);
  const venuesBefore = await venueIds(desk);
  const active = showsBefore.find((x) => x.active)!;
  const definitionsBefore = await definitionIds(desk);
  const trashBefore = await trashIds(desk);
  expect(showsBefore.map((x) => x.id), "a show «autre-salle» exists already: not ours to remove").not.toContain("autre-salle");
  expect(definitionsBefore.filter((id) => id.endsWith("/test-spot.qxf")), "test-spot.qxf is in the library already: not ours to remove").toEqual([]);

  const capture = <T>(name: string) => page.waitForResponse((response) =>
    response.ok() && response.url().endsWith(`/commands/${name}`) &&
    response.request().method() === "POST" && !(response.request().postDataJSON() as { dryRun?: boolean }).dryRun,
  ).then(async (response) => ((await response.json()) as { result: T }).result, () => undefined);
  const responses: {
    added?: Promise<AddedDefinition | undefined>;
    replaced?: Promise<AddedDefinition | undefined>;
    created?: Promise<{ id: string } | undefined>;
  } = {};
  let deletedTrashId: string | undefined;
  restore("library back", async (d) => {
    expect(await definitionIds(d)).toEqual(definitionsBefore);
    expect(await trashIds(d)).toEqual(trashBefore);
  });
  restore("import trash purged", async (d) => {
    const ids = [deletedTrashId].filter((id) => id !== undefined); // « Remplacer » keeps its old version in the definition's history, not the trash
    if (ids.length) await d.call("library.trash.empty", { ids });
  });
  restore("added definition removed", async (d) => {
    const definition = await responses.added;
    if (definition && !definition.unchanged) {
      const id = `${definition.folder}/${definition.file}`;
      const { trash } = (await d.call("library.delete", { id, force: true })) as { trash: string };
      deletedTrashId = trash;
    }
  });
  restore("import venue removed", (d) => deleteNewVenues(d, venuesBefore)); // after the show that played on it is gone
  restore("shows back", async (d) => expect((await shows(d)).map((x) => x.id).sort()).toEqual(showsBefore.map((x) => x.id).sort()));
  const createdShow = async () => Promise.race([responses.created ?? Promise.resolve(undefined), new Promise<undefined>((r) => setTimeout(() => r(undefined), 3000))]); // never waits long for a show.create that did not happen
  restore("import show removed", async (d) => {
    const show = await createdShow();
    if (show && (await shows(d)).some((row) => row.id === show.id)) await d.call("show.delete", { id: show.id });
  });
  restore("first show reopened", async (d) => {
    const show = await createdShow();
    if (show && (await shows(d)).some((row) => row.active && row.id === show.id)) await d.call("show.open", { id: active.id });
  });
  await openPage(page, "Import");
  const fixture = (name: string) => readFileSync(new URL(`../fixtures/${name}`, import.meta.url));
  // a model the library does not have yet (the server's spot.qxf is « Spot 7 »: the same model would be said already there, T40)
  const spot = fixture("spot.qxf").toString().replace("<Model>Spot 7</Model>", "<Model>Spot T34</Model>");
  responses.added = capture<AddedDefinition>("fixture.definition.add");
  await page.locator('input[type=file][accept=".qxf"]').setInputFiles({ name: "test-spot.qxf", mimeType: "text/xml", buffer: Buffer.from(spot) });
  await expect(page.locator(".added-definitions")).toContainText("✔ test-spot.qxf");
  const importedDefinition = await responses.added;
  expect(importedDefinition).toMatchObject({ folder: "shared", file: "test-spot.qxf" });
  expect(importedDefinition?.unchanged).toBeUndefined();
  // the same file name with another content is refused, and « Remplacer » overwrites it after a confirmation
  const changed = Buffer.from(spot.replace("</FixtureDefinition>", "<!-- v2 --></FixtureDefinition>"));
  await page.locator('input[type=file][accept=".qxf"]').setInputFiles({ name: "test-spot.qxf", mimeType: "text/xml", buffer: changed });
  await expect(page.locator(".added-definitions")).toContainText("✖ test-spot.qxf");
  await page.locator(".added-definitions").getByRole("button", { name: "Remplacer" }).click();
  // « Remplacer » shows the editor's plan first (nothing uses it: replaced directly, the old version kept in its history), then replaces on a yes
  const replace = page.getByRole("dialog", { name: "Remplacer par test-spot.qxf" });
  await expect(replace).toContainText("historique");
  responses.replaced = capture<AddedDefinition>("fixture.definition.add");
  await replace.getByRole("button", { name: "Remplacer", exact: true }).click();
  await expect(page.locator(".added-definitions")).toContainText("✔ test-spot.qxf");
  await expect(page.locator('.added-definitions li[data-file="test-spot.qxf"]')).toBeFocused(); // never left on the body
  await page.locator('input[type=file][accept=".qxw"]').setInputFiles({ name: "Autre salle.qxw", mimeType: "text/xml", buffer: fixture("efx.qxw") });
  await expect(page.locator(".report")).toBeVisible();
  await page.getByLabel("un nouveau show").check();
  await expect(page.getByLabel("Nom du show", { exact: true })).toHaveValue("Autre salle");
  await page.screenshot({ path: "test-results/import-guided.png", fullPage: true });
  expect((await responses.replaced)?.previous).toEqual(expect.any(String));
  // show.create is answered just before the page reloads onto the new show: the body is read here, in the route, before the page can navigate (a response read afterwards is gone)
  let createdKnown!: (show: { id: string } | undefined) => void;
  responses.created = new Promise((resolve) => { createdKnown = resolve; });
  await page.route("**/commands/show.create", async (route) => {
    const reply = await route.fetch();
    createdKnown(reply.ok() ? ((await reply.json().catch(() => undefined)) as { result?: { id: string } } | undefined)?.result : undefined);
    await route.fulfill({ response: reply });
  });
  await page.getByRole("button", { name: "Créer le show et importer" }).click();
  const importedShow = await responses.created;
  if (!importedShow) throw new Error("Missing show.create response for the guided import");
  await expect(page.locator("header .show-name")).toHaveText("Autre salle"); // opened on every screen
  await expect(page.locator(".import .report")).toContainText("✔"); // the report survived the reload
  // back to the first show, the new one removed
  const reloaded = page.waitForEvent("load");
  await api(page, "show.open", { id: active.id });
  await reloaded;
  await expect(page.locator("header .show-name")).toHaveText(active.name);
  await desk.call("show.delete", { id: importedShow.id });
  const refused = errors.findIndex((e) => e.includes("status of 422")); // the refused duplicate is one 422 on purpose
  expect(errors.filter((_, i) => i !== refused)).toEqual([]);
});

test("grand master widget: dragged on the live, kept in the show, also playable from MIDI", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  type Dash = { id: string; widgets: { id: string; kind: string; x: number; y: number; w: number; h: number }[] };
  const [dash] = (await api(page, "dashboard.list")) as Dash[];
  const bottom = Math.max(...dash!.widgets.map((w) => w.y + w.h));
  await api(page, "dashboard.put", { dashboard: { ...dash, widgets: [...dash!.widgets, { id: "gm", kind: "grand-master", x: 0, y: bottom, w: 1, h: 4 }] } });
  await page.reload();
  const fader = page.getByRole("slider", { name: "Grand master" });
  await fader.scrollIntoViewIfNeeded();
  await fader.fill("600");
  await expect.poll(async () => ((await api(page, "show.settings")) as { grandMaster: number }).grandMaster).toBeCloseTo(0.6, 2);
  await expect(page.locator(".grand-master .value")).toHaveText("60%");
  // another screen moves it: this one follows
  await api(page, "grandmaster.set", { level: 0.25 });
  await expect(page.locator(".grand-master .value")).toHaveText("25%");
  // the MIDI action is offered on the right-click menu
  await page.locator('[data-widget="gm"]').click({ button: "right" });
  await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toContainText("Apprendre une note ou un CC");
  await page.keyboard.press("Escape");
  await api(page, "grandmaster.set", { level: 1 });
  await api(page, "dashboard.put", { dashboard: dash });
  expect(errors).toEqual([]);
});

test("Tap widget: a tempo typed by hand, Escape cancels", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const tempo = async () => (await api(page, "tempo.get")) as { bpm: number; source: string };
  const before = await tempo(); // given back at the end: the server starts on the MIDI clock
  const field = page.getByLabel("Tempo (BPM)");
  await field.click();
  await field.fill("97,5"); // a comma, as typed in French
  await field.press("Enter");
  await expect.poll(tempo).toMatchObject({ bpm: 97.5, source: "manual" });
  await expect(field).toHaveValue("97.5");
  await field.click();
  await field.fill("150");
  await field.press("Escape");
  await expect(field).toHaveValue("97.5");
  await field.click();
  await page.locator("header.top").click(); // left untouched: nothing sent
  expect((await tempo()).bpm).toBe(97.5);
  await api(page, "tempo.set", { bpm: before.bpm, source: before.source });
  await expect(field).toHaveValue(before.bpm.toFixed(1));
  expect(errors).toEqual([]);
});

test("tempo source: chosen in the MIDI page, and « ↺ MIDI » gives Ableton the lead back when it plays", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const tempo = async () => (await api(page, "tempo.get")) as { bpm: number; source: string };
  const before = await tempo();
  await openPage(page, "MIDI");
  await page.getByLabel("Le tempo suit").selectOption("manual");
  await expect.poll(async () => (await tempo()).source).toBe("manual");
  // Ableton plays: its clock arrives, not followed
  await page.evaluate(`window.__clock = setInterval(() => fetch("/api/plugins/light/commands/midi.in", { method: "POST", headers: { authorization: "Bearer " + sessionStorage.getItem("token"), "content-type": "application/json" }, body: JSON.stringify({ port: "Web MIDI · test", bytes: [248] }) }), 20)`);
  try {
    await expect(page.locator("small.hint", { hasText: "horloge reçue" })).toBeVisible();
    await openPage(page, "Live");
    const back = page.getByRole("button", { name: "Ableton joue : suivre à nouveau son horloge MIDI" }); // « ↺ MIDI », or « ↺ » in a narrow Tap
    await expect(back).toBeVisible();
    await back.click();
    await expect.poll(async () => (await tempo()).source).toBe("midi");
    await expect(back).toHaveCount(0);
  } finally {
    await page.evaluate("clearInterval(window.__clock)");
    await api(page, "tempo.set", { bpm: before.bpm, source: before.source });
  }
  expect(errors).toEqual([]);
});

test("an update on the server is offered to a tab left open, which reloads on the new one", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await expect(page.locator(".new-version")).toHaveCount(0); // the same build: nothing to say
  // the server now serves another build of the page
  const isPage = (url: URL) => url.pathname === "/";
  await page.route(isPage, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: (await res.text()).replace(/src="\/assets\/[^"]+\.js"/, 'src="/assets/index-newer.js"') });
  });
  await page.evaluate("document.dispatchEvent(new Event('visibilitychange'))"); // the tab shown again
  const banner = page.locator(".new-version");
  await expect(banner).toContainText("nouvelle version");
  await page.unroute(isPage);
  await banner.getByRole("button", { name: "Recharger" }).click();
  await expect(page.locator("header.top")).toBeVisible();
  await page.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
  await page.waitForTimeout(300);
  await expect(page.locator(".new-version")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("right-click menu: long names never widen it past the screen, on a computer or a phone", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  const long = "Couplet final très lumineux avec les barres en dégradé ambre et les lyres au public";
  await api(page, "look.put", { look: { id: "long-name", name: long, canvas, technique: { kind: "plat", color: "#ffffff" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 } } });
  for (const viewport of [{ width: 1280, height: 800 }, { width: 375, height: 740 }]) {
    await page.setViewportSize(viewport);
    await page.reload();
    const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
    await button.scrollIntoViewIfNeeded();
    await button.click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    await expect(menu).toBeVisible();
    const fit = {
      ...(await menu.evaluate((m) => ({ right: m.getBoundingClientRect().right, left: m.getBoundingClientRect().left, sideways: m.scrollWidth - m.clientWidth }))),
      ...(await page.evaluate<{ page: number; screen: number }>("({ page: document.documentElement.scrollWidth, screen: window.innerWidth })")),
    };
    expect(fit.sideways).toBe(0); // nothing to scroll sideways inside the menu
    expect(fit.left).toBeGreaterThanOrEqual(0);
    expect(fit.right).toBeLessThanOrEqual(fit.screen);
    expect(fit.page).toBeLessThanOrEqual(fit.screen);
    await page.screenshot({ path: `test-results/widget-menu-${viewport.width}.png` });
    await page.keyboard.press("Escape");
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await api(page, "look.delete", { id: "long-name", force: true });
  expect(errors).toEqual([]);
});

test("Live: the show on the stage plan, top, face or 3D, to rehearse without the kit", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const toggle = page.getByRole("button", { name: "Plan de scène", exact: true });
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();
  const panel = page.locator(".live-stage-panel");
  await expect(panel.locator(".stage-plan svg")).toBeVisible();
  await api(page, "look.go", { id: "masks" }); // as it goes out: the plan lights up with it
  await expect.poll(() => panel.locator(".stage-plan g.fixture rect").evaluateAll((rs) => rs.some((r) => !["#000000", "rgb(0, 0, 0)"].includes(r.getAttribute("fill") ?? "")))).toBe(true);
  await panel.getByRole("button", { name: "Face" }).click();
  await expect(panel.getByRole("button", { name: "Face" })).toHaveAttribute("aria-pressed", "true");
  await panel.getByRole("button", { name: "3D" }).click();
  await expect(panel.locator(".plan-scroll")).toBeHidden(); // the 3D view in its place
  await page.reload(); // remembered by this browser
  await expect(page.locator(".live-stage-panel")).toBeVisible();
  await page.getByRole("button", { name: "Plan de scène", exact: true }).click();
  await expect(page.locator(".live-stage-panel")).toHaveCount(0);
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("Live: the bar stays in view while the buttons scroll; pinned, the stage or the edit tools with it", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1280, height: 600 });
  await login(page);
  // a dashboard taller than the window: a label far down
  await api(page, "dashboard.put", { dashboard: { id: "tall", name: "Défilement", columns: 12, widgets: [{ id: "far", kind: "label", label: "Tout en bas", x: 0, y: 40, w: 3, h: 1 }] } });
  await page.reload();
  await page.locator(".dash-top .bar .tab", { hasText: "Défilement" }).click();
  const far = page.locator(".dgrid .cell", { hasText: "Tout en bas" });
  /** Where a part of the Live's top sits, from the header's bottom edge (0: just under it). */
  const below = (selector: string) =>
    page.evaluate<{ top: number; bottom: number; height: number }>(
      `(() => {
        const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
        return { top: Math.round(r.top - document.querySelector("header.top").getBoundingClientRect().bottom), bottom: r.bottom, height: r.height };
      })()`,
    );
  await far.scrollIntoViewIfNeeded();
  expect(await page.evaluate<number>("window.scrollY")).toBeGreaterThan(0);
  expect((await below(".dash-top .bar")).top).toBe(0); // the bar, with the dashboard's name, stays under the header

  // the stage, pinned under the bar: kept by this browser, and never the whole window
  await page.getByRole("button", { name: "Plan de scène", exact: true }).click();
  const pinStage = page.getByRole("button", { name: "Épingler la scène" });
  await expect(pinStage).toHaveAttribute("aria-pressed", "false");
  await far.scrollIntoViewIfNeeded();
  await expect(page.locator(".live-stage-panel")).not.toBeInViewport(); // not pinned: scrolled away with the page
  await pinStage.click();
  await expect(pinStage).toHaveAttribute("aria-pressed", "true");
  await expect(pinStage).toHaveText(/Épinglée/); // said in words, not only by a colour
  await far.scrollIntoViewIfNeeded();
  const stage = await below(".live-stage-panel");
  expect(stage.top).toBeGreaterThan(0); // under the bar, in view
  expect((await below(".live-stage-panel .stage-plan svg")).height).toBeLessThanOrEqual(600 * 0.42 + 1);
  // its bottom edge sets its height (dragged, or the arrows), kept by this browser; a double click gives it back its own
  const drawing = page.locator(".live-stage-panel .stage-plan svg");
  const tall = async () => Math.round((await drawing.boundingBox())!.height);
  const h0 = await tall();
  const grip = page.getByRole("separator", { name: "Hauteur de la scène" });
  const g = (await grip.boundingBox())!;
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2);
  await page.mouse.down();
  await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2 - 100, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => Math.abs((await tall()) - (h0 - 100))).toBeLessThanOrEqual(2);
  await grip.focus();
  await page.keyboard.press("ArrowDown");
  await expect.poll(async () => Math.abs((await tall()) - (h0 - 80))).toBeLessThanOrEqual(2);
  await page.reload();
  await expect(page.getByRole("button", { name: "Épingler la scène" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => Math.abs((await tall()) - (h0 - 80))).toBeLessThanOrEqual(2);
  await grip.dblclick();
  await expect.poll(tall).toBe(h0);
  // folded in place: its row stays, to open it again where it was
  await page.locator(".live-stage-panel").getByRole("button", { name: /Masquer/ }).click();
  await expect(page.locator(".live-stage-panel .plan-scroll")).toBeHidden();
  await expect(grip).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Faisceaux" })).toBeVisible();
  await page.reload();
  await page.locator(".live-stage-panel").getByRole("button", { name: /Afficher/ }).click();
  await expect(drawing).toBeVisible();
  await page.getByRole("button", { name: "Plan de scène", exact: true }).click(); // the stage hidden: nothing pinned
  await expect(page.getByRole("button", { name: "Épingler la scène" })).toHaveCount(0);
  await expect(page.locator(".dash-top")).not.toHaveClass(/pinned/);

  // editing: the tools stay in view (by default), or only the bar once unpinned
  await page.locator(".dash-top .bar .tab", { hasText: "Défilement" }).click();
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  const pinTools = page.getByRole("button", { name: "Épingler les outils" });
  await expect(pinTools).toHaveAttribute("aria-pressed", "true");
  await far.scrollIntoViewIfNeeded();
  expect((await below(".palette")).top).toBeGreaterThan(0);
  await expect(page.locator(".palette")).toBeInViewport();
  await pinTools.click();
  await expect(pinTools).toHaveAttribute("aria-pressed", "false");
  await far.scrollIntoViewIfNeeded();
  await expect(page.locator(".palette")).not.toBeInViewport();
  expect((await below(".dash-top .bar")).top).toBe(0);
  await leaveEdit(page);
  await api(page, "dashboard.delete", { id: "tall" });
  expect(errors).toEqual([]);
});

for (const viewport of [{ width: 1280, height: 720 }, { width: 375, height: 812 }]) {
  test(`Live: the pinned palette covers a scrolling fader at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await login(page);
    const id = "stacking";
    await api(page, "dashboard.put", { dashboard: {
      id, name: "Superposition", columns: 12, widgets: [
        { id: "master", kind: "grand-master", x: 0, y: 6, w: 1, h: 4 },
        { id: "end", kind: "label", label: "Bas de grille", x: 0, y: 30, w: 1, h: 1 },
      ],
    } });
    try {
      await page.reload();
      await page.locator(".dash-top .bar .tab", { hasText: "Superposition" }).click();
      await page.getByRole("button", { name: "Modifier la disposition" }).click();
      // pinned by default except on a phone, where the tools would take most of the screen: pinned here on purpose
      const pin = page.getByRole("button", { name: "Épingler les outils" });
      if ((await pin.getAttribute("aria-pressed")) !== "true") await pin.click();
      await page.evaluate(() => window.scrollTo(0, 250));
      const search = page.getByRole("textbox", { name: "Chercher un look ou un instantané" });
      await search.evaluate((element) => {
        const panel = element.closest(".dash-top");
        if (!panel) throw new Error("Pinned edit tools are missing");
        const clipped = element.getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom;
        if (clipped > 0) panel.scrollTop += clipped + 16;
      });
      await expect(search).toBeInViewport();
      const thumb = page.locator('[data-widget="master"] .fader-thumb');
      const bounds = await search.boundingBox();
      if (!bounds) throw new Error("Palette search is missing");
      const searchY = bounds.y + bounds.height / 2;
      await thumb.evaluate((element, y) => {
        const rect = element.getBoundingClientRect();
        window.scrollBy(0, rect.top + rect.height / 2 - y);
      }, searchY);
      await page.screenshot({ path: `test-results/palette-stacking-${viewport.width}.png` });
      const front = await thumb.evaluate((element) => {
        if (!(element instanceof HTMLElement)) throw new Error("Fader thumb is missing");
        // Expose the edit-mode thumb to hit testing so this checks its paint order.
        element.style.pointerEvents = "auto";
        const rect = element.getBoundingClientRect();
        const elements = document.elementsFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        element.style.removeProperty("pointer-events");
        return { thumbUnderPoint: elements.includes(element), searchOnTop: elements[0]?.matches(".palette input.search") };
      });
      expect(front).toEqual({ thumbUnderPoint: true, searchOnTop: true });
      await search.fill("test");
    } finally {
      await api(page, "dashboard.delete", { id });
    }
  });
}

test("Live: the beams on the stage and a look's preview on hover can both be left out", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  // a bar placed and turned towards jardin, lit: its cone and its arrow on the plan
  const before = ((await api(page, "venue.fixture.list")) as { id: string }[]).find((f) => f.id === "bar-0")!;
  await api(page, "venue.fixture.put", { fixture: { ...before, position: { x: -2, y: 4.5, z: 0.2 } } });
  await api(page, "venue.fixture.orient", { id: "bar-0", facing: "houseLeft" });
  await page.reload();
  await api(page, "look.go", { id: "masks" });
  await page.getByRole("button", { name: "Plan de scène", exact: true }).click();
  const panel = page.locator(".live-stage-panel");
  const beams = page.getByRole("button", { name: "Faisceaux" });
  await expect(beams).toHaveAttribute("aria-pressed", "true");
  await expect(panel.locator('.light-cone[data-beam="bar-0"]')).toHaveCount(1);
  await expect(panel.locator('g.fixture[data-fixture="bar-0"] .beam')).toHaveCount(1);
  await beams.click();
  await expect(beams).toHaveAttribute("aria-pressed", "false");
  await expect(panel.locator(".light-cone")).toHaveCount(0);
  await expect(panel.locator("g.beam")).toHaveCount(0);
  await expect(panel.locator("ellipse").first()).toBeVisible(); // lit, it still glows
  await page.reload(); // remembered by this browser
  await expect(page.getByRole("button", { name: "Faisceaux" })).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator(".live-stage-panel .light-cone")).toHaveCount(0);
  await page.screenshot({ path: "test-results/live-stage-no-beams.png" });

  // the hover preview, switched off: a look button keeps its plain title
  const peek = page.locator(".dash-top .bar").getByRole("button", { name: "Aperçu au survol", exact: true });
  await expect(peek).toHaveAttribute("aria-pressed", "true");
  await peek.click();
  await expect(peek).toHaveAttribute("aria-pressed", "false");
  const button = page.locator(".dgrid .cell button", { hasText: "checker" }).first();
  await button.hover();
  await page.waitForTimeout(700); // longer than the hover delay
  await expect(page.locator(".hover-peek")).toHaveCount(0);
  await expect(button).toHaveAttribute("title", /checker/);
  await page.mouse.move(0, 0);
  await api(page, "look.stopall");
  await api(page, "venue.fixture.put", { fixture: before });
  expect(errors).toEqual([]);
});

test("an LED bar is one rectangle: glued heads on the plan and in a look's strip, a gap only between two bars", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.getByRole("button", { name: "Plan de scène", exact: true }).click();
  const panel = page.locator(".live-stage-panel");
  await api(page, "look.go", { id: "masks" });
  // the plan: heads side by side without a border of their own, and one outline around the bar
  const body = panel.locator('g.fixture[data-fixture="bar-0"] > g > rect:not(.selection):not(.strobe-outline):not(.bar-outline)');
  await expect.poll(() => body.count()).toBeGreaterThan(2);
  const heads = await body.evaluateAll((rs) => rs.map((r) => ({ x: Number(r.getAttribute("x")), w: Number(r.getAttribute("width")), stroke: r.getAttribute("stroke") })));
  await expect(panel.locator('g.fixture[data-fixture="bar-0"] .bar-outline')).toHaveCount(1); // one outline around the whole bar
  expect(heads.every((r) => r.stroke === null)).toBe(true);
  for (let i = 0; i + 1 < heads.length; i++) expect(heads[i]!.x + heads[i]!.w).toBeGreaterThanOrEqual(heads[i + 1]!.x - 0.001);
  await api(page, "look.stopall");
  // a look's strip: cells of one bar touch, two bars stay apart
  await page.locator(".dgrid .cell button", { hasText: "checker" }).first().click({ button: "right" });
  const menu = page.getByRole("dialog", { name: "Réglages du widget" });
  const cells = menu.locator(".preview.plain .cell");
  await expect(cells).toHaveCount(8);
  const boxes = await cells.evaluateAll((cs) => cs.map((c) => ({ x: c.getBoundingClientRect().x, right: c.getBoundingClientRect().right, start: c.classList.contains("block-start") })));
  for (let i = 1; i < boxes.length; i++) {
    const gap = boxes[i]!.x - boxes[i - 1]!.right;
    if (boxes[i]!.start) expect(gap).toBeGreaterThan(1);
    else expect(gap).toBeLessThan(0.6);
  }
  expect(errors).toEqual([]);
});

test("preview before launch: a tap on the backdrop closes the sheet and does not press what is under it", async ({ browser }) => {
  // a finger: the click that follows a tap goes to what is under the finger once the backdrop is gone
  const ctx = await browser.newContext({ hasTouch: true, viewport: { width: 820, height: 1180 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  await api(page, "look.go", { id: "hole" });
  const playing = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
  await expect(playing).toHaveClass(/on/);
  await page.locator(".dgrid .cell button", { hasText: "masks" }).first().tap();
  const sheet = page.getByRole("dialog", { name: "Aperçu avant lancement : masks" });
  await expect(sheet).toBeVisible();
  await page.waitForTimeout(450); // past the guard of the backdrop
  const at = (await playing.boundingBox())!;
  const sheetBox = (await sheet.boundingBox())!;
  // a point of the button the sheet does not cover: what the finger leaves the sheet by, however the bar above is laid out
  const spot = [at.x + 4, at.x + at.width - 4].map((x) => ({ x, y: at.y + at.height / 2 })).find((p) => p.x < sheetBox.x || p.x > sheetBox.x + sheetBox.width || p.y < sheetBox.y || p.y > sheetBox.y + sheetBox.height) ?? { x: 4, y: sheetBox.y + sheetBox.height + 8 };
  await page.touchscreen.tap(spot.x, spot.y);
  await expect(sheet).toHaveCount(0); // the tap was a way out
  await page.waitForTimeout(300);
  // and it did not stop the look that was under the finger, nor start the one of the sheet
  const state = (await api(page, "look.list", { brief: true })) as { id: string; active: boolean }[];
  expect(state.find((l) => l.id === "hole")?.active).toBe(true);
  expect(state.find((l) => l.id === "masks")?.active).toBe(false);
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
  await ctx.close();
});

/** What the preview strip of a sheet draws now: the colour of each cell. */
const strip = (sheet: Locator) => sheet.locator(".preview.plain .cell").evaluateAll((cs) => cs.map((c) => (c as unknown as { style: { background: string } }).style.background).join("|"));

/** A probe under the Launch button of the open sheet, counting the presses that reach it (the sheet is above it, then gone). */
async function probeUnderLaunch(page: Page, panic = false): Promise<{ x: number; y: number }> {
  const sheet = page.getByRole("dialog", { name: /Aperçu avant lancement/ });
  await expect(sheet.locator(".look-peek")).toBeVisible(); // loading the preview moves the launch button
  const box = (await sheet.getByRole("button", { name: "Lancer" }).boundingBox())!;
  // as a string, like the other scripts of this file: the server's typecheck has no DOM types
  await page.evaluate(`(() => {
    const b = ${JSON.stringify(box)};
    const host = document.createElement("div");
    ${panic ? 'host.className = "panic-cell";' : ""}
    Object.assign(host.style, { position: "fixed", left: b.x + "px", top: b.y + "px", width: b.width + "px", height: b.height + "px", zIndex: "10" });
    const probe = document.createElement("button");
    probe.style.cssText = "width:100%;height:100%;opacity:0.01";
    ${panic ? 'probe.classList.add("panic");' : ""}
    window.probed = 0;
    probe.addEventListener("click", () => (window.probed += 1));
    host.appendChild(probe);
    document.body.appendChild(host);
  })()`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** How many presses reached the probe. */
const probed = (page: Page) => page.evaluate<number>("window.probed");

test("preview before launch: the second tap of a double tap on Lancer does not reach what is under it", async ({ browser }) => {
  const ctx = await browser.newContext({ hasTouch: true, viewport: { width: 820, height: 1180 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  await page.clock.install();
  await login(page);
  await api(page, "look.stopall");
  await pauseClock(page);
  await page.locator(".dgrid .cell button", { hasText: "masks" }).first().tap();
  await expect(page.getByRole("dialog", { name: "Aperçu avant lancement : masks" })).toBeVisible();
  await page.clock.runFor(450);
  await expect(page.getByRole("dialog", { name: "Aperçu avant lancement : masks" }).getByRole("button", { name: "Lancer", exact: true })).toBeEnabled();
  const at = await probeUnderLaunch(page);
  await page.touchscreen.tap(at.x, at.y); // Lancer
  await expect(page.getByRole("dialog", { name: /Aperçu avant lancement/ })).toHaveCount(0);
  await page.clock.runFor(80);
  await page.touchscreen.tap(at.x, at.y); // the second tap, on the spot the sheet has just left
  await page.clock.runFor(300);
  expect(await probed(page)).toBe(0); // swallowed
  const state = (await api(page, "look.list", { brief: true })) as { id: string; active: boolean }[];
  expect(state.find((l) => l.id === "masks")?.active).toBe(true); // and the look went on
  await page.clock.runFor(500); // the guard is over: a press at the same spot passes
  await page.touchscreen.tap(at.x, at.y);
  await expect.poll(() => probed(page)).toBe(1);
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
  await ctx.close();
});

test("preview before launch: Panic is never swallowed after the sheet closes", async ({ browser }) => {
  const ctx = await browser.newContext({ hasTouch: true, viewport: { width: 820, height: 1180 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  await page.clock.install();
  await login(page);
  await api(page, "look.stopall");
  await pauseClock(page);
  await page.locator(".dgrid .cell button", { hasText: "masks" }).first().tap();
  await expect(page.getByRole("dialog", { name: "Aperçu avant lancement : masks" })).toBeVisible();
  await page.clock.runFor(450);
  await expect(page.getByRole("dialog", { name: "Aperçu avant lancement : masks" }).getByRole("button", { name: "Lancer", exact: true })).toBeEnabled();
  const at = await probeUnderLaunch(page, true); // the same probe, in a Panic cell
  await page.touchscreen.tap(at.x, at.y); // Lancer
  await expect(page.getByRole("dialog", { name: /Aperçu avant lancement/ })).toHaveCount(0);
  await page.clock.runFor(80);
  await page.touchscreen.tap(at.x, at.y); // at once, on Panic
  await expect.poll(() => probed(page)).toBe(1);
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
  await ctx.close();
});

test("preview before launch: a press that starts in the sheet and ends on the backdrop does not close it", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.getByRole("button", { name: "Voir avant de lancer" }).click();
  await api(page, "look.stopall");
  await page.locator(".dgrid .cell button", { hasText: "hole" }).first().click();
  const sheet = page.getByRole("dialog", { name: "Aperçu avant lancement : hole" });
  await expect(sheet).toBeVisible();
  await page.waitForTimeout(450); // past the guard
  const box = (await sheet.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 20); // on the sheet
  await page.mouse.down();
  await page.mouse.move(box.x - 40, box.y + 20); // out, on the backdrop
  await page.mouse.up(); // the click goes to the common ancestor, the backdrop
  await expect(sheet).toBeVisible(); // not a way out
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("preview before launch: a press on the backdrop during the guard sends the focus to the page, and Tab and Escape still belong to the sheet", async ({ page }) => {
  const errors = watchErrors(page);
  await page.clock.install();
  await login(page);
  await page.getByRole("button", { name: "Voir avant de lancer" }).click();
  await api(page, "look.stopall");
  await pauseClock(page);
  await page.locator(".dgrid .cell button", { hasText: "hole" }).first().click();
  const sheet = page.getByRole("dialog", { name: "Aperçu avant lancement : hole" });
  await expect(sheet).toBeVisible();
  const box = (await sheet.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, Math.max(2, box.y - 30)); // on the backdrop, inside the guard: it closes nothing
  await expect(sheet).toBeVisible();
  expect(await page.evaluate("!document.activeElement || document.activeElement === document.body")).toBe(true); // the focus is on the page
  await page.keyboard.press("Tab");
  await expect(sheet.locator(":focus")).toHaveCount(1); // back into the sheet
  await page.mouse.click(box.x + box.width / 2, Math.max(2, box.y - 30));
  await page.keyboard.press("Escape"); // from the page: still the sheet's
  await expect(sheet).toHaveCount(0);
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("right-click on a look button in the Live: its preview at once, concise, and on the stage on demand", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.locator(".dgrid .cell button", { hasText: "checker" }).first().click({ button: "right" });
  const menu = page.getByRole("dialog", { name: "Réglages du widget" });
  await expect(menu.locator(".preview.plain .cell")).toHaveCount(8); // the look's canvas, played at once
  await expect.poll(() => menu.locator(".preview.plain .cell:not(.free)").count()).toBeGreaterThan(0);
  await expect(menu.locator(".preview-names span")).toHaveText(["Bar 0", "Bar 1"]); // each fixture above its cells
  await expect(menu.locator(".stage-plan")).toHaveCount(0);
  const narrow = (await menu.boundingBox())!.width;
  await menu.getByRole("button", { name: "Sur la scène" }).click();
  await expect(menu.locator(".stage-plan svg")).toBeVisible(); // the fuller preview, on demand
  await expect.poll(async () => (await menu.boundingBox())!.width).toBeGreaterThan(narrow); // the menu makes room
  // from the audience: the whole stage, nothing cut at the bottom under the view switch
  await menu.getByRole("button", { name: "Face", exact: true }).click();
  const drawn = (await menu.locator(".stage-plan svg").boundingBox())!;
  const frame = (await menu.locator(".stage-plan .plan-scroll").boundingBox())!;
  const plan = (await menu.locator(".stage-plan").boundingBox())!;
  expect(drawn.y + drawn.height).toBeLessThanOrEqual(frame.y + frame.height + 1);
  expect(frame.y + frame.height).toBeLessThanOrEqual(plan.y + plan.height + 1);
  await page.screenshot({ path: "test-results/widget-menu-preview.png" });
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("a mouse resting on a look button of the Live shows its colours in a tooltip", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const button = page.locator(".dgrid .cell button", { hasText: "checker" }).first();
  await button.hover();
  const tip = page.locator(".hover-peek");
  await expect(tip.locator(".preview-names span")).toHaveText(["Bar 0", "Bar 1"]); // the fixtures above their cells
  await expect(tip.locator(".preview.plain .cell")).toHaveCount(8);
  await expect(tip.getByRole("button")).toHaveCount(0); // no stage in a tooltip
  await expect(button).not.toHaveAttribute("title"); // one bubble only
  await page.screenshot({ path: "test-results/look-hover-peek.png" });
  await page.mouse.move(0, 0);
  await expect(tip).toHaveCount(0);
  await expect(button).toHaveAttribute("title", /checker/);
  expect(errors).toEqual([]);
});

test("the tooltip of a look button at the bottom of the window opens above it, never over it", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const button = page.locator(".dgrid .cell button", { hasText: "checker" }).first();
  await button.scrollIntoViewIfNeeded();
  // a window that ends just under the button: no room below for the tooltip
  const at = (await button.boundingBox())!;
  await page.setViewportSize({ width: 1280, height: Math.ceil(at.y + at.height + 10) });
  await button.scrollIntoViewIfNeeded();
  await button.hover();
  const tip = page.locator(".hover-peek");
  await expect(tip).toBeVisible();
  const box = (await button.boundingBox())!;
  const peek = (await tip.boundingBox())!;
  expect(peek.y + peek.height).toBeLessThanOrEqual(box.y + 1); // above the button, not over it
  expect(peek.y).toBeGreaterThanOrEqual(0); // and on the screen
  await button.click(); // the button can still be pressed
  await expect(tip).toHaveCount(0);
  await expect.poll(async () => ((await api(page, "look.list")) as { id: string; active?: boolean }[]).some((l) => l.id === "checker" && l.active)).toBe(true);
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("right-click on a look button in the Live: edit its look in a window, over the dashboard", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.locator(".dgrid .cell button", { hasText: "hole" }).first().click({ button: "right" });
  await page.getByRole("dialog", { name: "Réglages du widget" }).getByRole("button", { name: "✎ Avancé" }).click();
  const editor = page.getByRole("dialog", { name: "hole" });
  await expect(editor.locator(".look-editor")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toHaveCount(0); // the menu made way
  await expect(editor.getByLabel("Nom", { exact: true })).toHaveValue("hole");
  await editor.getByRole("button", { name: "Fermer" }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.locator(".dgrid")).toBeVisible(); // back on the Live
  expect(errors).toEqual([]);
});

test("right-click on a dashboard button: assign another look, learn a MIDI note for it, no edit mode", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
  await button.click({ button: "right" });
  const menu = page.getByRole("dialog", { name: "Réglages du widget" });
  await expect(menu).toBeVisible();
  await menu.getByLabel("Look lancé").selectOption("breath");
  await expect(page.locator(".dgrid .cell button", { hasText: "breath" })).toHaveCount(2); // saved: this button now starts « breath »
  await menu.getByRole("button", { name: "Apprendre une note ou un CC" }).click();
  await expect(menu.getByRole("button", { name: /J'écoute/ })).toBeVisible();
  await api(page, "midi.in", { port: "Web MIDI · test", bytes: [0x90, 61, 100] });
  await expect(menu).toContainText("Note 61");
  await page.screenshot({ path: "test-results/widget-menu.png" });
  await api(page, "midi.in", { port: "Web MIDI · test", bytes: [0x90, 61, 100] });
  const breath = async () => ((await api(page, "look.list")) as { id: string; active: boolean }[]).find((l) => l.id === "breath")?.active;
  await expect.poll(breath).toBe(true);
  // played from an Ableton clip: « while held », the light lasts as long as the note
  await menu.getByLabel("Mode · note 61 · 1").selectOption("momentary");
  await expect.poll(async () => ((await api(page, "midi.mapping.list")) as { input: { number: number }; mode: string; off?: { command: string } }[]).find((m) => m.input.number === 61)).toMatchObject({ mode: "momentary", off: { command: "look.stop" } });
  await api(page, "midi.in", { port: "Web MIDI · test", bytes: [0x90, 61, 100] });
  await api(page, "midi.in", { port: "Web MIDI · test", bytes: [0x80, 61, 0] });
  await expect.poll(breath).toBe(false);
  // clean up: the mapping, then the button back to « hole »
  await menu.locator("li", { hasText: "note 61" }).getByRole("button").click();
  await expect(menu).toContainText("aucune note ni CC");
  await menu.getByLabel("Look lancé").selectOption("hole");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await api(page, "look.stopall");
  expect(((await api(page, "dashboard.list")) as { widgets: { target?: string }[] }[])[0]!.widgets.filter((w) => w.target === "hole").length).toBe(1);
  expect(errors).toEqual([]);
});

test("right-click on a dashboard button: a pitch bend that plays it is said « Pitch bend », not « Note »", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "midi.mapping.put", { mapping: { id: "bend-hole", label: "Bend", input: { type: "pitchbend", channel: 3, number: 0 }, on: { command: "look.go", args: { id: "hole" } } } });
  await page.locator(".dgrid .cell button", { hasText: "hole" }).first().click({ button: "right" });
  const menu = page.getByRole("dialog", { name: "Réglages du widget" });
  await expect(menu.locator(".midi-head strong", { hasText: "Pitch bend" })).toBeVisible();
  await expect(menu.getByRole("button", { name: "Supprimer · Pitch bend · 3" })).toBeVisible();
  await page.keyboard.press("Escape");
  await api(page, "midi.mapping.delete", { id: "bend-hole" });
  expect(errors).toEqual([]);
});

test("roles: a volunteer sees Live, Lieu and Bibliothèque (to consult) and their account; a right taken away greys its button", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "5678");
  expect(await page.locator("nav.pages button").allTextContents()).toEqual(["Live", "Lieu", "Bibliothèque", "Mon compte"]);
  await expect(page.locator(".dgrid button", { hasText: "Panic neutre" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Modifier la disposition" })).toHaveCount(0); // no layout editing
  await page.getByRole("button", { name: "Quitter" }).click();
  await login(page, "9999");
  await openPage(page, "Réglages");
  const panic = page.getByLabel("Bénévole · Panic");
  await expect(panic).toBeChecked();
  await panic.uncheck();
  await expect(panic).not.toBeChecked();
  await page.screenshot({ path: "test-results/roles.png", fullPage: true });
  await page.getByRole("button", { name: "Quitter" }).click();
  await login(page, "5678");
  await expect(page.locator(".dgrid button", { hasText: "Panic neutre" })).toBeDisabled();
  await page.getByRole("button", { name: "Quitter" }).click();
  await login(page, "9999");
  await openPage(page, "Réglages");
  await page.getByLabel("Bénévole · Panic").check();
  await expect(page.getByLabel("Bénévole · Panic")).toBeChecked();
  expect(errors.filter((e) => !e.includes("status of 401"))).toEqual([]);
});

test("my account: signed in with the token, create my administrator account, then add my security key", async ({ page }) => {
  const errors = watchErrors(page);
  onDialog(page, (d) => void d.accept());
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "usb", hasResidentKey: true, hasUserVerification: true, isUserVerified: true } });
  await page.goto(`http://localhost:${PORT}/#token=ui-test-token`);
  await page.locator(".role").click(); // the name in the top bar leads to « Mon compte »
  const account = page.locator(".account");
  await expect(account).toContainText("Créer mon compte administrateur");
  await account.getByLabel("Nom de l'utilisateur").fill("Moi");
  await account.getByRole("button", { name: "Créer le compte" }).click();
  await account.getByRole("button", { name: "Ajouter une clé" }).click();
  await expect(account.locator(".keys-table")).toContainText("Clé de Moi");
  await page.screenshot({ path: "test-results/account.png", fullPage: true });
  await page.getByRole("button", { name: "Quitter" }).click();
  await page.getByRole("button", { name: "Entrer avec une clé de sécurité" }).click();
  await expect(page.locator(".role")).toHaveText("Moi");
  await openPage(page, "Réglages");
  await expect(page.locator(".users-table tr", { hasText: "Moi" })).toContainText("c'est vous"); // one cannot delete oneself
  // clean up with the token
  await page.getByRole("button", { name: "Quitter" }).click();
  await page.goto("about:blank");
  await page.goto(`http://localhost:${PORT}/#token=ui-test-token`);
  await openPage(page, "Réglages");
  await page.locator(".users-table tr", { hasText: "Moi" }).getByRole("button", { name: "Supprimer" }).click();
  await expect(page.locator(".users-table")).not.toContainText("Moi");
  expect(errors.filter((e) => !e.includes("status of 401"))).toEqual([]);
});

test("colours: a button gets a colour from its menu, or its look's own (auto), and lights up in it", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  const cell = page.locator(".dgrid .cell", { has: page.locator("button", { hasText: "hole" }) }).first();
  await cell.locator("button").click({ button: "right" });
  const menu = page.getByRole("dialog", { name: "Réglages du widget" });
  await menu.getByRole("radio", { name: "bleu" }).click();
  await expect(cell).toHaveClass(/tinted/);
  await expect(cell).toHaveAttribute("style", /--wc: #3b82f6/);
  await menu.getByRole("radio", { name: "Auto : la couleur de son look" }).click();
  await expect(cell).toHaveAttribute("style", /--wc: #ff0000/); // « hole » is red
  await page.keyboard.press("Escape");
  await cell.locator("button").click(); // on: filled with its colour
  await expect(cell.locator("button")).toHaveCSS("background-color", "rgb(255, 0, 0)");
  await page.screenshot({ path: "test-results/colours.png" });
  // back to neutral
  await api(page, "look.stopall");
  await cell.locator("button").click({ button: "right" });
  await menu.getByRole("radio", { name: "Sans couleur" }).click();
  await expect(cell).not.toHaveClass(/tinted/);
  expect(errors).toEqual([]);
});

test("a rule that asks first: pressing a look it would bound asks, and plays on yes", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  // « hole » paints red: a rule on red asks before it is launched
  await api(page, "rule.put", { rule: { id: "demande", name: "Rouge demandé", level: "show", target: { color: "red" }, max: 128, onViolation: "confirm" } });
  try {
    const active = async () => ((await api(page, "look.list")) as { id: string; active: boolean }[]).find((l) => l.id === "hole")!.active;
    await page.locator(".dgrid button.look", { hasText: "hole" }).first().click();
    const asked = await dismissQuestion(page);
    expect(asked).toContain("Rouge demandé");
    expect(await active()).toBe(false); // « Annuler »: not launched
    onceDialog(page, (d) => void d.accept());
    await page.locator(".dgrid button.look", { hasText: "hole" }).first().click();
    await expect.poll(active).toBe(true);
  } finally {
    await api(page, "rule.delete", { where: "show", id: "demande" });
    await api(page, "look.stopall");
  }
  expect(errors.filter((e) => !e.includes("status of 422"))).toEqual([]); // the question comes as a 422: the browser logs it
});

test("a button to confirm: the first press arms it, the second plays; stopping never asks", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  const cell = page.locator(".dgrid .cell", { has: page.locator("button", { hasText: "hole" }) }).first();
  const button = cell.locator("button");
  const active = async () => ((await api(page, "look.list")) as { id: string; active: boolean }[]).find((l) => l.id === "hole")!.active;
  await button.click({ button: "right" });
  await page.getByRole("dialog", { name: "Réglages du widget" }).getByLabel("À confirmer (deux appuis)").check();
  await page.keyboard.press("Escape");
  await button.click();
  await expect(button).toContainText("Appuyer encore");
  expect(await active()).toBe(false);
  await page.screenshot({ path: "test-results/confirm-armed.png" });
  await button.click(); // too soon (a double click): still armed, nothing played
  await expect(button).toContainText("Appuyer encore");
  expect(await active()).toBe(false);
  await page.waitForTimeout(600);
  await button.click();
  await expect.poll(active).toBe(true);
  await expect(button).not.toContainText("Appuyer encore");
  await button.click(); // a latch stops at once
  await expect.poll(active).toBe(false);
  await button.click(); // armed, then left alone: it disarms
  await expect(button).toContainText("Appuyer encore");
  await expect(button).not.toContainText("Appuyer encore", { timeout: 5000 });
  expect(await active()).toBe(false);
  // back to a plain button
  await button.click({ button: "right" });
  await page.getByRole("dialog", { name: "Réglages du widget" }).getByLabel("À confirmer (deux appuis)").uncheck();
  await page.keyboard.press("Escape");
  await expect.poll(async () => JSON.stringify(await api(page, "dashboard.list"))).not.toContain('"confirm"'); // saved before the next test presses it
  expect(errors).toEqual([]);
});

test("tablet, editing a dashboard: a blank strip on the right scrolls, widgets still move", async ({ browser }) => {
  // a landscape tablet with the keyboard up: the page is always taller than the screen. 480 px high but 1180 px wide: a
  // tablet, not a phone held sideways (those are 950 px wide at most, decision of 2026-12-01)
  const ctx = await browser.newContext({ hasTouch: true, viewport: { width: 1180, height: 480 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  await login(page);
  await expect(page.locator(".dgrid")).toHaveClass(/\bfine\b/); // the tablet's grid of cells, not the phone's reading order
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  await openEditTools(page); // a touch screen folds them at the start in a short window
  await page.getByLabel("Colonnes").fill("24"); // wider than the tablet: the grid scrolls sideways too
  await expect.poll(() => page.locator(".dgrid-scroll").evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true);
  const gutter = page.locator(".scroll-gutter");
  await expect(gutter).toBeVisible();
  const touch = (sel: string) => page.evaluate<string>(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).touchAction`);
  expect(await touch(".dgrid.fine.editing")).toBe("pan-x pan-y"); // the empty cells scroll
  expect(await touch(".dgrid.fine.editing > .cell")).toBe("none"); // a widget takes the finger
  // kept at the right edge of the screen, wherever the grid is scrolled
  await page.locator(".dgrid-scroll").evaluate((e) => (e.scrollLeft = e.scrollWidth));
  const box = (await gutter.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(1180);
  expect(box.x + box.width).toBeGreaterThan(1120);
  // a finger dragged down the strip scrolls the page back up (taller than the screen, whatever the fonts)
  await page.evaluate("window.scrollTo(0, document.documentElement.scrollHeight)");
  const y0 = await page.evaluate<number>("window.scrollY");
  expect(y0).toBeGreaterThan(100);
  // the grid's own box scrolls sideways only: a vertical swipe always goes to the page
  expect(await page.evaluate<string>("getComputedStyle(document.querySelector('.dgrid-scroll')).overflowY")).toBe("hidden");
  const cdp = await ctx.newCDPSession(page);
  const gutterBox = (await gutter.boundingBox())!;
  // from just under what sticks to the top of the screen (the page tabs, the pinned edit tools)
  const x = Math.round(gutterBox.x + gutterBox.width / 2);
  const y = Math.round(Math.max(gutterBox.y, await page.locator(".dash-top").evaluate((e) => e.getBoundingClientRect().bottom)) + 10);
  expect(y + 120).toBeLessThan(480); // room left for the swipe
  expect(await page.evaluate<boolean>(`document.elementFromPoint(${x}, ${y})?.classList.contains("scroll-gutter") ?? false`)).toBe(true);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  for (let i = 1; i <= 10; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + i * 12 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect.poll(() => page.evaluate<number>("window.scrollY")).toBeLessThan(y0);
  await page.screenshot({ path: "test-results/tablet-edit-gutter.png" });
  // a finger on a widget still moves it, and does not scroll
  await page.locator(".dgrid-scroll").evaluate((e) => (e.scrollLeft = 0));
  const cell = page.locator(".dgrid.fine.editing > .cell").first();
  await cell.scrollIntoViewIfNeeded();
  const column = () => cell.getAttribute("style");
  const before = await column();
  // the swipe above may still be settling (a pixel of momentum): wait for the page to stand still first
  await expect
    .poll(() => page.evaluate<boolean>("new Promise((done) => { const y = window.scrollY; setTimeout(() => done(window.scrollY === y), 150); })"))
    .toBe(true);
  const scrollBefore = await page.evaluate<number>("window.scrollY");
  const c = (await cell.boundingBox())!;
  const from = { x: Math.round(c.x + c.width / 2), y: Math.round(c.y + c.height / 2) };
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
  for (let i = 1; i <= 6; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x + i * 25, y: from.y }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect.poll(column).not.toBe(before);
  expect(await page.evaluate<number>("window.scrollY")).toBe(scrollBefore);
  await leaveEdit(page); // cancel: nothing saved
  await expect(page.locator(".scroll-gutter")).toHaveCount(0);
  expect(errors).toEqual([]);
  await ctx.close();
});

test("tablet: a long press opens the widget menu, without starting the look", async ({ browser }) => {
  const ctx = await browser.newContext({ hasTouch: true, viewport: { width: 820, height: 1180 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
  const box = (await button.boundingBox())!;
  const cdp = await ctx.newCDPSession(page);
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
  await page.waitForTimeout(800);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(page.getByRole("dialog", { name: "Réglages du widget" })).toBeVisible();
  await page.waitForTimeout(300);
  expect(((await api(page, "look.list")) as { id: string; active: boolean }[]).find((l) => l.id === "hole")?.active).toBe(false);
  // a short tap now opens the preview sheet (touch context ⇒ mode on by default): launch it
  await page.keyboard.press("Escape");
  await button.tap();
  const sheet = page.getByRole("dialog", { name: "Aperçu avant lancement : hole" });
  await expect(sheet).toBeVisible();
  await launchFromSheet(page, "hole");
  await expect.poll(async () => ((await api(page, "look.list")) as { id: string; active: boolean }[]).find((l) => l.id === "hole")?.active).toBe(true);
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
  await ctx.close();
});

test("layout editing: drag to move, a corner to resize, magnetic grid on or off, wide dashboards scroll sideways", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const [dash] = (await api(page, "dashboard.list")) as { widgets: { id: string; kind: string; target?: string; x: number; y: number; w: number }[] }[];
  const hole = dash!.widgets.find((w) => w.kind === "look" && w.target === "hole")!;
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  const cell = page.locator(`.dgrid .cell[data-widget="${hole.id}"]`);
  const grid = page.locator(".dgrid.fine");
  const pos = page.locator(".dashboards .editor .hint");
  const columns = Number(await page.getByLabel("Colonnes").inputValue());
  const cw = (await grid.boundingBox())!.width / columns;
  const drag = async (from: { x: number; y: number }, dx: number, dy: number) => {
    // pointer events only reach what is on screen: points taken off-screen would never land
    expect(from.y, "drag start on screen").toBeLessThan(page.viewportSize()!.height);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + dx / 2, from.y + dy / 2, { steps: 4 });
    await page.mouse.move(from.x + dx, from.y + dy, { steps: 4 });
    await page.mouse.up();
  };
  await cell.evaluate((e) => e.scrollIntoView({ block: "center" })); // its corners must be on screen to be dragged
  await cell.click(); // select: its position shows in the editor bar
  const [x0, y0, w0] = (await pos.textContent())!.match(/[\d.]+/g)!.map(Number);
  // centred before each drag: the widget bar above the grid grows (two lines with wider fonts) and pushes it down
  const centre = () => cell.evaluate((e) => e.scrollIntoView({ block: "center" }));
  await centre();
  let box = (await cell.boundingBox())!;
  await drag({ x: box.x + box.width / 2, y: box.y + box.height / 2 }, cw * 2, 0); // two columns right
  await expect(pos).toHaveText(`${x0! + 2},${y0} · ${w0}×1`);
  await centre();
  // from the handle itself (a small square half clipped by the cell's edge), not a point guessed near the corner
  const handle = (await cell.locator(".handle.se").boundingBox())!;
  const visible = (await cell.boundingBox())!;
  await drag({ x: Math.min(handle.x + handle.width / 2, visible.x + visible.width - 2), y: Math.min(handle.y + handle.height / 2, visible.y + visible.height - 2) }, cw, 0); // one column wider
  await expect(pos).toHaveText(`${x0! + 2},${y0} · ${w0! + 1}×1`);
  await page.getByRole("button", { name: "Grille magnétique" }).click(); // off: quarters
  await centre();
  box = (await cell.boundingBox())!;
  await drag({ x: box.x + box.width / 2, y: box.y + box.height / 2 }, cw * 0.27, 0);
  await expect(pos).toHaveText(`${x0! + 2.25},${y0} · ${w0! + 1}×1`);
  await page.screenshot({ path: "test-results/layout-editing.png" });
  // what it was dropped onto went down, nothing overlaps
  const boxes = await page.locator(".dgrid .cell").evaluateAll((els) => els.map((e) => e.getBoundingClientRect()).map((r) => ({ l: r.left, t: r.top, r: r.right, b: r.bottom })));
  const overlaps = boxes.flatMap((a, i) => boxes.slice(i + 1).filter((b) => a.l < b.r - 1 && b.l < a.r - 1 && a.t < b.b - 1 && b.t < a.b - 1));
  expect(overlaps).toEqual([]);
  await page.getByRole("button", { name: "Grille magnétique" }).click(); // back on for the other tests
  await page.getByLabel("Colonnes").fill("32");
  await expect.poll(() => page.locator(".dgrid-scroll").evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true);
  await leaveEdit(page); // cancel: nothing saved
  await expect(page.locator(".dgrid-scroll")).toBeVisible();
  expect(((await api(page, "dashboard.list")) as { columns: number }[])[0]!.columns).toBe(columns);
  expect(errors).toEqual([]);
});

test("exclusive groups as radio buttons: chosen from a button's menu, each releasing only its own set", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  type G = { id: string; name: string; exclusive: boolean; members: { fixtures: string[]; looks: string[]; groups: string[] } };
  const groups = async () => (await api(page, "group.list")) as G[];
  const before = await groups();
  const setOf = async (look: string) => (await groups()).filter((g) => g.exclusive && g.members.looks.includes(look)).map((g) => g.name);
  const [dash] = (await api(page, "dashboard.list")) as { widgets: { id: string; kind: string; target?: string }[] }[];
  const buttons = dash!.widgets.filter((w) => w.kind === "look" && w.target);
  const [a, b, c] = [buttons[0]!, buttons[1]!, buttons[2]!];
  const choose = async (w: { id: string }, option: string) => {
    await page.locator(`.dgrid .cell[data-widget="${w.id}"] button`).first().click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    const set = menu.getByLabel("Exclusif avec");
    const label = (await set.locator("option").allTextContents()).find((o) => o.startsWith(option))!;
    await set.selectOption({ label });
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  };
  try {
    await api(page, "look.stopall");
    // a and b in a new set, c in another new one
    await choose(a, "+ Nouveau groupe exclusif");
    await expect.poll(() => setOf(a.target!)).toHaveLength(1);
    const [first] = await setOf(a.target!);
    await choose(b, first!);
    await expect.poll(() => setOf(b.target!)).toEqual([first]);
    await choose(c, "+ Nouveau groupe exclusif");
    await expect.poll(async () => (await setOf(c.target!))[0]).not.toBe(first);
    // b releases a, its own set, never c, in another
    await api(page, "look.go", { id: a.target });
    await api(page, "look.go", { id: c.target });
    await api(page, "look.go", { id: b.target });
    const playing = ((await api(page, "look.list", { brief: true })) as { id: string; active: boolean }[]).filter((l) => l.active).map((l) => l.id);
    expect(playing).toContain(b.target);
    expect(playing).toContain(c.target);
    expect(playing).not.toContain(a.target);
    // while arranging, each button says its set; two chosen at once are taken out of every set
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    await expect(page.locator(`.dgrid .cell[data-widget="${a.id}"] .set-mark`)).toContainText(first!);
    await page.locator(`.dgrid .cell[data-widget="${a.id}"]`).click();
    await page.locator(`.dgrid .cell[data-widget="${c.id}"]`).click({ modifiers: ["ControlOrMeta"] });
    const panel = page.locator(".dashboards .editor.many");
    await expect(panel.getByLabel("Exclusif avec")).toHaveValue("+mixed");
    await panel.getByLabel("Exclusif avec").selectOption("");
    await expect.poll(async () => [...(await setOf(a.target!)), ...(await setOf(c.target!))]).toEqual([]);
    await expect(page.locator(`.dgrid .cell[data-widget="${a.id}"] .set-mark`)).toHaveCount(0);
    await page.screenshot({ path: "test-results/exclusive-sets.png" });
    await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  } finally {
    await api(page, "look.stopall");
    const now = await groups();
    for (const g of now.filter((x) => !before.some((y) => y.id === x.id))) await api(page, "group.delete", { id: g.id, force: true });
    for (const g of before) {
      const { effectiveLevel: _, ...plain } = g as G & { effectiveLevel?: number };
      await api(page, "group.put", { group: plain });
    }
  }
  expect(errors).toEqual([]);
});

test("layout editing: several widgets selected (Ctrl/⌘, Shift for a frame) get the same colour and mode at once", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const [dash] = (await api(page, "dashboard.list")) as TestDashboard[];
  const looks = dash!.widgets.filter((w) => w.kind === "look").sort((p, q) => p.y - q.y || p.x - q.x);
  const [a, b] = [looks[0]!, looks[looks.length - 1]!];
  // what a frame from a to b takes: every widget whose centre lies in the rectangle they span
  const [x1, y1, x2, y2] = [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x + a.w, b.x + b.w), Math.max(a.y + a.h, b.y + b.h)];
  const framed = dash!.widgets.filter((w) => w.x + w.w / 2 > x1 && w.x + w.w / 2 < x2 && w.y + w.h / 2 > y1 && w.y + w.h / 2 < y2);
  expect(framed.length).toBeGreaterThan(2);
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  const cell = (id: string) => page.locator(`.dgrid .cell[data-widget="${id}"]`);
  await cell(a.id).click();
  await cell(looks[1]!.id).click({ modifiers: ["ControlOrMeta"] });
  const panel = page.locator(".dashboards .editor.many");
  await expect(panel).toContainText("2 widgets sélectionnés");
  await cell(looks[1]!.id).click({ modifiers: ["ControlOrMeta"] }); // again: taken out
  await expect(panel).toHaveCount(0);
  await cell(a.id).click(); // alone again, and the corner a frame starts from
  await cell(b.id).click({ modifiers: ["Shift"] }); // everything framed from a to b
  await expect(panel).toContainText(`${framed.length} widgets sélectionnés`);
  await expect(page.locator(".dgrid .cell.selected")).toHaveCount(framed.length);
  await panel.getByRole("radio", { name: "rouge" }).click();
  await panel.getByLabel("Mode").selectOption("momentary");
  await page.screenshot({ path: "test-results/dashboard-multi-select.png" });
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  const saved = ((await api(page, "dashboard.list")) as typeof dash[])[0]!.widgets.filter((w) => framed.some((f) => f.id === w.id));
  expect(saved.every((w) => w.kind === "preview" || w.color === "#ef4444")).toBe(true);
  expect(saved.filter((w) => w.kind === "look").every((w) => w.mode === "momentary")).toBe(true);
  // back as it was
  await api(page, "dashboard.put", { dashboard: dash });
  expect(errors).toEqual([]);
});

test("dashboards: a new one, a look dragged from the palette, undo and redo, a snapshot button, full screen, then deleted", async ({ page }) => {
  const errors = watchErrors(page);
  onDialog(page, (d) => void d.accept());
  await login(page);
  await api(page, "look.stopall");
  await api(page, "look.go", { id: "breath" });
  await api(page, "snapshot.save", { name: "Respire" });
  await api(page, "look.stopall");
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  await page.getByRole("button", { name: "+ Nouveau" }).click();
  await expect(page.locator(".dashboards .bar .tab.active")).toContainText("Nouveau dashboard");
  await page.getByLabel("Nom", { exact: true }).fill("Louange");
  const grid = page.locator(".dgrid.fine");
  await page.locator(".palette .chips.bound .chip", { hasText: "hole" }).dragTo(grid, { targetPosition: { x: 200, y: 20 } });
  await expect(grid.locator(".cell", { hasText: "hole" })).toHaveCount(1);
  await page.getByRole("button", { name: "Défaire" }).click();
  await expect(grid.locator(".cell", { hasText: "hole" })).toHaveCount(0);
  await page.getByRole("button", { name: "Rétablir" }).click();
  await expect(grid.locator(".cell", { hasText: "hole" })).toHaveCount(1);
  await page.locator(".palette .chips.bound .chip", { hasText: "Respire" }).click(); // a click adds it under the others
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.locator(".dashboards .bar .tab.active")).toContainText("Louange");
  await page.locator(".dgrid button.snapshot", { hasText: "Respire" }).click();
  await expect.poll(async () => ((await api(page, "look.list")) as { id: string; active: boolean }[]).find((l) => l.id === "breath")?.active).toBe(true);
  await page.getByRole("button", { name: "Plein écran" }).click();
  await expect(page.locator(".sidebar")).toBeHidden();
  await page.screenshot({ path: "test-results/kiosk.png" });
  await page.getByRole("button", { name: "Plein écran" }).click();
  await expect(page.locator(".sidebar")).toBeVisible();
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  await page.locator(".dash-manage").getByRole("button", { name: "Supprimer" }).click();
  await expect(page.locator(".dashboards .bar .tab", { hasText: "Louange" })).toHaveCount(0);
  await leaveEdit(page);
  await api(page, "look.stopall");
  await api(page, "snapshot.delete", { id: "respire" });
  expect(errors).toEqual([]);
});

test("dashboards: a snapshot widget gets its snapshot from the edit panel, as from its menu, and keeps it once deleted", async ({ page }) => {
  const errors = watchErrors(page);
  onDialog(page, (d) => void d.accept());
  await login(page);
  await api(page, "snapshot.save", { name: "Cible essai" });
  await api(page, "snapshot.save", { name: "Autre essai" });
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  await page.getByRole("button", { name: "+ Nouveau" }).click();
  await expect(page.locator(".dashboards .bar .tab.active")).toContainText("Nouveau dashboard");
  await page.locator(".palette .chips:not(.bound) .chip", { hasText: "Instantané" }).click(); // added unbound, and selected
  const panel = page.locator("section.editor:not(.many)");
  await panel.getByLabel("Pilote").selectOption({ label: "Cible essai" });
  await expect(page.locator(".dgrid .cell button.snapshot", { hasText: "Cible essai" })).toBeVisible();
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.locator(".dgrid button.snapshot", { hasText: "Cible essai" })).toBeVisible();
  type Saved = { name: string; widgets: { id: string; kind: string; target?: string }[] };
  const saved = ((await api(page, "dashboard.list")) as Saved[]).find((d) => d.name === "Nouveau dashboard")!;
  expect(saved.widgets.filter((w) => w.kind === "snapshot").map((w) => w.target)).toEqual(["cible-essai"]);
  // the snapshot deleted: the widget keeps its target, said « introuvable » in the panel rather than « — »
  await api(page, "snapshot.delete", { id: "cible-essai" });
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  await page.locator(`.dgrid .cell[data-widget="${saved.widgets[0]!.id}"]`).click();
  await expect(panel.getByLabel("Pilote")).toHaveValue("cible-essai");
  await expect(panel.getByLabel("Pilote").locator("option:checked")).toHaveText("cible-essai (introuvable)");
  // another snapshot chosen: the missing one is no longer offered
  await panel.getByLabel("Pilote").selectOption({ label: "Autre essai" });
  await expect(panel.getByLabel("Pilote").locator("option", { hasText: "introuvable" })).toHaveCount(0);
  // « — » clears the target: none saved
  await panel.getByLabel("Pilote").selectOption({ label: "—" });
  await expect(panel.getByLabel("Pilote")).toHaveValue("");
  // a kind with nothing to drive has no picker
  await page.locator(".palette .chips:not(.bound) .chip", { hasText: "Tap tempo" }).click();
  await expect(panel.getByLabel("Libellé")).toBeVisible();
  await expect(panel.getByLabel("Pilote")).toHaveCount(0);
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  const cleared = ((await api(page, "dashboard.list")) as Saved[]).find((d) => d.name === "Nouveau dashboard")!;
  expect(cleared.widgets.find((w) => w.kind === "snapshot")).not.toHaveProperty("target");
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  await page.locator(".dash-manage").getByRole("button", { name: "Supprimer" }).click();
  await expect(page.locator(".dashboards .bar .tab", { hasText: "Nouveau dashboard" })).toHaveCount(0);
  await leaveEdit(page);
  await api(page, "snapshot.delete", { id: "autre-essai" });
  expect(errors).toEqual([]);
});

test("dashboards: a widget's target is not said « introuvable » while its list is still being read", async ({ page }) => {
  const errors = watchErrors(page);
  // the looks are slow to come: every look.list waits until the test lets it go
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  await page.route("**/api/plugins/light/commands/look.list", async (route) => {
    await released;
    await route.continue();
  });
  try {
    await login(page);
    type Saved = { widgets: { id: string; kind: string; target?: string }[] };
    const hole = ((await api(page, "dashboard.list")) as Saved[])[0]!.widgets.find((w) => w.kind === "look" && w.target === "hole")!;
    await page.locator(`.dgrid .cell[data-widget="${hole.id}"]`).click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    const picker = menu.getByLabel("Look lancé");
    await expect(picker).toHaveValue("hole");
    await expect(picker.locator("option:checked")).toHaveText("hole");
    await expect(picker).toBeDisabled(); // nothing to choose yet, « — » not picked by mistake
    await expect(menu).not.toContainText("introuvable");
    // waited so the checks below run on the answered list; the proof is in their retried expects, which only pass
    // once the list is read (another look offered, the picker enabled)
    const answered = page.waitForResponse("**/api/plugins/light/commands/look.list");
    release();
    await answered;
    // the list read: the other looks are offered, and the button's own is still not missing
    await expect(picker).toBeEnabled();
    await expect(picker.locator("option", { hasText: "breath" })).toHaveCount(1);
    await expect(picker.locator("option", { hasText: "introuvable" })).toHaveCount(0);
    await expect(picker).toHaveValue("hole");
    await page.keyboard.press("Escape");
  } finally {
    release();
    await page.unroute("**/api/plugins/light/commands/look.list");
  }
  expect(errors).toEqual([]);
});

/** The contrast of an element's text on the first background behind it. */
const contrastOf = (element: Locator) =>
  element.evaluate((el) => {
    const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
    const lum = ([r, g, b]: number[]) => [r!, g!, b!].map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0);
    let bg: Element | null = el;
    while (bg && rgb(getComputedStyle(bg).backgroundColor)[3] === 0) bg = bg.parentElement;
    const [light, dark] = [lum(rgb(getComputedStyle(el).color)), lum(rgb(getComputedStyle(bg ?? document.body).backgroundColor))].sort((x, y) => y - x);
    return (light! + 0.05) / (dark! + 0.05);
  });

test("dashboards: the groups failing to read are said, and read again they make the DCA's picker usable", async ({ page }) => {
  const errors = watchErrors(page);
  // every read fails (the page's, and its retry) until the test lets them through; `held` keeps them on the wire
  let failing = true;
  let held: Promise<void> | null = null;
  await page.route("**/api/plugins/light/commands/group.list", async (route) => {
    if (held) await held;
    if (failing) return route.fulfill({ status: 500, json: { ok: false, error: "groupes illisibles pour le test" } });
    await route.continue();
  });
  try {
    await login(page);
    const alert = page.locator(".dashboards .bar .read-error");
    await expect(alert).toHaveAttribute("role", "alert");
    await expect(alert.locator(".read-error-lines > span")).toHaveText(["Groupes illisibles : groupes illisibles pour le test.", "« Relire » les redemande au serveur."]);
    failing = false;
    type Saved = { widgets: { id: string; kind: string; target?: string }[] };
    const dca = ((await api(page, "dashboard.list")) as Saved[])[0]!.widgets.find((w) => w.kind === "group-fader" && w.target);
    expect(dca, "a DCA widget with its group on the first dashboard").toBeTruthy();
    const groups = (await api(page, "group.list")) as { id: string; name: string }[];
    failing = true;
    // still failing: busy while it reads again, and why is said under the field, with « Relire »
    let tries = 0;
    page.on("request", (r) => r.url().endsWith("/commands/group.list") && tries++);
    let letGo!: () => void;
    held = new Promise((r) => (letGo = r));
    await page.locator(`.dgrid .cell[data-widget="${dca!.id}"]`).click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    const picker = menu.getByLabel("Pilote");
    const why = menu.locator(".read-why");
    const again = why.getByRole("button", { name: "Relire" });
    await expect(picker).toBeDisabled();
    await expect(picker).toHaveAttribute("aria-busy", "true");
    await expect(why).toContainText("Groupes illisibles : groupes illisibles pour le test.");
    // its red reads on the menu's panel: 4.5:1 at least, as « Retirer du dashboard »
    expect(await contrastOf(why.locator("span").first())).toBeGreaterThanOrEqual(4.5);
    expect(await contrastOf(menu.getByRole("button", { name: "Retirer du dashboard" }))).toBeGreaterThanOrEqual(4.5);
    // the description is the reason alone, not « Relire »
    await expect(picker).toHaveAttribute("aria-describedby", (await why.locator("span").first().getAttribute("id"))!);
    await expect(page.locator(`[id="${await picker.getAttribute("aria-describedby")}"]`)).toHaveText("Groupes illisibles : groupes illisibles pour le test.");
    // while that read is under way « Relire » reads nothing more (and keeps the focus: not `disabled`)
    await expect(again).toHaveAttribute("aria-disabled", "true");
    const during = tries;
    await again.focus();
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    expect(tries).toBe(during);
    await expect(again).toBeFocused();
    held = null;
    letGo();
    await expect(picker).toHaveAttribute("aria-busy", "false"); // the read and its retry, both failed
    await expect(again).toHaveAttribute("aria-disabled", "false");
    // failed again from the keyboard: the focus stays on « Relire »
    await page.keyboard.press("Enter");
    await expect(picker).toHaveAttribute("aria-busy", "true");
    await expect(picker).toHaveAttribute("aria-busy", "false");
    await expect(again).toBeFocused();
    // read this time: the groups come, the message goes, and the focus goes to the picker
    failing = false;
    await page.keyboard.press("Enter");
    await expect(picker).toBeEnabled();
    await expect(picker).toBeFocused();
    await expect(why).toHaveCount(0);
    await expect(alert).toHaveCount(0);
    await expect(picker).toHaveValue(dca!.target!);
    await expect(picker.locator("option")).toHaveCount(groups.length + 1); // « — » and every group
    await page.keyboard.press("Escape");
  } finally {
    await page.unroute("**/api/plugins/light/commands/group.list");
  }
  // the 500s the test made are the only console errors
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: a failed read's alert closed by ✕ keeps the focus in the bar and stays closed while the failure is the same", async ({ page }) => {
  const errors = watchErrors(page);
  let message = "groupes illisibles pour le test";
  await page.route("**/api/plugins/light/commands/group.list", (route) => route.fulfill({ status: 500, json: { ok: false, error: message } }));
  await page.route("**/api/plugins/light/commands/fader.list", (route) => route.fulfill({ status: 500, json: { ok: false, error: "groupes illisibles pour le test" } }));
  try {
    await login(page);
    // two more dashboards: the one made active is not the first tab
    await api(page, "dashboard.put", { dashboard: { id: "t54-first", name: "Premier essai", columns: 12, widgets: [] } });
    await api(page, "dashboard.put", { dashboard: { id: "t54-second", name: "Second essai", columns: 12, widgets: [] } });
    const alert = page.locator(".dashboards .bar .read-error");
    await expect(alert).toHaveCount(1); // one alert, both lists in one line
    await expect(alert.locator(".read-error-lines > span").first()).toHaveText("Groupes, Faders illisibles : groupes illisibles pour le test.");
    // the second tab active: ✕ leaves the focus on it
    await page.reload();
    await page.locator(".dashboards .bar .tab", { hasText: "Second essai" }).click();
    const tabs = page.locator(".dashboards .bar .tab");
    expect(await tabs.evaluateAll((ts) => ts.findIndex((x) => x.classList.contains("active")))).toBeGreaterThan(0);
    await expect(alert).toHaveCount(1);
    await alert.getByRole("button", { name: "Fermer" }).click();
    await expect(alert).toHaveCount(0);
    await expect(page.locator(".dashboards .bar .tab", { hasText: "Second essai" })).toBeFocused();
    // the same failure again (a command makes the page read its lists): still closed
    let tries = 0;
    page.on("request", (r) => r.url().endsWith("/commands/group.list") && tries++);
    await api(page, "look.stopall");
    await expect.poll(() => tries).toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(300); // a closed alert would have come back by now
    await expect(alert).toHaveCount(0);
    // another failure: said again
    message = "autre panne pour le test";
    await api(page, "look.stopall");
    await expect(alert.locator(".read-error-lines > span")).toHaveText(["Groupes illisibles : autre panne pour le test.", "« Relire » les redemande au serveur."]);
  } finally {
    await page.unroute("**/api/plugins/light/commands/group.list");
    await page.unroute("**/api/plugins/light/commands/fader.list");
    await api(page, "dashboard.delete", { id: "t54-second" });
    await api(page, "dashboard.delete", { id: "t54-first" });
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: two reads failing 50 ms apart are said in one alert, announced once", async ({ page }) => {
  const errors = watchErrors(page);
  // each list's second read (the page's retry) is held, then let go 50 ms apart: without being said together, the
  // alert would change twice
  const gates: Record<string, { n: number; open: () => void; wait: Promise<void> }> = {};
  for (const name of ["group.list", "fader.list"]) {
    let open!: () => void;
    const wait = new Promise<void>((r) => (open = r));
    const gate = (gates[name] = { n: 0, open, wait });
    await page.route(`**/api/plugins/light/commands/${name}`, async (route) => {
      if (++gate.n === 2) await gate.wait;
      await route.fulfill({ status: 500, json: { ok: false, error: "panne pour le test" } });
    });
  }
  // every text the alert takes, as a screen reader hears it
  await page.addInitScript(() => {
    const said: string[] = [];
    (window as unknown as { alertSaid: string[] }).alertSaid = said;
    new MutationObserver(() => {
      const text = document.querySelector(".read-error")?.textContent ?? "";
      if (text && text !== said.at(-1)) said.push(text);
    }).observe(document, { subtree: true, childList: true, characterData: true });
  });
  try {
    await login(page);
    await expect.poll(() => gates["group.list"]!.n >= 2 && gates["fader.list"]!.n >= 2).toBe(true); // both retries held
    gates["group.list"]!.open();
    await page.waitForTimeout(50);
    gates["fader.list"]!.open();
    await expect(page.locator(".dashboards .bar .read-error")).toContainText("Groupes, Faders illisibles : panne pour le test.");
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => (window as unknown as { alertSaid: string[] }).alertSaid)).toHaveLength(1);
  } finally {
    for (const g of Object.values(gates)) g.open();
    await page.unroute("**/api/plugins/light/commands/group.list");
    await page.unroute("**/api/plugins/light/commands/fader.list");
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

/**
 * The Live with its groups failing, then a DCA's menu open on « Relire », its list failed. `fail(false)` lets the reads
 * pass, `hold()` keeps the next ones on the wire until the function it gives back lets them go.
 */
async function relireOpen(page: Page) {
  let failing = true;
  let held: Promise<void> | null = null;
  await page.route("**/api/plugins/light/commands/group.list", async (route) => {
    if (held) await held;
    if (failing) return route.fulfill({ status: 500, json: { ok: false, error: "groupes illisibles pour le test" } });
    await route.continue();
  });
  await login(page);
  await expect(page.locator(".dashboards .bar .read-error")).toHaveCount(1); // the page's reads failed first
  failing = false;
  type Saved = { widgets: { id: string; kind: string; target?: string }[] };
  const dca = ((await api(page, "dashboard.list")) as Saved[])[0]!.widgets.find((w) => w.kind === "group-fader" && w.target);
  expect(dca, "a DCA widget with its group on the first dashboard").toBeTruthy();
  failing = true;
  await page.locator(`.dgrid .cell[data-widget="${dca!.id}"]`).click({ button: "right" });
  const menu = page.getByRole("dialog", { name: "Réglages du widget" });
  const again = menu.locator(".read-why").getByRole("button", { name: "Relire" });
  await expect(again).toHaveAttribute("aria-disabled", "false");
  return {
    picker: menu.getByLabel("Pilote"),
    label: menu.getByLabel("Libellé"),
    again,
    fail: (on: boolean) => void (failing = on),
    hold: () => {
      let open!: () => void;
      held = new Promise<void>((r) => (open = r));
      return () => ((held = null), open());
    },
    done: () => page.unroute("**/api/plugins/light/commands/group.list"),
  };
}

/** `relireOpen`, then « Relire » pressed from the keyboard, its read held: `answer()` lets it through, and read. */
async function relireHeld(page: Page) {
  const r = await relireOpen(page);
  r.fail(false);
  const answer = r.hold();
  await r.again.focus();
  await page.keyboard.press("Enter");
  await expect(r.picker).toHaveAttribute("aria-busy", "true");
  return { ...r, answer };
}

test("dashboards: a read from elsewhere steals no focus once « Relire » lost it", async ({ page }) => {
  const errors = watchErrors(page);
  const r = await relireOpen(page);
  try {
    await r.again.focus();
    await page.keyboard.press("Enter"); // read again, and failed again
    await expect(r.picker).toHaveAttribute("aria-busy", "true");
    await expect(r.picker).toHaveAttribute("aria-busy", "false");
    // the user goes on typing a label; the groups come later, from another read
    await r.label.focus();
    r.fail(false);
    await api(page, "look.stopall"); // a command: the page reads its lists
    await expect(r.picker).toBeEnabled();
    await page.waitForTimeout(100);
    await expect(r.label).toBeFocused();
    await page.keyboard.press("Escape");
  } finally {
    await r.done();
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: the focus « Relire » gave the picker is given once: a later read moves it no more", async ({ page }) => {
  const errors = watchErrors(page);
  const h = await relireHeld(page);
  try {
    h.answer();
    await expect(h.picker).toBeFocused();
    await h.label.focus();
    await api(page, "look.stopall"); // the lists read again
    await page.waitForTimeout(300);
    await expect(h.label).toBeFocused();
    await page.keyboard.press("Escape");
  } finally {
    h.answer();
    await h.done();
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: « Relire » whose focus left for the page gives none to the picker once read", async ({ page }) => {
  const errors = watchErrors(page);
  const h = await relireHeld(page);
  try {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()); // the focus leaves for the page
    h.answer();
    await expect(h.picker).toBeEnabled();
    await page.waitForTimeout(100);
    await expect(h.picker).not.toBeFocused();
    await page.keyboard.press("Escape");
  } finally {
    h.answer();
    await h.done();
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: « Relire » keeps its focus through the window's blur (another app), and gives it to the picker", async ({ page }) => {
  const errors = watchErrors(page);
  const h = await relireHeld(page);
  try {
    // the window loses the focus: the button gets its blur, and stays the page's active element
    await h.again.dispatchEvent("focusout", { bubbles: true, relatedTarget: null });
    await expect(h.again).toBeFocused();
    h.answer();
    await expect(h.picker).toBeEnabled();
    await expect(h.picker).toBeFocused();
    await page.keyboard.press("Escape");
  } finally {
    h.answer();
    await h.done();
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: a volunteer reads the failed lists again from the alert itself, from the keyboard", async ({ page }) => {
  const errors = watchErrors(page);
  let failing = true;
  await page.route("**/api/plugins/light/commands/group.list", async (route) => {
    if (failing) return route.fulfill({ status: 500, json: { ok: false, error: "groupes illisibles pour le test" } });
    await route.continue();
  });
  try {
    await login(page, "5678"); // a volunteer: no widget menu, no edit mode
    const alert = page.locator(".dashboards .bar .read-error");
    await expect(alert).toContainText("Groupes illisibles : groupes illisibles pour le test.");
    await expect(alert).toContainText("« Relire » les redemande au serveur.");
    failing = false;
    const read = page.waitForResponse((r) => r.url().endsWith("/commands/group.list") && r.ok());
    await alert.getByRole("button", { name: "Relire" }).focus();
    await page.keyboard.press("Enter");
    await read; // read again
    await expect(alert).toHaveCount(0);
    // the alert gone, its focus stays in the bar
    await expect(page.locator(".dashboards .bar .tab.active")).toBeFocused();
  } finally {
    await page.unroute("**/api/plugins/light/commands/group.list");
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

/**
 * A volunteer on the Live with its groups failing, the alert's « Relire » focused. `fail(false)` lets the reads pass,
 * `hold()` keeps the next ones on the wire until the function it gives back lets them go; `reads()` counts them.
 */
async function alertRelire(page: Page, pin = "5678") {
  let failing = true;
  let held: Promise<void> | null = null;
  let reads = 0;
  let message = "groupes illisibles pour le test";
  await page.route("**/api/plugins/light/commands/group.list", async (route) => {
    reads++;
    if (held) await held;
    if (failing) return route.fulfill({ status: 500, json: { ok: false, error: message } });
    await route.continue();
  });
  await login(page, pin);
  const alert = page.locator(".dashboards .bar .read-error");
  await expect(alert).toHaveCount(1);
  const again = alert.getByRole("button", { name: "Relire" });
  await expect(again).toHaveAttribute("aria-busy", "false");
  await again.focus();
  return {
    alert,
    again,
    tab: page.locator(".dashboards .bar .tab.active"),
    reads: () => reads,
    fail: (on: boolean) => void (failing = on),
    say: (m: string) => void (message = m),
    hold: () => {
      let open!: () => void;
      held = new Promise<void>((r) => (open = r));
      return () => ((held = null), open());
    },
    done: () => page.unroute("**/api/plugins/light/commands/group.list"),
  };
}

test("dashboards: what « Relire » said goes with the alert: a read, then a failure, starts afresh", async ({ page }) => {
  const errors = watchErrors(page);
  const a = await alertRelire(page);
  try {
    await page.keyboard.press("Enter"); // failed again: said
    await expect(a.alert.locator(".reread-still")).toHaveText(/toujours illisible/);
    a.fail(false);
    await page.keyboard.press("Enter"); // read this time: the alert goes
    await expect(a.alert).toHaveCount(0);
    a.fail(true);
    await api(page, "look.stopall"); // later, a read in the background fails
    await expect(a.alert).toHaveCount(1);
    await expect(a.alert.locator(".reread-still")).toHaveText("");
  } finally {
    await a.done();
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: an alert closed by ✕ while « Relire » reads says nothing of it when another failure comes", async ({ page }) => {
  const errors = watchErrors(page);
  const a = await alertRelire(page);
  const letGo = a.hold();
  try {
    await page.keyboard.press("Enter");
    await expect(a.again).toHaveAttribute("aria-busy", "true");
    await a.alert.getByRole("button", { name: "Fermer" }).click();
    await expect(a.alert).toHaveCount(0);
    const before = a.reads();
    letGo(); // its read fails, the alert closed
    await expect.poll(a.reads).toBeGreaterThan(before); // and its retry
    a.say("autre panne pour le test");
    await api(page, "look.stopall");
    await expect(a.alert).toContainText("autre panne pour le test");
    await expect(a.alert.locator(".reread-still")).toHaveText("");
  } finally {
    letGo();
    await a.done();
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: the lists read from a widget's menu take what the alert's « Relire » said with them", async ({ page }) => {
  const errors = watchErrors(page);
  const a = await alertRelire(page, "1234");
  try {
    await page.keyboard.press("Enter"); // the alert's « Relire »: failed again, said
    await expect(a.alert.locator(".reread-still")).toHaveText(/toujours illisible/);
    a.fail(false);
    type Saved = { widgets: { id: string; kind: string; target?: string }[] };
    const dca = ((await api(page, "dashboard.list")) as Saved[])[0]!.widgets.find((w) => w.kind === "group-fader" && w.target);
    expect(dca, "a DCA widget with its group on the first dashboard").toBeTruthy();
    await page.locator(`.dgrid .cell[data-widget="${dca!.id}"]`).click({ button: "right" }); // the menu reads the lists: read
    await expect(a.alert).toHaveCount(0);
    await page.keyboard.press("Escape");
    a.fail(true);
    await api(page, "look.stopall");
    await expect(a.alert).toHaveCount(1);
    await expect(a.alert.locator(".reread-still")).toHaveText("");
  } finally {
    await a.done();
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: « Relire » in a widget's menu says a renewed failure under the reason", async ({ page }) => {
  const errors = watchErrors(page);
  const r = await relireOpen(page);
  try {
    const before = await r.again.boundingBox();
    await r.again.focus();
    await page.keyboard.press("Enter"); // failed again
    await expect(r.picker).toHaveAttribute("aria-busy", "true");
    await expect(r.picker).toHaveAttribute("aria-busy", "false");
    const still = page.locator(".widget-menu .read-why .reread-still");
    await expect(still).toHaveAttribute("aria-live", "polite");
    await expect(still).toHaveText(/^Relu à \d\d:\d\d:\d\d, toujours illisible\.$/);
    const [reason, box] = [await page.locator(".widget-menu .read-why > span").first().boundingBox(), await still.boundingBox()];
    expect(box!.y).toBeGreaterThanOrEqual(reason!.y + reason!.height - 1); // under the reason
    expect(await r.again.boundingBox()).toEqual(before); // its line was kept: « Relire » did not move
    await page.keyboard.press("Escape");
  } finally {
    await r.done();
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: the menu's smoothing comes with its list, read again by « Relire », and says no error of its own", async ({ page }) => {
  const errors = watchErrors(page);
  const r = await relireOpen(page);
  try {
    const error = page.locator(".widget-menu p.error");
    await expect(page.locator(".widget-menu").getByLabel("Lissage")).toHaveCount(0); // its list unread: not shown
    await expect(error).toHaveCount(0); // the picker's reason says why
    r.fail(false);
    await r.again.click(); // read this time
    await expect(r.picker).toBeEnabled();
    await expect(page.locator(".widget-menu").getByLabel("Lissage")).toBeVisible();
    await expect(error).toHaveCount(0);
    await page.keyboard.press("Escape");
  } finally {
    await r.done();
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

type ListStep = "fail" | "pass" | "hold";
/** A list command scripted read by read: `script` first, then `mode`; a held read fails once let go (`letGo`). */
async function scriptedList(page: Page, name: string) {
  const st = { mode: "pass" as ListStep, script: [] as ListStep[], held: [] as (() => void)[], letGo: () => st.held.splice(0).forEach((r) => r()) };
  await page.route(`**/api/plugins/light/commands/${name}`, async (route) => {
    const step = st.script.shift() ?? st.mode;
    if (step === "hold") {
      await new Promise<void>((r) => st.held.push(r));
      return route.fulfill({ status: 500, json: { ok: false, error: "lecture tardive en panne" } });
    }
    if (step === "fail") return route.fulfill({ status: 500, json: { ok: false, error: "liste illisible pour le test" } });
    await route.continue();
  });
  return st;
}
const firstDca = async (page: Page) => {
  type Saved = { widgets: { id: string; kind: string; target?: string }[] };
  const dca = ((await api(page, "dashboard.list")) as Saved[])[0]!.widgets.find((w) => w.kind === "group-fader" && w.target);
  expect(dca, "a DCA widget with its group on the first dashboard").toBeTruthy();
  return dca!;
};

test("dashboards: the page's lists read while the smoothing is typed in remount nothing: the focus stays, the value saved is the one typed", async ({ page }) => {
  const errors = watchErrors(page);
  const st = await scriptedList(page, "group.list");
  st.mode = "fail";
  await login(page);
  await expect(page.locator(".dashboards .bar .read-error")).toHaveCount(1);
  const dca = await firstDca(page);
  st.mode = "pass";
  const g = ((await api(page, "group.list")) as { id: string; master?: object }[]).find((x) => x.id === dca.target)!;
  try {
    st.mode = "fail";
    await api(page, "group.put", { group: { ...g, master: { ...g.master, smoothing: { curve: "linear", msPerStep: 20 } } } });
    await expect(page.locator(".dashboards .bar .read-error")).toHaveCount(1);
    // an intermittent server: the page's read fails, the menu's own passes, then each keystroke saves and the page reads
    st.mode = "pass";
    st.script = ["fail", "pass", "fail"];
    await page.locator(`.dgrid .cell[data-widget="${dca.id}"]`).click({ button: "right" });
    const menu = page.locator(".widget-menu");
    const input = menu.getByLabel("ms par pas");
    await expect(input).toBeVisible();
    await input.click();
    await input.press("ControlOrMeta+a");
    await page.keyboard.type("345", { delay: 300 });
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("345");
    await expect.poll(async () => ((await api(page, "group.list")) as { id: string; master?: { smoothing?: { msPerStep?: number } } }[]).find((x) => x.id === dca.target)?.master?.smoothing?.msPerStep).toBe(345);
    await page.keyboard.press("Escape");
  } finally {
    st.mode = "pass";
    st.script = [];
    await api(page, "group.put", { group: g });
    await page.unroute("**/api/plugins/light/commands/group.list");
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: a list read, then the server away: the menu's smoothing stays, and the lists come back with the page's next read, or the alert's « Relire »", async ({ page }) => {
  const errors = watchErrors(page);
  const st = await scriptedList(page, "group.list");
  try {
    await login(page);
    const dca = await firstDca(page);
    const menu = page.locator(".widget-menu");
    const alert = page.locator(".dashboards .bar .read-error");
    const open = async () => {
      st.mode = "fail";
      await page.locator(`.dgrid .cell[data-widget="${dca.id}"]`).click({ button: "right" });
      await expect(alert).toHaveCount(1);
      // the last list read still says the smoothing: shown, no error of its own
      await expect(menu.getByLabel("Lissage")).toBeVisible();
      await expect(menu.locator("p.error")).toHaveCount(0);
      st.mode = "pass";
    };
    // a command elsewhere: the page reads its lists again, the menu open
    await open();
    await api(page, "look.stopall");
    await expect(alert).toHaveCount(0);
    await expect(menu.locator("p.error")).toHaveCount(0);
    await expect(menu.getByLabel("Lissage")).toBeVisible();
    await page.keyboard.press("Escape");
    // the alert's « Relire », from the keyboard (the menu stays open)
    await open();
    await alert.getByRole("button", { name: "Relire" }).focus();
    await page.keyboard.press("Enter");
    await expect(alert).toHaveCount(0);
    await expect(menu.locator("p.error")).toHaveCount(0);
    await expect(menu.getByLabel("Lissage")).toBeVisible();
    await page.keyboard.press("Escape");
  } finally {
    await page.unroute("**/api/plugins/light/commands/group.list");
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: the smoothing goes with its group: « — », then the group back", async ({ page }) => {
  const errors = watchErrors(page);
  const st = await scriptedList(page, "group.list");
  try {
    await login(page);
    const dca = await firstDca(page);
    await page.locator(`.dgrid .cell[data-widget="${dca.id}"]`).click({ button: "right" });
    const menu = page.locator(".widget-menu");
    await expect(menu.getByLabel("Lissage")).toBeVisible();
    await menu.getByLabel("Pilote").selectOption(""); // no group: no smoothing
    await expect(menu.getByLabel("Lissage")).toHaveCount(0);
    st.mode = "pass";
    await menu.getByLabel("Pilote").selectOption(dca.target!); // put back
    await expect(menu.getByLabel("Lissage")).toBeVisible();
    await page.keyboard.press("Escape");
  } finally {
    await page.unroute("**/api/plugins/light/commands/group.list");
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: a channel fader's smoothing follows the page's faders, not its groups", async ({ page }) => {
  const errors = watchErrors(page);
  const faders = await scriptedList(page, "fader.list");
  const groups = await scriptedList(page, "group.list");
  try {
    await login(page);
    const fixture = ((await api(page, "venue.fixture.list")) as { id: string }[])[0];
    expect(fixture, "a fixture in the venue").toBeTruthy();
    await api(page, "fader.put", { fader: { id: "t54-fader", name: "Fader essai", channels: [{ fixture: fixture!.id, offset: 0 }], level: 0, smoothing: { curve: "linear", msPerStep: 5 } } });
    await api(page, "dashboard.put", { dashboard: { id: "t54-fader", name: "Fader essai", columns: 12, widgets: [{ id: "f", kind: "channel-fader", x: 0, y: 0, w: 1, h: 4, target: "t54-fader" }] } });
    groups.mode = "fail"; // the groups unreadable all along
    faders.mode = "fail";
    await page.reload();
    await page.locator(".dashboards .bar .tab", { hasText: "Fader essai" }).click();
    await page.locator('.dgrid .cell[data-widget="f"]').click({ button: "right" });
    const menu = page.locator(".widget-menu");
    await expect(menu.locator(".read-why")).toContainText("Faders illisibles");
    await expect(menu.getByLabel("Lissage")).toHaveCount(0);
    faders.mode = "pass"; // only the faders read again
    await menu.locator(".read-why").getByRole("button", { name: "Relire" }).click();
    await expect(menu.getByLabel("Lissage")).toHaveValue("5");
    await page.keyboard.press("Escape");
  } finally {
    await page.unroute("**/api/plugins/light/commands/fader.list");
    await page.unroute("**/api/plugins/light/commands/group.list");
    await api(page, "dashboard.delete", { id: "t54-fader" });
    await api(page, "fader.delete", { id: "t54-fader", force: true });
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: opening a DCA's menu reads the groups once, the page's read", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const dca = await firstDca(page);
  await page.waitForTimeout(500); // the page's own reads at its opening are over
  let reads = 0;
  page.on("request", (r) => r.url().endsWith("/commands/group.list") && reads++);
  await page.locator(`.dgrid .cell[data-widget="${dca.id}"]`).click({ button: "right" });
  const menu = page.locator(".widget-menu");
  await expect(menu.getByLabel("Lissage")).toBeVisible();
  await page.waitForTimeout(500);
  expect(reads).toBe(1);
  // a write that fails is the menu's own error, in a red that reads on its panel
  await page.route("**/api/plugins/light/commands/group.put", (route) => route.fulfill({ status: 500, json: { ok: false, error: "écriture refusée pour le test" } }));
  try {
    const before = await menu.getByLabel("Lissage").inputValue();
    await menu.getByLabel("Lissage").selectOption(before === "5" ? "10" : "5");
    const error = menu.locator("p.error");
    await expect(error).toContainText("écriture refusée pour le test");
    expect(await contrastOf(error)).toBeGreaterThanOrEqual(4.5);
    await page.keyboard.press("Escape");
  } finally {
    await page.unroute("**/api/plugins/light/commands/group.put");
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: a smoothing chosen is shown at once, kept while the page reads its lists, and saved", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const dca = await firstDca(page);
  type G = { id: string; master?: { smoothing?: { curve: string; msPerStep: number } } };
  const g = ((await api(page, "group.list")) as G[]).find((x) => x.id === dca.target)!;
  await api(page, "group.put", { group: { ...g, master: { ...g.master, smoothing: { curve: "linear", msPerStep: 2 } } } });
  // the page's next read of the groups after the choice is held on the wire (the write's own read passes)
  let armed = false;
  let skip = 0;
  let letGo!: () => void;
  const held = new Promise<void>((r) => (letGo = r));
  await page.route("**/api/plugins/light/commands/group.list", async (route) => {
    if (armed && skip-- <= 0) {
      armed = false;
      await held;
    }
    await route.continue();
  });
  try {
    await page.locator(`.dgrid .cell[data-widget="${dca.id}"]`).click({ button: "right" });
    const liss = page.locator(".widget-menu").getByLabel("Lissage");
    await expect(liss).toHaveValue("2");
    armed = true;
    skip = 1; // the write reads the group first
    await liss.selectOption("10"); // just after it showed
    await expect(liss).toHaveValue("10");
    await page.waitForTimeout(300); // the page's read is held: the list still says 2
    await expect(liss).toHaveValue("10");
    letGo();
    await page.waitForTimeout(300);
    await expect(liss).toHaveValue("10");
    expect(((await api(page, "group.list")) as G[]).find((x) => x.id === dca.target)?.master?.smoothing?.msPerStep).toBe(10);
    // the list said it: the choice gives way, a change from elsewhere shows
    await api(page, "group.put", { group: { ...g, master: { ...g.master, smoothing: { curve: "linear", msPerStep: 5 } } } });
    await expect(liss).toHaveValue("5");
    await page.keyboard.press("Escape");
  } finally {
    letGo();
    await page.unroute("**/api/plugins/light/commands/group.list");
    await api(page, "group.put", { group: g });
  }
  expect(errors).toEqual([]);
});

test("dashboards: a smoothing whose write is refused is said not saved, and the menu opened again shows what is", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const dca = await firstDca(page);
  type G = { id: string; master?: { smoothing?: { curve: string; msPerStep: number } } };
  const g = ((await api(page, "group.list")) as G[]).find((x) => x.id === dca.target)!;
  await api(page, "group.put", { group: { ...g, master: { ...g.master, smoothing: { curve: "linear", msPerStep: 2 } } } });
  await page.route("**/api/plugins/light/commands/group.put", (route) => route.fulfill({ status: 500, json: { ok: false, error: "écriture refusée pour le test" } }));
  try {
    await page.locator(`.dgrid .cell[data-widget="${dca.id}"]`).click({ button: "right" });
    const liss = page.locator(".widget-menu").getByLabel("Lissage");
    await expect(liss).toHaveValue("2");
    await liss.selectOption("10");
    const error = page.locator(".widget-menu p.error");
    await expect(error).toHaveText(/écriture refusée pour le test/);
    await expect(error).toHaveCSS("cursor", "default");
    expect(((await api(page, "group.list")) as G[]).find((x) => x.id === dca.target)?.master?.smoothing?.msPerStep).toBe(2);
    await page.keyboard.press("Escape");
    await page.locator(`.dgrid .cell[data-widget="${dca.id}"]`).click({ button: "right" });
    await expect(page.locator(".widget-menu").getByLabel("Lissage")).toHaveValue("2"); // what is saved
    await expect(page.locator(".widget-menu p.error")).toHaveCount(0);
    await page.keyboard.press("Escape");
  } finally {
    await page.unroute("**/api/plugins/light/commands/group.put");
    await api(page, "group.put", { group: g });
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: a smoothing saved, then changed elsewhere before the page read it: the newer value shows", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const dca = await firstDca(page);
  type G = { id: string; master?: { smoothing?: { curve: string; msPerStep: number } } };
  const g = ((await api(page, "group.list")) as G[]).find((x) => x.id === dca.target)!;
  await api(page, "group.put", { group: { ...g, master: { ...g.master, smoothing: { curve: "linear", msPerStep: 2 } } } });
  // after the choice, the write's own read (the first one) passes; every later read of the groups by the page waits:
  // it never sees our 10, only what comes after
  let armed = false;
  let ownRead = false;
  let putPassed = false;
  const held: (() => void)[] = [];
  await page.route("**/api/plugins/light/commands/group.list", async (route) => {
    if (armed) {
      if (!ownRead) ownRead = true;
      else await new Promise<void>((r) => held.push(r));
    }
    await route.continue();
  });
  await page.route("**/api/plugins/light/commands/group.put", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res });
    putPassed = true;
  });
  try {
    await page.locator(`.dgrid .cell[data-widget="${dca.id}"]`).click({ button: "right" });
    const liss = page.locator(".widget-menu").getByLabel("Lissage");
    await expect(liss).toHaveValue("2");
    armed = true;
    await liss.selectOption("10");
    await expect.poll(() => putPassed).toBe(true); // our 10 is saved
    await expect(liss).toHaveValue("10");
    // elsewhere, before the page read our 10 (through the page's own fetch: its put passes, it reads nothing)
    await page.evaluate(async (group) => {
      await fetch("/api/plugins/light/commands/group.put", { method: "POST", headers: { authorization: `Bearer ${sessionStorage.getItem("token")}`, "content-type": "application/json" }, body: JSON.stringify({ group }) });
    }, { ...g, master: { ...g.master, smoothing: { curve: "linear", msPerStep: 5 } } });
    await page.unroute("**/api/plugins/light/commands/group.list");
    held.splice(0).forEach((r) => r());
    await expect(liss).toHaveValue("5"); // the list moved away from what it said when our write passed: it wins
    await page.keyboard.press("Escape");
  } finally {
    held.splice(0).forEach((r) => r());
    await page.unroute("**/api/plugins/light/commands/group.list");
    await page.unroute("**/api/plugins/light/commands/group.put");
    await api(page, "group.put", { group: g });
  }
  expect(errors).toEqual([]);
});

test("dashboards: what « Relire » said follows the language", async ({ page }) => {
  const errors = watchErrors(page);
  const a = await alertRelire(page);
  try {
    await page.keyboard.press("Enter"); // failed again
    const still = a.alert.locator(".reread-still");
    await expect(still).toHaveText(/^Relu à \d\d:\d\d:\d\d, toujours illisible\.$/);
    const time = /\d\d:\d\d:\d\d/.exec((await still.textContent())!)![0];
    await page.getByLabel("Langue").selectOption("en");
    await expect(still).toHaveText(`Read again at ${time}, still unreadable.`);
  } finally {
    await page.getByLabel(/Langue|Language/).selectOption("fr");
    await a.done();
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: in the edit panel, what « Relire » said goes with the widget: another one, then back, starts afresh", async ({ page }) => {
  const errors = watchErrors(page);
  await page.route("**/api/plugins/light/commands/group.list", (route) => route.fulfill({ status: 500, json: { ok: false, error: "groupes illisibles pour le test" } }));
  try {
    await login(page);
    await expect(page.locator(".dashboards .bar .read-error")).toHaveCount(1);
    type Saved = { widgets: { id: string; kind: string; target?: string }[] };
    const widgets = ((await api(page, "dashboard.list")) as Saved[])[0]!.widgets;
    const dca = widgets.find((w) => w.kind === "group-fader" && w.target);
    const look = widgets.find((w) => w.kind === "look" && w.target);
    expect(dca && look, "a DCA and a look button on the first dashboard").toBeTruthy();
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    const cell = (id: string) => page.locator(`.dgrid .cell[data-widget="${id}"]`);
    await cell(dca!.id).click();
    const panel = page.locator("section.editor:not(.many)");
    const again = panel.locator(".read-why").getByRole("button", { name: "Relire" });
    await expect(again).toHaveAttribute("aria-busy", "false");
    await again.click(); // failed again: said
    const still = panel.locator(".read-why .reread-still");
    await expect(still).toHaveText(/toujours illisible/);
    await cell(look!.id).click(); // another widget (its list is read: no reason)
    await expect(panel.locator(".read-why")).toHaveCount(0);
    await cell(dca!.id).click(); // back: its reason again, nothing said yet
    await expect(again).toBeVisible();
    await expect(still).toHaveText("");
    await leaveEdit(page); // out of edit mode, unsaved
  } finally {
    await page.unroute("**/api/plugins/light/commands/group.list");
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: a renewed failure moves neither the alert nor its « Relire », from a phone to a wide screen", async ({ page }) => {
  const errors = watchErrors(page);
  await page.route("**/api/plugins/light/commands/group.list", (route) => route.fulfill({ status: 500, json: { ok: false, error: "server away" } }));
  try {
    await login(page, "5678");
    for (const width of [320, 390, 768, 1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.reload();
      const alert = page.locator(".dashboards .bar .read-error");
      const again = alert.getByRole("button", { name: "Relire" });
      await expect(again).toHaveAttribute("aria-busy", "false");
      const box = async () => {
        const [x, y] = [await alert.boundingBox(), await again.boundingBox()];
        return { alertX: Math.round(x!.x), alertW: Math.round(x!.width), againX: Math.round(y!.x), againY: Math.round(y!.y) };
      };
      const before = await box();
      await again.click();
      await expect(alert.locator(".reread-still")).toHaveText(/toujours illisible/);
      expect(await box(), `${width}`).toEqual(before);
    }
  } finally {
    await page.unroute("**/api/plugins/light/commands/group.list");
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: the alert's « Relire » is busy while it reads, ignores a second press, and says a renewed failure", async ({ page }) => {
  const errors = watchErrors(page);
  const a = await alertRelire(page);
  const letGo = a.hold();
  try {
    await page.keyboard.press("Enter");
    await expect(a.again).toHaveAttribute("aria-busy", "true");
    await expect(a.again).toHaveAttribute("aria-disabled", "true");
    await expect.poll(a.reads).toBeGreaterThanOrEqual(1);
    const during = a.reads();
    await page.keyboard.press("Enter"); // pressed again while it reads: nothing more
    await page.waitForTimeout(300);
    expect(a.reads()).toBe(during);
    await expect(a.again).toBeFocused();
    letGo(); // it fails again (and its retry)
    await expect(a.again).toHaveAttribute("aria-busy", "false");
    const still = a.alert.locator(".reread-still");
    await expect(still).toHaveAttribute("aria-live", "polite");
    await expect(still).toHaveText(/^Relu à \d\d:\d\d:\d\d, toujours illisible\.$/);
    await expect(a.again).toBeFocused();
  } finally {
    letGo();
    await a.done();
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: the alert's focus left for the page is not brought back to the bar once the lists are read", async ({ page }) => {
  const errors = watchErrors(page);
  const a = await alertRelire(page);
  a.fail(false);
  const letGo = a.hold();
  try {
    await page.keyboard.press("Enter");
    await expect(a.again).toHaveAttribute("aria-busy", "true");
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()); // the focus leaves the alert
    letGo();
    await expect(a.alert).toHaveCount(0);
    await page.waitForTimeout(100);
    await expect(a.tab).not.toBeFocused();
  } finally {
    letGo();
    await a.done();
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: the alert keeps its focus through the window's blur, and gives it to the bar once the lists are read", async ({ page }) => {
  const errors = watchErrors(page);
  const a = await alertRelire(page);
  a.fail(false);
  const letGo = a.hold();
  try {
    await page.keyboard.press("Enter");
    await expect(a.again).toHaveAttribute("aria-busy", "true");
    await a.again.dispatchEvent("focusout", { bubbles: true, relatedTarget: null }); // another app took the window
    letGo();
    await expect(a.alert).toHaveCount(0);
    await expect(a.tab).toBeFocused();
  } finally {
    letGo();
    await a.done();
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

/** How many lines a button's label takes. */
const labelLines = (button: Locator) =>
  button.evaluate((b) => {
    const range = document.createRange();
    range.selectNodeContents(b);
    return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
  });
/** The first word of an element's text cut across two lines, if any. */
const cutWord = (element: Locator) =>
  element.evaluate((el) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      let at = 0;
      for (const part of (node.textContent ?? "").split(/(\s+)/)) {
        if (part.trim()) {
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, at + part.length);
          if (new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1) return part;
        }
        at += part.length;
      }
    }
    return null;
  });

test("dashboards: the alert, its « Relire » and a renewed failure fit a phone, in French and in English", async ({ page }) => {
  const errors = watchErrors(page);
  await page.route("**/api/plugins/light/commands/group.list", (route) => route.fulfill({ status: 500, json: { ok: false, error: "server away" } }));
  const texts = {
    fr: { lines: ["Groupes illisibles : server away.", "« Relire » les redemande au serveur."], button: "Relire", still: /^Relu à \d\d:\d\d:\d\d, toujours illisible\.$/ },
    en: { lines: ["Groups could not be read: server away.", "“Read again” asks the server for them again."], button: "Read again", still: /^Read again at \d\d:\d\d:\d\d, still unreadable\.$/ },
  };
  try {
    await login(page, "5678");
    for (const lang of ["fr", "en"] as const) {
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await page.evaluate((l) => localStorage.setItem("lang", l), lang);
        await page.reload();
        const alert = page.locator(".dashboards .bar .read-error");
        const t = texts[lang];
        await expect(alert.locator(".read-error-lines > span")).toHaveText(t.lines);
        const again = alert.getByRole("button", { name: t.button });
        expect(await labelLines(again), `${lang} ${width}`).toBe(1);
        // beside the lines, not under them; in the text's colour, ✕ in the ghost buttons' grey
        const [row, button] = [await alert.locator(".read-error-lines").boundingBox(), await again.boundingBox()];
        expect(button!.y, `${lang} ${width}`).toBeLessThan(row!.y + row!.height);
        await expect(again).toHaveCSS("color", "rgb(231, 233, 238)");
        await expect(alert.getByRole("button", { name: lang === "fr" ? "Fermer" : "Close" })).toHaveCSS("color", "rgb(139, 147, 167)");
        // pressed, and failed again: said under the lines, the whole width, its words whole
        await expect(again).toHaveAttribute("aria-busy", "false");
        await again.click();
        const still = alert.locator(".reread-still");
        await expect(still).toHaveText(t.still);
        expect(await labelLines(again), `${lang} ${width} after`).toBe(1);
        expect(await cutWord(still), `${lang} ${width}`).toBeNull();
        expect(await cutWord(alert.locator(".read-error-lines")), `${lang} ${width}`).toBeNull();
        const [box, lines] = [await still.boundingBox(), await alert.locator(".read-error-lines").boundingBox()];
        expect(box!.y).toBeGreaterThanOrEqual(lines!.y + lines!.height - 1); // under the lines
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }
    }
  } finally {
    await page.evaluate(() => localStorage.removeItem("lang"));
    await page.unroute("**/api/plugins/light/commands/group.list");
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: « Relire » is never squeezed nor broken in two, even with no room", async ({ page }) => {
  const errors = watchErrors(page);
  await page.route("**/api/plugins/light/commands/group.list", (route) => route.fulfill({ status: 500, json: { ok: false, error: "server away" } }));
  try {
    await login(page, "5678");
    const again = page.locator(".dashboards .bar .read-error").getByRole("button", { name: "Relire" });
    await expect(again).toBeVisible();
    const whole = () => again.evaluate((b) => b.scrollWidth <= b.clientWidth);
    // no room in the alert: the button keeps its width (flex: none), its label fits it
    const narrow = await page.addStyleTag({ content: ".read-error { width: 120px !important; flex-wrap: nowrap !important; }" });
    expect(await whole()).toBe(true);
    expect(await labelLines(again)).toBe(1);
    await narrow.evaluate((tag) => (tag as HTMLElement).remove());
    // a width too small for it: its label stays on one line (white-space: nowrap)
    await page.addStyleTag({ content: ".reread { max-width: 30px !important; }" });
    expect(await labelLines(again)).toBe(1);
  } finally {
    await page.unroute("**/api/plugins/light/commands/group.list");
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: « Relire » says only the failures of its own presses, and not the last one's time while it reads again", async ({ page }) => {
  const errors = watchErrors(page);
  const a = await alertRelire(page);
  const still = a.alert.locator(".reread-still");
  try {
    // its live region is there before its first message: emptied by its content, never hidden
    await expect(still).toHaveAttribute("aria-live", "polite");
    expect(await still.evaluate((el) => getComputedStyle(el).display)).not.toBe("none");
    // a read it did not start (a command: the page reads its lists) fails: nothing said
    await api(page, "look.stopall");
    await expect(a.again).toHaveAttribute("aria-busy", "true");
    await expect(a.again).toHaveAttribute("aria-busy", "false");
    await expect(still).toHaveText("");
    // pressed, failed again: said with the time
    await page.keyboard.press("Enter");
    await expect(still).toHaveText(/^Relu à \d\d:\d\d:\d\d, toujours illisible\.$/);
    const said = await still.textContent();
    // a later read it did not start fails too: the time said stays that of the press
    await page.waitForTimeout(1100); // another second on the clock
    await api(page, "look.stopall");
    await expect(a.again).toHaveAttribute("aria-busy", "true");
    await expect(a.again).toHaveAttribute("aria-busy", "false");
    await expect(still).toHaveText(said!);
    // pressed again: while it reads, the last time is not said
    const letGo = a.hold();
    await page.keyboard.press("Enter");
    await expect(a.again).toHaveAttribute("aria-busy", "true");
    await expect(still).toHaveText("");
    letGo();
    await expect(a.again).toHaveAttribute("aria-busy", "false"); // its read over before the route goes
  } finally {
    await a.done();
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: « Relire » in the edit panel that reads an empty list gives the focus to the label", async ({ page }) => {
  const errors = watchErrors(page);
  let answer: "fail" | "empty" = "fail";
  await page.route("**/api/plugins/light/commands/snapshot.list", (route) =>
    answer === "fail" ? route.fulfill({ status: 500, json: { ok: false, error: "instantanés illisibles pour le test" } }) : route.fulfill({ json: { ok: true, result: [] } }),
  );
  try {
    await login(page);
    await api(page, "dashboard.put", { dashboard: { id: "t54-empty-panel", name: "Panneau vide", columns: 12, widgets: [{ id: "s", kind: "snapshot", x: 0, y: 0, w: 2, h: 1 }] } });
    await page.reload();
    await page.locator(".dashboards .bar .tab", { hasText: "Panneau vide" }).click();
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    await page.locator('.dgrid .cell[data-widget="s"]').click();
    const panel = page.locator("section.editor:not(.many)");
    const again = panel.locator(".read-why").getByRole("button", { name: "Relire" });
    await expect(again).toHaveAttribute("aria-disabled", "false");
    answer = "empty";
    await again.focus();
    await page.keyboard.press("Enter");
    await expect(panel.locator(".read-why")).toHaveCount(0);
    await expect(panel.getByLabel("Libellé")).toBeFocused();
    await leaveEdit(page); // out of edit mode, unsaved
  } finally {
    await page.unroute("**/api/plugins/light/commands/snapshot.list");
    await api(page, "dashboard.delete", { id: "t54-empty-panel" });
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: « Relire » that reads an empty list for a widget without target gives the focus to its label", async ({ page }) => {
  const errors = watchErrors(page);
  let answer: "fail" | "empty" = "fail";
  await page.route("**/api/plugins/light/commands/snapshot.list", (route) =>
    answer === "fail" ? route.fulfill({ status: 500, json: { ok: false, error: "instantanés illisibles pour le test" } }) : route.fulfill({ json: { ok: true, result: [] } }),
  );
  try {
    await login(page);
    await api(page, "dashboard.put", { dashboard: { id: "t54-empty", name: "Liste vide", columns: 12, widgets: [{ id: "s", kind: "snapshot", x: 0, y: 0, w: 2, h: 1 }] } });
    await page.reload();
    await page.locator(".dashboards .bar .tab", { hasText: "Liste vide" }).click();
    await expect(page.locator(".dashboards .bar .read-error")).toContainText("Instantanés illisibles");
    await page.locator('.dgrid .cell[data-widget="s"]').click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    const again = menu.locator(".read-why").getByRole("button", { name: "Relire" });
    await expect(again).toHaveAttribute("aria-disabled", "false");
    answer = "empty";
    await again.focus();
    await page.keyboard.press("Enter");
    await expect(menu.locator(".read-why")).toHaveCount(0); // read: nothing to choose: the picker stays greyed, and says where to make one
    await expect(menu.getByLabel("Pilote")).toBeDisabled();
    await expect(menu.getByText(/Aucun instantané à lier/)).toBeVisible();
    await expect(menu.getByLabel("Libellé")).toBeFocused();
    await page.keyboard.press("Escape");
  } finally {
    await page.unroute("**/api/plugins/light/commands/snapshot.list");
    await api(page, "dashboard.delete", { id: "t54-empty" });
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: leaving the Live drops its reads: no retry goes out after it", async ({ page }) => {
  const errors = watchErrors(page);
  let tries = 0;
  await page.route("**/api/plugins/light/commands/snapshot.list", (route) => (tries++, route.fulfill({ status: 500, json: { ok: false, error: "instantanés illisibles pour le test" } })));
  try {
    await login(page);
    await expect.poll(() => tries).toBeGreaterThanOrEqual(1);
    await openPage(page, "Mon compte"); // the Live leaves before its retries are due
    const left = tries;
    await page.waitForTimeout(1500); // past the retry's wait (1 s)
    expect(tries).toBe(left);
  } finally {
    await page.unroute("**/api/plugins/light/commands/snapshot.list");
  }
  expect(errors.filter((e) => !e.includes("status of 500"))).toEqual([]);
});

test("dashboards: a refresh coming after the Live left starts no read", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  // a look's exclusive set changed from its menu: the page reads its lists once the answer comes, which is held
  let answer!: () => void;
  const answered = new Promise<void>((r) => (answer = r));
  await page.route("**/api/plugins/light/commands/look.exclusive", async (route) => {
    await answered;
    await route.fulfill({ json: { ok: true, result: {} } }); // nothing changed in the show
  });
  try {
    const hole = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
    await hole.click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    const sets = menu.getByLabel("Exclusif avec");
    const other = (await sets.locator("option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value))).find((v) => v && v !== "+new" && v !== "+mixed");
    expect(other, "an exclusive set to put the look in").toBeTruthy();
    await sets.selectOption(other!);
    await page.keyboard.press("Escape");
    await openPage(page, "Mon compte"); // the Live leaves; then the answer comes
    let reads = 0;
    page.on("request", (r) => /\/commands\/(look|group|fader|snapshot)\.list$/.test(r.url()) && reads++);
    answer();
    await page.waitForTimeout(500);
    expect(reads).toBe(0);
  } finally {
    answer();
    await page.unroute("**/api/plugins/light/commands/look.exclusive");
  }
  expect(errors).toEqual([]);
});

test("dashboards: a widget whose group is gone is said so, even once the show has no group left", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const group = ((await api(page, "group.list")) as { id: string }[])[0]!;
  await api(page, "dashboard.put", { dashboard: { id: "t54-group-gone", name: "Groupe parti", columns: 12, widgets: [{ id: "z", kind: "zones", x: 0, y: 0, w: 6, h: 3, target: group.id }] } });
  // the show's last group deleted, as the page reads it: no group at all
  await page.route("**/api/plugins/light/commands/group.list", (route) => route.fulfill({ json: { ok: true, result: [] } }));
  try {
    await page.reload();
    await page.locator(".dashboards .bar .tab", { hasText: "Groupe parti" }).click();
    await expect(page.locator('.dgrid .cell[data-widget="z"]')).toContainText(`Groupe supprimé (${group.id})`);
  } finally {
    await page.unroute("**/api/plugins/light/commands/group.list");
    await api(page, "dashboard.delete", { id: "t54-group-gone" });
  }
  expect(errors).toEqual([]);
});

test("refuses a wrong PIN, then logs in", async ({ page }) => {
  const errors = watchErrors(page);
  await page.goto("/");
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("0000");
  await page.locator("form.pin-login button").click();
  await expect(page.getByText(/PIN incorrect|Wrong PIN/)).toBeVisible();
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await expect(page.locator(".role")).toHaveText("Régisseur");
  await expect(page.locator(".dot.ok")).toBeVisible(); // WebSocket connected
  expect(errors.filter((e) => !e.includes("status of 401"))).toEqual([]);
});

test("live dashboard: a look button lights the fixtures, panic blacks out", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const checker = page.locator("button.look", { hasText: "Checker" });
  await expect(checker).toBeVisible();
  await checker.click();
  await expect(checker).toHaveClass(/on/);
  await expect.poll(async () => (await dmx(page)).slice(0, 30).some((v) => v > 0)).toBe(true);
  // exclusive group: Palette releases Checker
  await page.locator("button.look", { hasText: "Palette" }).click();
  await expect(checker).not.toHaveClass(/on/);
  await page.getByRole("button", { name: "Panic neutre" }).first().click();
  await expect(page.locator("button.blackout")).toHaveText("Blackout actif");
  await expect.poll(async () => (await dmx(page)).every((v) => v === 0)).toBe(true);
  await page.locator("button.blackout").click();
  await expect(page.locator("button.blackout")).toHaveText("Blackout");
  await page.screenshot({ path: "test-results/live.png", fullPage: true });
  expect(errors).toEqual([]);
});

test("group fader drives the master and the dimmer", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const fader = page.locator(".cell .fader input[type=range]").first();
  await expect(fader).toBeVisible();
  await fader.fill("500"); // 50 %
  await expect(page.locator(".cell .fader .value").first()).toContainText("50%");
  await expect.poll(async () => (await dmx(page))[0]).toBe(128); // bar dimmer channel
  await fader.fill("1000");
  expect(errors).toEqual([]);
});

test("a dashboard fader maps its whole track and keeps keyboard access", async ({ page, browserName }) => {
  const errors = watchErrors(page);
  await login(page);
  const cell = page.locator(".cell .fader").first();
  const fader = cell.locator("input[type=range]");
  const track = cell.locator(".track");
  const thumb = cell.locator(".fader-thumb");
  const level = cell.locator(".level-bar");
  const travel = (await track.boundingBox())!.height;

  for (const value of [0, 250, 500, 750, 1000]) {
    await fader.fill(String(value));
    const trackBox = (await track.boundingBox())!;
    const levelBox = (await level.boundingBox())!;
    const thumbBox = (await thumb.boundingBox())!;
    expect(trackBox.height).toBe(travel);
    expect((await fader.boundingBox())!.height).toBe(travel);
    expect(Math.abs(levelBox.height - (travel * value) / 1000)).toBeLessThanOrEqual(1);
    expect(Math.abs(thumbBox.y + thumbBox.height / 2 - (trackBox.y + trackBox.height - levelBox.height))).toBeLessThanOrEqual(1);
  }

  const box = (await track.boundingBox())!;
  // WebKit rounds pointer coordinates to whole CSS pixels; allow one pixel, Chromium must be exact.
  const clickTolerance = browserName === "webkit" ? Math.ceil(1000 / box.height) : 0;
  const clicked = async (fraction: number) => {
    await page.mouse.click(box.x + box.width / 2, box.y + box.height * (1 - fraction));
    await expect.poll(async () => Math.abs(Number(await fader.inputValue()) - fraction * 1000)).toBeLessThanOrEqual(clickTolerance);
  };
  await clicked(0.8);
  await clicked(0.2);
  await fader.fill("1000");
  await thumb.click();
  await expect(fader).toHaveValue("1000");
  await fader.fill("0");
  await thumb.click();
  await expect(fader).toHaveValue("0");

  await fader.focus();
  const press = async (key: string, value: string) => {
    await page.keyboard.press(key);
    // let each command and its refresh settle before the next distinct key press
    await page.waitForTimeout(100);
    await expect(fader).toHaveValue(value);
  };
  await press("End", "1000");
  await press("Home", "0");
  await press("ArrowUp", "1");
  await press("ArrowRight", "2");
  await press("ArrowDown", "1");
  await press("ArrowLeft", "0");
  await fader.fill("1000");
  expect(errors).toEqual([]);
});

test("smoothed DCA: the output glides to the fader, a ghost bar shows the level sent", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  type G = { id: string; master?: { level: number; mute: boolean; smoothing?: unknown } };
  const master = ((await api(page, "group.list")) as G[]).find((g) => g.id === "master")!;
  try {
    await api(page, "group.put", { group: { ...master, master: { level: 1, mute: false, smoothing: { curve: "linear", msPerStep: 10 } } } });
    await page.reload();
    const cell = page.locator(".cell .fader").first();
    await expect(cell.locator("label")).toContainText("≈"); // the mark of a smoothed fader
    await cell.locator("input[type=range]").fill("0"); // 2.55 s to get there
    await expect(cell.locator(".ghost-bar")).toBeVisible();
    await expect(cell.locator(".sent")).toBeVisible();
    expect((await dmx(page))[0]).toBeGreaterThan(0); // still on its way down
    await page.screenshot({ path: "test-results/fader-ghost-bar.png" });
    await expect(cell.locator(".ghost-bar")).toHaveCount(0, { timeout: 5000 }); // arrived: gone
    expect((await dmx(page))[0]).toBe(0);
  } finally {
    await api(page, "group.put", { group: { ...master, master: { level: 1, mute: false } } });
  }
  expect(errors).toEqual([]);
});

test("right-click on a DCA fader: its smoothing, and « Advanced » opens the group editor", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  type G = { id: string; master?: { level: number; mute: boolean; smoothing?: unknown } };
  const master = ((await api(page, "group.list")) as G[]).find((g) => g.id === "master")!;
  try {
    await page.locator(".cell .fader").first().click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    await menu.getByLabel("Lissage").selectOption("5");
    await expect.poll(async () => ((await api(page, "group.list")) as G[]).find((g) => g.id === "master")!.master!.smoothing).toEqual({ curve: "linear", msPerStep: 5 });
    await expect(page.locator(".cell .fader label").first()).toContainText("≈");
    await page.screenshot({ path: "test-results/widget-menu-smoothing.png" });
    await menu.getByRole("button", { name: "✎ Avancé" }).click();
    await expect(menu).toHaveCount(0); // the menu made way
    const editor = page.locator(".group-editor");
    await expect(editor).toBeVisible();
    await expect(editor.getByLabel("Lissage")).toHaveValue("5"); // the same setting, in the whole editor
    await editor.getByRole("button", { name: "Fermer" }).click();
    await expect(editor).toHaveCount(0);
  } finally {
    await api(page, "group.put", { group: { ...master, master: { level: 1, mute: false } } });
  }
  expect(errors).toEqual([]);
});

test("a smoothed DCA fader dragged up and back down keeps its travel and lands on its real level", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  type G = { id: string; master?: { level: number; mute: boolean; smoothing?: unknown }; effectiveLevel: number };
  const master = ((await api(page, "group.list")) as G[]).find((g) => g.id === "master")!;
  const height = async (locator: Locator) => Math.round((await locator.boundingBox())!.height);
  try {
    await api(page, "group.put", { group: { ...master, master: { level: 1, mute: false, smoothing: { curve: "linear", msPerStep: 5 } } } });
    await page.reload();
    const cell = page.locator(".cell .fader").first();
    const fader = cell.locator("input[type=range]");
    await expect(fader).toBeVisible();
    await expect(cell.locator("label")).toContainText("≈");
    await expect.poll(async () => (await dmx(page))[0]).toBe(255);
    const travel = await height(cell.locator(".track"));
    const length = await height(fader);

    // the gesture of the report: up by dragging, back down by dragging, then let go
    const box = (await fader.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = (fraction: number) => box.y + (1 - fraction) * box.height;
    let sawGhost = false;
    const at = async (fraction: number) => {
      await page.mouse.move(x, y(fraction));
      await page.waitForTimeout(60);
      // the level path has to stay drawn while it glides, or the arrival would take the whole bar
      // back and the fader would look like it halved under the finger
      expect(await cell.locator(".level-bar").count(), `the level path at ${fraction}`).toBe(1);
      // the read-out's second line goes from the effective level to the one sent: it must keep its height,
      // or the track would take back the room under the finger
      expect(await height(cell.locator(".track")), `travel at ${fraction}`).toBe(travel);
      expect(await height(fader), `slider length at ${fraction}`).toBe(length);
      if (await cell.locator(".ghost-bar").count()) sawGhost = true; // the glide was really running
    };
    await page.mouse.move(x, y(0.4));
    await page.mouse.down();
    for (const f of [0.55, 0.7, 0.85, 0.95]) await at(f);
    for (const f of [0.85, 0.7, 0.55, 0.4]) await at(f);
    await page.mouse.up();
    expect(sawGhost, "the level was on its way during the gesture").toBe(true);

    // the glide lands: the level shown, the level beside it and the level reached all agree
    await expect(cell.locator(".ghost-bar")).toHaveCount(0, { timeout: 5000 });
    const asked = Math.round(Number(await fader.inputValue()) / 10);
    await expect.poll(async () => (await cell.locator(".value").innerText()).replace(/\s+/g, " ").trim()).toBe(`${asked}% (${asked}%)`);
    await expect.poll(async () => Math.round(((await api(page, "group.list")) as G[]).find((g) => g.id === "master")!.effectiveLevel * 100)).toBe(asked);
    expect(await height(cell.locator(".track")), "the fader ends on the travel it started with").toBe(travel);
    expect(await height(fader), "the slider ends on the length it started with").toBe(length);
    expect(Math.abs((await height(cell.locator(".level-bar"))) - Math.round((travel * asked) / 100))).toBeLessThanOrEqual(2);
  } finally {
    await api(page, "group.put", { group: { ...master, master: { level: 1, mute: false } } });
  }
  expect(errors).toEqual([]);
});

test("a group list answer that lands late does not rewrite the fader", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  type G = { id: string; master?: { level: number; mute: boolean; smoothing?: unknown }; effectiveLevel: number };
  const master = ((await api(page, "group.list")) as G[]).find((g) => g.id === "master")!;
  let held: { route: Route; status: number; headers: Record<string, string>; body: string } | undefined;
  let lists = 0;
  try {
    await api(page, "group.put", { group: { ...master, master: { level: 1, mute: false, smoothing: { curve: "linear", msPerStep: 10 } } } });
    await page.reload();
    const cell = page.locator(".cell .fader").first();
    const fader = cell.locator("input[type=range]");
    await expect(fader).toHaveValue("1000");
    // the desk's slow link: the first group.list answer that brings the 20 % state is held in the wire. Not merely the
    // first one: a busy machine may still be re-reading the 100 % state of the page load (its socket coming up) then.
    await page.route("**/api/plugins/light/commands/group.list", async (route) => {
      const response = await route.fetch();
      const body = await response.text();
      if (held) lists++;
      else if ((JSON.parse(body) as { result: G[] }).result.find((g) => g.id === master.id)?.master?.level === 0.2) {
        held = { route, status: response.status(), headers: response.headers(), body };
        return;
      }
      await route.fulfill({ status: response.status(), headers: response.headers(), body });
    });
    await api(page, "group.level", { id: master.id, level: 0.2 });
    await expect.poll(() => Boolean(held)).toBe(true);
    await api(page, "group.level", { id: master.id, level: 0.8 });
    await expect(fader).toHaveValue("800");
    await expect(cell.locator(".ghost-bar")).toHaveCount(0, { timeout: 6000 });
    await expect.poll(() => lists).toBeGreaterThanOrEqual(2); // the landing's own read ran after the held one

    // the held answer is released now, after the landing: the last read must win
    await held!.route.fulfill({ status: held!.status, headers: held!.headers, body: held!.body });
    await expect(fader).toHaveValue("800"); // the 20 % state is gone, the fader stays at 80 %
    await expect(cell.locator(".value")).toContainText("80%");
  } finally {
    await page.unrouteAll();
    await api(page, "group.put", { group: { ...master, master: { level: 1, mute: false } } });
  }
  expect(errors).toEqual([]);
});

test("DCA limits: a max set on the Show page stops the fader on the dashboard", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Show");
  const max = page.getByLabel("max Master");
  await max.fill("50");
  await max.blur();
  await expect.poll(async () => ((await api(page, "group.list")) as { id: string; limits?: { max?: number } }[]).find((g) => g.id === "master")?.limits?.max).toBe(0.5);
  await openPage(page, "Live");
  await expect(page.locator(".fader .mark.max")).toBeVisible();
  const fader = page.getByLabel("DCA Master");
  await fader.fill("1000"); // pushed to the top…
  await expect(page.locator(".cell .fader .value").first()).toHaveText(/^50%/); // …it stops at the max, and is shown there
  await expect.poll(async () => (await dmx(page))[0]).toBe(128);
  await page.screenshot({ path: "test-results/dca-limits.png", fullPage: true });
  await openPage(page, "Show");
  await page.getByLabel("max Master").fill("");
  await page.getByLabel("max Master").blur();
  await expect.poll(async () => ((await api(page, "group.list")) as { id: string; limits?: { max?: number } }[]).find((g) => g.id === "master")?.limits?.max).toBeUndefined();
  await api(page, "group.level", { id: "master", level: 1 });
  expect(errors).toEqual([]);
});

test("show page: right-click a look to edit, start, duplicate it, with its preview", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  await openPage(page, "Show", true);
  const row = page.locator("tr", { has: page.locator("button.look", { hasText: "checker" }) });
  await row.locator("td").nth(1).click({ button: "right" });
  const menu = page.getByRole("dialog", { name: "Look" });
  await expect(menu.locator(".preview.plain .cell")).toHaveCount(8); // its preview at once
  await menu.getByRole("button", { name: "▶ Lancer" }).click();
  await expect.poll(async () => ((await api(page, "look.list")) as { id: string; active: boolean }[]).find((l) => l.id === "checker")?.active).toBe(true);
  await expect(menu.getByRole("button", { name: "■ Arrêt" })).toBeVisible();
  await menu.getByRole("button", { name: "✎ Modifier" }).click();
  const editor = page.getByRole("dialog", { name: "checker" });
  await expect(editor.locator(".look-editor")).toBeVisible();
  await expect(menu).toHaveCount(0);
  await editor.getByRole("button", { name: "Fermer" }).click();
  await row.locator("td").nth(1).click({ button: "right" });
  await page.getByRole("dialog", { name: "Look" }).getByRole("button", { name: "⧉ Dupliquer" }).click();
  await expect(page.getByRole("dialog", { name: /checker \(copie\)/ }).getByRole("textbox", { name: /^Nom/ })).toHaveValue("checker (copie)"); // a copy to save under another name
  await page.getByRole("dialog", { name: /checker \(copie\)/ }).getByRole("button", { name: "Fermer" }).click();
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("venue: right-click a zone to edit it, and move zones only once allowed", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "stage.zone.put", { zone: { id: "test-zone", name: "Zone test", type: "riser", polygon: [[-1, 2], [1, 2], [1, 3], [-1, 3]], floorHeight: 0.4 } });
  const zone = async () => ((await api(page, "stage.zone.list")) as { id: string; name: string; polygon: [number, number][]; floorHeight: number }[]).find((z) => z.id === "test-zone")!;
  try {
    await openPage(page, "Lieu");
    const shape = page.locator('.stage-plan g.zone[data-zone="test-zone"] polygon').first();
    await shape.scrollIntoViewIfNeeded();
    // not allowed yet: dragging it does nothing
    let box = (await shape.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, { steps: 4 });
    await page.mouse.up();
    expect((await zone()).polygon).toEqual([[-1, 2], [1, 2], [1, 3], [-1, 3]]);
    // its menu: a new name and width
    await shape.click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Zone" });
    await menu.getByLabel("Nom de la zone").fill("Estrade test");
    await menu.getByLabel("largeur (m)").fill("4");
    await menu.getByRole("button", { name: "Enregistrer" }).click();
    await expect.poll(async () => (await zone()).name).toBe("Estrade test");
    expect((await zone()).polygon).toEqual([[-2, 2], [2, 2], [2, 3], [-2, 3]]); // 4 m wide, still centred, its front kept
    // allowed: dragged to the right, it moves
    await page.getByLabel("Déplacer les zones").check();
    box = (await shape.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => (await zone()).polygon[0]![0]).toBeGreaterThan(-2);
    const [[x0, y0]] = (await zone()).polygon;
    expect(y0).toBe(2); // moved sideways only
    expect(Math.round(x0! * 10)).toBe(x0! * 10); // by 10 cm
    await page.getByLabel("Déplacer les zones").uncheck();
  } finally {
    await api(page, "stage.zone.delete", { id: "test-zone" });
  }
  expect(errors).toEqual([]);
});

test("venue: a canvas is deleted from its list after asking, and gone from venue.canvas.list", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.canvas.put", { canvas: { id: "test-canvas", name: "Canevas test", cells: 2, render: [{ from: 0, to: 1, targets: [{ fixture: "bar-0", head: -1 }] }] } });
  const listed = async () => ((await api(page, "venue.canvas.list")) as { id: string }[]).some((c) => c.id === "test-canvas");
  try {
    await openPage(page, "Lieu");
    const del = page.getByRole("button", { name: "Supprimer Canevas test" });
    const row = page.locator("li", { has: del });
    await expect(row).toHaveCount(1);
    // the question names the canvas; dismissed, it stays
    await del.click();
    const asked = await dismissQuestion(page);
    expect(asked).toContain("Canevas test");
    expect(await listed()).toBe(true);
    await expect(row).toHaveCount(1);
    // accepted: gone from the page and from the venue
    onceDialog(page, (d) => void d.accept());
    await del.click();
    await expect(row).toHaveCount(0);
    expect(await listed()).toBe(false);
  } finally {
    if (await listed()) await api(page, "venue.canvas.delete", { id: "test-canvas", force: true });
  }
  expect(errors).toEqual([]);
});

/** A canvas of bar-0's four heads, one cell each, for the canvas editor's tests. */
const editableCanvas = { id: "test-edit", name: "Canevas éditable", cells: 4, render: [0, 1, 2, 3].map((h) => ({ from: h, to: h, targets: [{ fixture: "bar-0", head: h }] })) };
async function openCanvasEditor(page: Page): Promise<Locator> {
  await openPage(page, "Lieu");
  await page.getByRole("button", { name: "Éditer Canevas éditable" }).click();
  const dialog = page.getByRole("dialog", { name: /Éditer le canevas · Canevas éditable/ });
  await expect(dialog.getByRole("listbox").getByRole("option")).toHaveCount(4);
  return dialog;
}
const canvasHeads = async (page: Page) => {
  const c = ((await api(page, "venue.canvas.list")) as { id: string; cells: number; render: { from: number; to: number; targets: { fixture: string; head: number }[] }[] }[]).find((x) => x.id === "test-edit")!;
  const out: string[] = [];
  for (const r of c.render) for (let i = r.from; i <= r.to; i++) out[i] = r.targets.map((t) => `${t.fixture}:${t.head}`).join("+");
  return Array.from({ length: c.cells }, (_, i) => out[i] ?? "");
};

test("canvas editor: pick with click, Ctrl and Shift or a frame, remove at once, undo and redo, add a fixture", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.canvas.put", { canvas: editableCanvas, force: true });
  try {
    // reading the canvas is a read: opening the editor writes no activity line and does not reload on its own echo
    let reads = 0;
    page.on("request", (r) => void (r.url().endsWith("/commands/venue.canvas.get") && reads++));
    const linesBefore = ((await api(page, "activity.list")) as unknown[]).length;
    const dialog = await openCanvasEditor(page);
    const cell = (i: number) => dialog.getByRole("listbox").getByRole("option").nth(i);
    // the keyboard is in the window as it opens
    await expect(cell(0)).toBeFocused();
    await page.waitForTimeout(600);
    expect(reads).toBeLessThanOrEqual(2);
    expect(((await api(page, "activity.list")) as unknown[]).length).toBe(linesBefore);
    // click, Ctrl/⌘, Shift
    await cell(0).click();
    await cell(2).click({ modifiers: ["ControlOrMeta"] });
    await expect(dialog.locator("[aria-selected=true]")).toHaveCount(2);
    await cell(3).click({ modifiers: ["Shift"] });
    await expect(dialog.locator("[aria-selected=true]")).toHaveCount(2); // from 2 (the last clicked) to 3
    await expect(cell(2)).toHaveAttribute("aria-selected", "true");
    // a frame drawn from the strip's corner over the first two squares
    const cellStrip = dialog.getByRole("listbox");
    const box = (await cellStrip.boundingBox())!;
    const second = (await cell(1).boundingBox())!;
    await page.mouse.move(box.x + 6, box.y + 12); // inside the rounded corner
    await page.mouse.down();
    await page.mouse.move(second.x + second.width - 2, second.y + second.height - 2, { steps: 4 });
    await page.mouse.up();
    await expect(dialog.locator("[aria-selected=true]")).toHaveCount(2);
    await expect(cell(0)).toHaveAttribute("aria-selected", "true");
    await expect(cell(1)).toHaveAttribute("aria-selected", "true");
    // removed at once (no question: no look on it)
    await page.keyboard.press("Delete");
    await expect(dialog.getByRole("listbox").getByRole("option")).toHaveCount(2);
    expect(await canvasHeads(page)).toEqual(["bar-0:2", "bar-0:3"]);
    // ⌘Z puts it back, ⇧⌘Z takes it away again
    await page.keyboard.press("ControlOrMeta+z");
    await expect(dialog.getByRole("listbox").getByRole("option")).toHaveCount(4);
    expect(await canvasHeads(page)).toEqual(["bar-0:0", "bar-0:1", "bar-0:2", "bar-0:3"]);
    await dialog.getByRole("button", { name: "Rétablir" }).click();
    await expect(dialog.getByRole("listbox").getByRole("option")).toHaveCount(2);
    await dialog.getByRole("button", { name: "Annuler" }).first().click();
    await expect(dialog.getByRole("listbox").getByRole("option")).toHaveCount(4);
    // add bar-1 at the end: one square per head
    await dialog.getByText("Ajouter des projecteurs").click();
    const secondBar = ((await api(page, "venue.fixture.list")) as { id: string; name: string }[]).find((f) => f.id === "bar-1")!.name;
    await dialog.locator(".canvas-add-list").getByLabel(secondBar, { exact: true }).check();
    await dialog.getByRole("button", { name: /^Ajouter \(1\)/ }).click();
    await expect(dialog.getByRole("listbox").getByRole("option")).toHaveCount(8);
    expect((await canvasHeads(page)).slice(4)).toEqual(["bar-1:0", "bar-1:1", "bar-1:2", "bar-1:3"]);
    await page.screenshot({ path: "test-results/canvas-editor.png", fullPage: true });
    await dialog.getByRole("button", { name: "Fermer" }).click(); // closed before the canvas goes
    await expect(page.getByRole("button", { name: "Éditer Canevas éditable" })).toBeFocused(); // back where it was opened from
  } finally {
    await api(page, "venue.canvas.delete", { id: "test-edit", force: true });
  }
  expect(errors).toEqual([]);
});

test("canvas editor: add a wash with its RGB halo by default or choose heads, then preview and render distinct DMX", async ({ page }) => {
  const errors = watchErrors(page);
  const fixture = "canvas-wash";
  const washPatch = { id: fixture, name: "Wash zones", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 2, address: 200 };
  const look = "canvas-wash-colors";
  const identifications: unknown[] = [];
  await page.route("**/commands/venue.fixture.identify", (route) => {
    identifications.push(route.request().postDataJSON());
    return route.fulfill({ json: { result: { durationMs: 1000 } } });
  });
  await login(page);
  await api(page, "venue.fixture.put", { fixture: washPatch });
  await api(page, "venue.canvas.put", { canvas: editableCanvas, force: true });
  try {
    const dialog = await openCanvasEditor(page);
    await dialog.getByText("Ajouter des projecteurs").click();
    const wash = dialog.locator(".canvas-add-list").getByRole("checkbox", { name: /Wash zones/ });
    const headChoice = dialog.getByLabel("Têtes à ajouter pour Wash zones");
    const add = dialog.getByRole("button", { name: "Ajouter (1)" });
    const headsPath = "**/commands/venue.fixture.heads";
    let releaseHeads: () => void = () => undefined;
    const headsReady = new Promise<void>((resolve) => { releaseHeads = resolve; });
    await page.route(headsPath, async (route) => {
      await headsReady;
      await route.continue();
    }, { times: 1 });
    try {
      await wash.check();
      await expect(add).toBeDisabled();
      await expect(headChoice).toHaveCount(0);
    } finally {
      releaseHeads();
    }
    await expect(headChoice).toHaveValue("all");
    await headChoice.selectOption({ label: "Toutes les zones principales" });
    await Promise.all([
      page.waitForResponse(headsPath),
      api(page, "venue.fixture.put", { fixture: { ...washPatch, tags: ["wash"] } }),
    ]);
    await expect(headChoice).toHaveValue("main");
    await expect(headChoice.getByRole("option", { name: /^Zone [123]$/ })).toHaveCount(3);
    await add.click();
    await expect.poll(() => canvasHeads(page)).toEqual(["bar-0:0", "bar-0:1", "bar-0:2", "bar-0:3", "canvas-wash:0", "canvas-wash:1", "canvas-wash:2"]);

    await wash.check();
    await headChoice.selectOption({ label: "Halo RGB · tête 4" });
    await expect(headChoice).toHaveValue("3");
    expect(identifications).toEqual([]);
    await page.screenshot({ path: "test-results/canvas-add-halo-desktop.png" });
    await page.setViewportSize({ width: 390, height: 844 });
    await headChoice.scrollIntoViewIfNeeded();
    await page.screenshot({ path: "test-results/canvas-add-halo-phone.png" });
    await dialog.locator(".canvas-add").getByRole("button", { name: "Repérer Wash zones sur scène" }).click();
    await expect.poll(() => identifications).toEqual([{ id: fixture }]);
    await expect(dialog.getByText("Repérage de Wash zones lancé.")).toBeAttached();
    await add.click();
    const halo = dialog.getByRole("listbox").getByRole("option", { name: /Cellule 8.*Halo RGB/ });
    await expect(halo).toHaveAttribute("aria-selected", "true");
    await dialog.getByRole("toolbar").getByRole("button", { name: "Repérer Wash zones sur scène" }).click();
    await expect.poll(() => identifications).toEqual([{ id: fixture }, { id: fixture }]);
    await expect.poll(async () => (await canvasHeads(page)).slice(4)).toEqual(["canvas-wash:0", "canvas-wash:1", "canvas-wash:2", "canvas-wash:3"]);

    // The default adds the main zones and halo together as one edit.
    const undo = dialog.getByRole("button", { name: "Annuler", exact: true }).first();
    await undo.click();
    await expect.poll(async () => (await canvasHeads(page)).length).toBe(7);
    await undo.click();
    await expect.poll(async () => (await canvasHeads(page)).length).toBe(4);
    await wash.check();
    await expect(headChoice).toHaveValue("all");
    await headChoice.scrollIntoViewIfNeeded();
    await page.screenshot({ path: "test-results/canvas-add-halo-default-phone.png" });
    await add.click();
    await expect.poll(async () => (await canvasHeads(page)).slice(4)).toEqual(["canvas-wash:0", "canvas-wash:1", "canvas-wash:2", "canvas-wash:3"]);

    // The moved halo keeps its DMX address as its position changes.
    await expect(halo.getByText("U2 · 214–216")).toBeVisible();
    await dialog.getByText("Ajouter des projecteurs", { exact: true }).click();
    await halo.click();
    await page.keyboard.press("Alt+ArrowLeft");
    const movedHalo = dialog.getByRole("option", { name: /Cellule 7.*Wash zones.*Halo RGB.*U2 · 214–216/ });
    await expect(movedHalo).toHaveAttribute("aria-selected", "true");
    await expect(movedHalo).toContainText("U2 · 214–216");
    await expect(dialog.getByRole("option", { name: /Cellule 8.*Wash zones.*Zone 3.*U2 · 210–213/ })).toBeVisible();
    await expect(dialog.getByRole("status").filter({ hasText: "Cellule 8 → 7 · Wash zones" })).toContainText("Halo RGB");
    const canvasStrip = dialog.getByRole("listbox");
    expect(await canvasStrip.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await movedHalo.scrollIntoViewIfNeeded();
    await page.screenshot({ path: "test-results/canvas-cell-targets-phone.png" });
    await page.setViewportSize({ width: 1280, height: 720 });
    await movedHalo.scrollIntoViewIfNeeded();
    await page.screenshot({ path: "test-results/canvas-cell-targets-desktop.png" });
    await undo.click();
    await expect(halo).toBeVisible();

    await api(page, "look.put", { look: { id: look, name: "Zone et halo", canvas: "test-edit", timing: { entryFade: 0 }, technique: { kind: "pas", steps: [["#000000", "#000000", "#000000", "#000000", "#ff0000", "#ff0000", "#ff0000", "#0000ff"]] } } });
    await dialog.getByRole("button", { name: "Fermer" }).click();
    await page.getByRole("button", { name: "Éditer Canevas éditable" }).click();
    await expect(halo).toBeVisible();
    await dialog.getByLabel("Aperçu d'un look").selectOption(look);
    const cells = dialog.getByRole("listbox").getByRole("option");
    await expect(cells.nth(4)).toHaveCSS("background-color", "rgb(255, 0, 0)");
    await expect(cells.nth(7)).toHaveCSS("background-color", "rgb(0, 0, 255)");

    // Playback is exercised on the test server's loopback-only output.
    await api(page, "look.go", { id: look });
    await expect.poll(async () => {
      const values = await dmx(page, 2);
      const start = 199;
      return [2, 6, 10, 14].map((offset) => values.slice(start + offset, start + offset + 3));
    }).toEqual([[255, 0, 0], [255, 0, 0], [255, 0, 0], [0, 0, 255]]);
    await dialog.getByRole("button", { name: "Fermer" }).click();
  } finally {
    await api(page, "look.stop", { id: look });
    await api(page, "look.delete", { id: look });
    await api(page, "venue.canvas.delete", { id: "test-edit", force: true });
    await api(page, "venue.fixture.delete", { id: fixture });
  }
  expect(errors).toEqual([]);
});

test("canvas editor: optional colour continuity previews the new cell and writes the same colour", async ({ page }) => {
  await login(page);
  await api(page, "venue.canvas.put", { canvas: editableCanvas, force: true });
  const id = "canvas-continuity";
  const steps = [["#ff0000", "#0000ff", "#00ff00", "#ffffff"]];
  await api(page, "look.put", { look: { id, name: "Dégradé", canvas: "test-edit", technique: { kind: "pas", steps } } });
  const getSteps = async () => ((await api(page, "look.get", { id })) as { technique: { steps: string[][] } }).technique.steps;
  try {
    const dialog = await openCanvasEditor(page);
    await dialog.getByRole("listbox").getByRole("option").nth(1).click();
    await dialog.getByText("Ajouter des projecteurs").click();
    const fixture = ((await api(page, "venue.fixture.list")) as { id: string; name: string }[]).find((f) => f.id === "bar-1")!.name;
    await dialog.locator(".canvas-add-list").getByLabel(fixture, { exact: true }).check();
    await dialog.getByLabel(`Têtes à ajouter pour ${fixture}`).selectOption("0");
    await dialog.getByLabel("Où", { exact: true }).selectOption("before");
    await dialog.getByRole("button", { name: "Ajouter (1)" }).click();
    const impact = dialog.getByRole("alertdialog", { name: "Des looks sont touchés" });
    const option = impact.getByRole("checkbox", { name: "Prolonger les couleurs dans les nouvelles cases" });
    const inserted = impact.locator(".mini-row").last().locator("span").nth(1);
    await expect(option).not.toBeChecked();
    await expect(inserted).toHaveClass("untouched");
    await option.check();
    await expect(inserted).toHaveAttribute("title", "#800080");
    await expect(inserted).toHaveCSS("background-color", "rgb(128, 0, 128)");
    await impact.screenshot({ path: "test-results/canvas-color-continuity-desktop.png" });
    await page.setViewportSize({ width: 375, height: 812 });
    await impact.scrollIntoViewIfNeeded();
    await expect(impact).toBeInViewport({ ratio: 0.9 });
    await impact.screenshot({ path: "test-results/canvas-color-continuity-phone.png" });
    await option.uncheck();
    await expect(inserted).toHaveClass("untouched");
    await option.check();
    await impact.getByRole("button", { name: "Adapter les pas", exact: true }).click();
    await expect(impact).toHaveCount(0);
    await expect.poll(getSteps).toEqual([["#ff0000", "#800080", "#0000ff", "#00ff00", "#ffffff"]]);
    await dialog.getByRole("button", { name: "Annuler", exact: true }).first().click();
    await expect.poll(getSteps).toEqual(steps);
    await dialog.getByRole("button", { name: "Fermer", exact: true }).click();
  } finally {
    await api(page, "look.delete", { id, force: true });
    await api(page, "venue.canvas.delete", { id: "test-edit", force: true });
  }
});

test("canvas editor: keyboard alone picks and moves; a drag moves; a look of exact steps is asked about, adapted, and undone with its steps", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.canvas.put", { canvas: editableCanvas, force: true });
  const steps = [["#ff0000", "#00ff00", "#0000ff", "#ffffff"]];
  await api(page, "look.put", { look: { id: "test-edit-look", name: "Pas exacts", canvas: "test-edit", technique: { kind: "pas", steps } } });
  const rows = async () => (((await api(page, "look.get", { id: "test-edit-look" })) as { technique: { steps: string[][] } }).technique.steps);
  try {
    const dialog = await openCanvasEditor(page);
    const cell = (i: number) => dialog.getByRole("listbox").getByRole("option").nth(i);
    // keyboard: focus the first square, go right, pick it, move it one later
    await cell(0).focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Space");
    await expect(cell(1)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Alt+ArrowRight");
    // the look would be shifted: the question names it, with its steps before and after
    const impact = dialog.getByRole("alertdialog", { name: "Des looks sont touchés" });
    await expect(impact).toContainText("Pas exacts");
    await expect(impact.locator(".mini-row")).toHaveCount(2);
    await impact.getByRole("button", { name: "Adapter les pas" }).click();
    await expect(impact).toHaveCount(0);
    expect(await canvasHeads(page)).toEqual(["bar-0:0", "bar-0:2", "bar-0:1", "bar-0:3"]);
    expect(await rows()).toEqual([["#ff0000", "#0000ff", "#00ff00", "#ffffff"]]); // each column followed its cell
    await expect(cell(2)).toHaveAttribute("aria-selected", "true"); // still picked where it went
    // undo: the canvas and the look's steps come back together
    await dialog.getByRole("button", { name: "Annuler" }).first().click();
    await expect.poll(() => canvasHeads(page)).toEqual(["bar-0:0", "bar-0:1", "bar-0:2", "bar-0:3"]);
    expect(await rows()).toEqual(steps);
    // a drag of the last square before the first (mouse, past 8 px): asked, then done anyway
    const from = (await cell(3).boundingBox())!;
    const to = (await cell(0).boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + 4, to.y + to.height / 2, { steps: 8 });
    await expect(dialog.locator(".canvas-gap")).toHaveCount(1);
    await page.mouse.up();
    await expect(impact).toBeVisible();
    await page.screenshot({ path: "test-results/canvas-editor-question.png", fullPage: true });
    await impact.getByRole("button", { name: "Le faire quand même" }).click();
    await expect.poll(() => canvasHeads(page)).toEqual(["bar-0:3", "bar-0:0", "bar-0:1", "bar-0:2"]);
    expect(await rows()).toEqual(steps); // forced: the steps stay as they were
    // cancelled: nothing moves
    await cell(0).click();
    await expect(dialog.getByRole("button", { name: "Déplacer d'une case vers le début" })).toBeDisabled(); // already the first
    await dialog.getByRole("button", { name: "Déplacer d'une case vers la fin" }).click();
    await impact.getByRole("button", { name: "Annuler" }).click();
    expect(await canvasHeads(page)).toEqual(["bar-0:3", "bar-0:0", "bar-0:1", "bar-0:2"]);
    await page.screenshot({ path: "test-results/canvas-editor-impact.png", fullPage: true });
    await dialog.getByRole("button", { name: "Fermer" }).click(); // closed before the canvas goes
  } finally {
    await api(page, "look.delete", { id: "test-edit-look", force: true });
    await api(page, "venue.canvas.delete", { id: "test-edit", force: true });
  }
  expect(errors.filter((e) => !e.includes("status of 400"))).toEqual([]); // the refusals that ask about the look come as a 400: the browser logs them
});

test("canvas editor: a drag let go away from the strip or ended by Escape moves nothing; a burst of keys loses no gesture", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.canvas.put", { canvas: editableCanvas, force: true });
  const start = ["bar-0:0", "bar-0:1", "bar-0:2", "bar-0:3"];
  try {
    const dialog = await openCanvasEditor(page);
    const cell = (i: number) => dialog.getByRole("listbox").getByRole("option").nth(i);
    const from = (await cell(3).boundingBox())!;
    const first = (await cell(0).boundingBox())!;
    const band = (await dialog.getByRole("listbox").boundingBox())!;
    const carry = async () => {
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(first.x + 4, first.y + first.height / 2, { steps: 8 });
      await expect(dialog.locator(".canvas-gap")).toHaveCount(1);
    };
    // let go well above the strip: the mark goes, nothing moves
    await carry();
    await page.mouse.move(first.x + 4, band.y - 80, { steps: 4 });
    await expect(dialog.locator(".canvas-gap")).toHaveCount(0);
    await page.mouse.up();
    await expect(dialog.getByRole("status").last()).toHaveText("Déplacement annulé.");
    expect(await canvasHeads(page)).toEqual(start);
    // Escape while carrying: nothing moves, and the square under the pointer is not picked by the release
    await carry();
    await page.keyboard.press("Escape");
    await expect(dialog.locator(".canvas-gap")).toHaveCount(0);
    await page.mouse.up();
    expect(await canvasHeads(page)).toEqual(start);
    await expect(dialog.locator("[aria-selected=true]")).toHaveCount(0);
    await expect(dialog).toBeVisible(); // Escape did not close the window either
    // three Alt+→ in a burst: three places, the focus following the square
    await cell(0).focus();
    await page.keyboard.press("Space");
    for (let k = 0; k < 3; k++) await page.keyboard.press("Alt+ArrowRight", { delay: 0 });
    await expect.poll(() => canvasHeads(page)).toEqual(["bar-0:1", "bar-0:2", "bar-0:3", "bar-0:0"]);
    await expect(cell(3)).toBeFocused();
    await expect(cell(3)).toHaveAttribute("aria-selected", "true");
    // a gesture made from a button leaves the focus on it, to press it again
    await dialog.getByRole("button", { name: "Déplacer d'une case vers le début" }).click();
    await expect.poll(() => canvasHeads(page)).toEqual(["bar-0:1", "bar-0:2", "bar-0:0", "bar-0:3"]);
    await expect(dialog.getByRole("button", { name: "Déplacer d'une case vers le début" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => canvasHeads(page)).toEqual(["bar-0:1", "bar-0:0", "bar-0:2", "bar-0:3"]);
    await page.keyboard.press("ControlOrMeta+z");
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => canvasHeads(page)).toEqual(["bar-0:1", "bar-0:2", "bar-0:3", "bar-0:0"]);
    // ⌘Z twice in a burst: two steps back, none lost
    await page.keyboard.press("ControlOrMeta+z", { delay: 0 });
    await page.keyboard.press("ControlOrMeta+z", { delay: 0 });
    await expect.poll(() => canvasHeads(page)).toEqual(["bar-0:1", "bar-0:0", "bar-0:2", "bar-0:3"]);
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(() => canvasHeads(page)).toEqual(start);
    await expect(dialog.getByRole("button", { name: "Annuler" }).first()).toBeDisabled();
    await dialog.getByRole("button", { name: "Rétablir" }).click();
    await expect.poll(() => canvasHeads(page)).toEqual(["bar-0:1", "bar-0:0", "bar-0:2", "bar-0:3"]);
    // every square picked: Delete sends nothing, and says why
    await cell(0).focus();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Delete");
    await expect(dialog.getByRole("status").last()).toContainText("garde au moins une case");
    expect((await canvasHeads(page)).length).toBe(4);
    // « move before… » then a touch on the destination: one move, as a tablet does it
    await cell(3).click();
    await dialog.getByRole("button", { name: "Déplacer avant…" }).click();
    await cell(0).click();
    await expect.poll(() => canvasHeads(page)).toEqual(["bar-0:3", "bar-0:1", "bar-0:0", "bar-0:2"]);
    await dialog.getByRole("button", { name: "Fermer" }).click();
  } finally {
    await api(page, "venue.canvas.delete", { id: "test-edit", force: true });
  }
  expect(errors).toEqual([]);
});

test("canvas editor: a canvas deleted elsewhere is said gone and never comes back by an undo; one changed elsewhere empties the undo", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.canvas.put", { canvas: editableCanvas, force: true });
  try {
    const dialog = await openCanvasEditor(page);
    const cell = (i: number) => dialog.getByRole("listbox").getByRole("option").nth(i);
    const undo = dialog.getByRole("button", { name: "Annuler" }).first();
    await cell(0).click();
    await page.keyboard.press("Delete");
    await expect(dialog.getByRole("listbox").getByRole("option")).toHaveCount(3);
    await expect(undo).toBeEnabled();
    // changed elsewhere (another device, the AI): what this window would undo is no longer the canvas
    await api(page, "venue.canvas.edit", { id: "test-edit", ops: [{ op: "set", notes: "ailleurs" }] });
    await expect(undo).toBeDisabled();
    await cell(0).click();
    await page.keyboard.press("Delete");
    await expect(dialog.getByRole("listbox").getByRole("option")).toHaveCount(2);
    await expect(undo).toBeEnabled();
    // deleted elsewhere, then ⌘Z here
    await api(page, "venue.canvas.delete", { id: "test-edit", force: true });
    await expect(dialog.getByText("Ce canevas n'existe plus.")).toBeVisible();
    await page.keyboard.press("ControlOrMeta+z");
    await page.waitForTimeout(300);
    expect(((await api(page, "venue.canvas.list")) as { id: string }[]).some((c) => c.id === "test-edit")).toBe(false);
    await dialog.getByRole("button", { name: "Fermer" }).click();
  } finally {
    await api(page, "venue.canvas.delete", { id: "test-edit", force: true }).catch(() => undefined);
  }
  expect(errors.filter((e) => !e.includes("status of 422"))).toEqual([]); // the read of a canvas that is gone is refused: the browser logs it
});

test("canvas editor: a mirrored mask cannot follow its squares; adapting the others then forcing it keeps them adapted", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.canvas.put", { canvas: editableCanvas, force: true });
  await api(page, "look.put", { look: { id: "test-edit-look", name: "Pas exacts", canvas: "test-edit", technique: { kind: "pas", steps: [["#ff0000", "#00ff00", "#0000ff", "#ffffff"]] } } });
  await api(page, "look.put", { look: { id: "test-edit-mirror", name: "Masque miroir", canvas: "test-edit", mirror: true, technique: { kind: "masques", colors: ["#ff0000", "#0000ff"], block: 1, masks: ["#-"] } } });
  try {
    const dialog = await openCanvasEditor(page);
    await dialog.getByRole("listbox").getByRole("option").nth(1).click();
    await dialog.getByRole("button", { name: "Déplacer d'une case vers la fin" }).click();
    const impact = dialog.getByRole("alertdialog", { name: "Des looks sont touchés" });
    await expect(impact).toContainText("Masque miroir");
    await impact.getByRole("button", { name: "Adapter les pas" }).click();
    // asked again for the mask alone: nothing left to adapt, only to do it anyway
    await expect(impact).toContainText("Ne peuvent pas suivre leurs cases");
    await expect(impact.getByRole("button", { name: "Adapter les pas" })).toHaveCount(0);
    await expect(impact.locator(".mini-row")).toHaveCount(0);
    await impact.getByRole("button", { name: "Le faire quand même" }).click();
    await expect.poll(() => canvasHeads(page)).toEqual(["bar-0:0", "bar-0:2", "bar-0:1", "bar-0:3"]);
    // the look that could follow did: forcing the mask did not shift it
    expect(((await api(page, "look.get", { id: "test-edit-look" })) as { technique: { steps: string[][] } }).technique.steps).toEqual([["#ff0000", "#0000ff", "#00ff00", "#ffffff"]]);
    await dialog.getByRole("button", { name: "Fermer" }).click();
  } finally {
    await api(page, "look.delete", { id: "test-edit-look", force: true });
    await api(page, "look.delete", { id: "test-edit-mirror", force: true });
    await api(page, "venue.canvas.delete", { id: "test-edit", force: true });
  }
  expect(errors.filter((e) => !e.includes("status of 400"))).toEqual([]);
});

test("canvas editor on a phone: the question about the looks shows on screen, takes the focus, and Escape cancels it", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await api(page, "venue.canvas.put", { canvas: editableCanvas, force: true });
  await api(page, "look.put", { look: { id: "test-edit-look", name: "Pas exacts", canvas: "test-edit", technique: { kind: "pas", steps: [["#ff0000", "#00ff00", "#0000ff", "#ffffff"]] } } });
  try {
    const dialog = await openCanvasEditor(page);
    const cell = (i: number) => dialog.getByRole("listbox").getByRole("option").nth(i);
    await cell(1).click();
    await dialog.getByRole("button", { name: "Déplacer d'une case vers la fin" }).click();
    const impact = dialog.getByRole("alertdialog", { name: "Des looks sont touchés" });
    await expect(impact).toBeInViewport({ ratio: 0.9 });
    await expect(impact).toContainText("Pas exacts : 1 pas, chaque colonne suit sa case"); // said in words, not only drawn
    await expect(impact).toBeFocused(); // on the question, not on a button a key still on its way would press
    // Tab from the question itself goes on into its answers, not back to the top of the editor
    await page.keyboard.press("Tab");
    await expect(impact.getByLabel(/Adapter aussi les pas aux gestes suivants/)).toBeFocused(); // its first answer, not the top of the editor
    await page.keyboard.press("Shift+Tab");
    await impact.focus(); // the state the editor leaves it in
    await expect(dialog.getByRole("button", { name: "Dupliquer" })).toBeDisabled(); // the gestures wait for the answer
    const [panel, preview] = [(await impact.boundingBox())!, (await impact.locator(".steps-compare").boundingBox())!];
    expect(panel.x + panel.width).toBeLessThanOrEqual(390);
    expect(preview.x + preview.width).toBeLessThanOrEqual(panel.x + panel.width);
    // a gesture meanwhile is held back and said, not lost in silence
    await page.keyboard.press("Escape");
    await expect(impact).toHaveCount(0);
    await expect(dialog).toBeVisible();
    expect(await canvasHeads(page)).toEqual(["bar-0:0", "bar-0:1", "bar-0:2", "bar-0:3"]);
    // adapted once « for the next gestures too »: the next move asks nothing
    await dialog.getByRole("button", { name: "Déplacer d'une case vers la fin" }).click();
    await impact.getByLabel(/Adapter aussi les pas aux gestes suivants/).check();
    await impact.getByRole("button", { name: "Adapter les pas" }).click();
    await expect.poll(() => canvasHeads(page)).toEqual(["bar-0:0", "bar-0:2", "bar-0:1", "bar-0:3"]);
    await dialog.getByRole("button", { name: "Déplacer d'une case vers la fin" }).click();
    await expect.poll(() => canvasHeads(page)).toEqual(["bar-0:0", "bar-0:2", "bar-0:3", "bar-0:1"]);
    await expect(impact).toHaveCount(0);
    expect(((await api(page, "look.get", { id: "test-edit-look" })) as { technique: { steps: string[][] } }).technique.steps).toEqual([["#ff0000", "#0000ff", "#ffffff", "#00ff00"]]);
    // undo: the canvas and the steps go back in one write
    await dialog.getByRole("button", { name: "Annuler" }).first().click();
    await expect.poll(() => canvasHeads(page)).toEqual(["bar-0:0", "bar-0:2", "bar-0:1", "bar-0:3"]);
    expect(((await api(page, "look.get", { id: "test-edit-look" })) as { technique: { steps: string[][] } }).technique.steps).toEqual([["#ff0000", "#0000ff", "#00ff00", "#ffffff"]]);
    await page.screenshot({ path: "test-results/canvas-editor-phone.png" });
    await dialog.getByRole("button", { name: "Fermer" }).click();
  } finally {
    await api(page, "look.delete", { id: "test-edit-look", force: true });
    await api(page, "venue.canvas.delete", { id: "test-edit", force: true });
  }
  expect(errors.filter((e) => !e.includes("status of 400"))).toEqual([]);
});

test("show page: between buttons, the last one started covers, or the highest value", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Show", true);
  const merge = page.getByLabel("Entre les boutons");
  await expect(merge).toHaveValue("last"); // as before, by default
  await merge.selectOption("highest");
  await expect.poll(async () => ((await api(page, "show.settings")) as { looksMerge: string }).looksMerge).toBe("highest");
  await merge.selectOption("last"); // back for the other tests
  await expect.poll(async () => ((await api(page, "show.settings")) as { looksMerge: string }).looksMerge).toBe("last");
  expect(errors).toEqual([]);
});

test("show page: a long list of looks is searched and filtered by its QLC+ folder", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  const extra = Array.from({ length: 6 }, (_, i) => ({
    id: `long-${i}`,
    name: `Long ${i}`,
    canvas,
    technique: { kind: "plat", color: "#ff0000" },
    timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 },
    tags: [i < 2 ? "dossier:Machines" : "dossier:Chants"],
  }));
  for (const look of extra) await api(page, "look.put", { look });
  try {
    await openPage(page, "Show", true);
    await expect(page.getByRole("heading", { name: /Looks \(11\)/ })).toBeVisible();
    await page.getByLabel("Dossier").selectOption("Machines");
    await expect(page.getByRole("heading", { name: /Looks \(2 \/ 11\)/ })).toBeVisible();
    await page.getByLabel("Dossier").selectOption("");
    await page.getByRole("searchbox", { name: "Chercher un look" }).fill("long 5");
    await expect(page.locator("button.look", { hasText: "Long 5" })).toBeVisible();
    await expect(page.getByRole("heading", { name: /Looks \(1 \/ 11\)/ })).toBeVisible();
  } finally {
    for (const look of extra) await api(page, "look.delete", { id: look.id, force: true });
  }
  expect(errors).toEqual([]);
});

test("show page: looks group by folder, unfolded, and folding hides only its group", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  const extra = [
    folderLook("grp-mac-0", "Méca 0", ["dossier:Machines"], canvas),
    folderLook("grp-mac-1", "Méca 1", ["dossier:Machines"], canvas),
    folderLook("grp-mac-2", "Méca 2", ["dossier:Machines"], canvas),
    folderLook("grp-chant-0", "Oratoire 0", ["dossier:Chants"], canvas),
    folderLook("grp-chant-1", "Oratoire 1", ["dossier:Chants"], canvas),
  ];
  for (const l of extra) await api(page, "look.put", { look: l });
  try {
    await openPage(page, "Show", true);
    // one header per folder, sorted, « sans dossier » last, every group unfolded
    await expect(page.locator("tr.group-row button")).toHaveText(["▾ Chants (2)", "▾ Machines (3)", "▾ Sans dossier (5)"]);
    await expect(page.locator("button.look", { hasText: "Méca 2" })).toBeVisible();
    // folding one header hides only its own rows
    await page.locator("tr.group-row button", { hasText: "Machines (3)" }).click();
    await expect(page.locator("button.look", { hasText: "Méca 2" })).toBeHidden();
    await expect(page.locator("button.look", { hasText: "Oratoire 1" })).toBeVisible();
    await expect(page.locator("tr.group-row button", { hasText: "▸ Machines (3)" })).toBeVisible();
    await page.locator("tr.group-row button", { hasText: "Machines (3)" }).click();
    await expect(page.locator("button.look", { hasText: "Méca 2" })).toBeVisible();
    // the folder filter composes with the groups: only its group keeps rows, empty groups never render
    await page.getByLabel("Dossier").selectOption("Chants");
    await expect(page.locator("tr.group-row")).toHaveCount(1);
    await expect(page.locator("tr.group-row button", { hasText: "Chants (2)" })).toBeVisible();
    await expect(page.locator("button.look", { hasText: "Méca 0" })).toBeHidden();
    await page.getByLabel("Dossier").selectOption("");
    // the search as well: one matching row, one group, no phantom header for an empty one
    await page.getByRole("searchbox", { name: "Chercher un look" }).fill("méca 1");
    await expect(page.locator("tr.group-row")).toHaveCount(1);
    await expect(page.locator("tr.group-row button", { hasText: "Machines (1)" })).toBeVisible();
  } finally {
    for (const l of extra) await api(page, "look.delete", { id: l.id, force: true });
  }
  expect(errors).toEqual([]);
});

test("show page: a right-click moves a look to another folder", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  const extra = [
    folderLook("men-mac-0", "Méca 0", ["dossier:Machines"], canvas),
    folderLook("men-mac-1", "Méca 1", ["dossier:Machines"], canvas),
    folderLook("men-chant-0", "Oratoire 0", ["dossier:Chants"], canvas),
  ];
  for (const l of extra) await api(page, "look.put", { look: l });
  try {
    await openPage(page, "Show", true);
    await page.locator("button.look", { hasText: "Méca 0" }).click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Look", exact: true });
    await expect(menu).toBeVisible();
    // the menu stays open, like the other actions, and the select follows the moved look
    await menu.getByRole("combobox", { name: "Dossier" }).selectOption("Chants");
    await expect(menu.getByRole("combobox", { name: "Dossier" })).toHaveValue("Chants");
    await expect.poll(async () => ((await api(page, "look.get", { id: "men-mac-0" })) as { tags: string[] }).tags).toEqual(["dossier:Chants"]);
    await page.keyboard.press("Escape");
    await expect(page.locator("tr.group-row button", { hasText: "Machines (1)" })).toBeVisible();
    await expect(page.locator("tr.group-row button", { hasText: "Chants (2)" })).toBeVisible();
    // the folder tag is not repeated on the row: the header shows it
    await expect(page.locator("tr", { hasText: "Méca 0" }).locator("td small")).not.toContainText("dossier");
  } finally {
    for (const l of extra) await api(page, "look.delete", { id: l.id, force: true });
  }
  expect(errors).toEqual([]);
});

test("show page: the editor's folder field survives the tags field, and creates a folder", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  await api(page, "look.put", { look: folderLook("edn-solo", "Soliste", ["dossier:Machines"], canvas) });
  try {
    await openPage(page, "Show", true);
    await page.getByLabel("Modifier Soliste").click();
    const dialog = page.getByRole("dialog", { name: "Soliste" });
    const folderField = dialog.getByLabel("Dossier", { exact: true });
    await expect(folderField).toHaveValue("Machines");
    await expect(folderField).toHaveAttribute("list", "look-folder-suggestions");
    // the folder can be picked from the known ones (nested paths included), and typing follows both ways
    const chooser = dialog.getByLabel("Choisir un dossier");
    await expect(chooser).toHaveValue("Machines");
    await folderField.fill("Rigging"); // a folder is created by typing it
    await expect(chooser).toHaveValue("Rigging");
    // typing tags and blurring must not erase the folder typed just before
    await dialog.getByLabel("tags").fill("libre");
    await dialog.getByLabel("tags").press("Tab");
    await dialog.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.locator("tr.group-row button", { hasText: "Rigging (1)" })).toBeVisible();
    // the free tags are kept, the folder tag is not repeated on the row
    await expect(page.locator("tr", { hasText: "Soliste" }).locator("td small")).toContainText("libre");
    await expect(page.locator("tr", { hasText: "Soliste" }).locator("td small")).not.toContainText("dossier");
    const saved = ((await api(page, "look.get", { id: "edn-solo" })) as { tags: string[] }).tags;
    expect(saved.filter((g) => g.startsWith("dossier:"))).toEqual(["dossier:Rigging"]);
    expect(saved).toContain("libre");
  } finally {
    await api(page, "look.delete", { id: "edn-solo", force: true });
  }
  expect(errors).toEqual([]);
});

test("show page: an empty or doubled folder tag counts for nothing, the first folder wins", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  const extra = [
    folderLook("dbl-a", "Double A", ["dossier:", "dossier:Machines", "dossier:Machines"], canvas),
    folderLook("dbl-b", "Double B", ["dossier:Chants", "dossier:Machines"], canvas),
    folderLook("dbl-mac-0", "Méca 0", ["dossier:Machines"], canvas),
    folderLook("dbl-mac-1", "Méca 1", ["dossier:Machines"], canvas),
  ];
  for (const l of extra) await api(page, "look.put", { look: l });
  try {
    await openPage(page, "Show", true);
    // the empty tag makes no group and no option; deduped, sorted, « sans dossier » last
    await expect(page.locator("tr.group-row button")).toHaveText(["▾ Chants (1)", "▾ Machines (3)", "▾ Sans dossier (5)"]);
    const folders = await page.getByLabel("Dossier").locator("option").evaluateAll((os) => os.map((o) => (o as unknown as { value: string }).value));
    expect(folders).toEqual(["", "Chants", "Machines"]);
    // a double-folder look stands once, under its first folder
    await page.locator("tr.group-row button", { hasText: "Chants (1)" }).click();
    await expect(page.locator("button.look", { hasText: "Double B" })).toBeHidden();
    await page.locator("tr.group-row button", { hasText: "Chants (1)" }).click();
    await expect(page.locator("button.look", { hasText: "Double B" })).toBeVisible();
    // the filter follows the first folder too: « Machines » does not surface « Double B »
    await page.getByLabel("Dossier").selectOption("Machines");
    await expect(page.getByRole("heading", { name: /Looks \(3 \/ 9\)/ })).toBeVisible();
    await expect(page.locator("button.look", { hasText: "Double B" })).toBeHidden();
    await page.getByLabel("Dossier").selectOption("");
    // the first pass of the menu rewrites those tags to a single dossier tag
    await page.locator("button.look", { hasText: "Double A" }).click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Look", exact: true });
    await menu.getByRole("combobox", { name: "Dossier" }).selectOption("Chants");
    await expect.poll(async () => ((await api(page, "look.get", { id: "dbl-a" })) as { tags: string[] }).tags).toEqual(["dossier:Chants"]);
    await page.keyboard.press("Escape");
  } finally {
    for (const l of extra) await api(page, "look.delete", { id: l.id, force: true });
  }
  expect(errors).toEqual([]);
});

test("show page: picked looks drag together onto a folder header", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  const extra = [
    folderLook("drag-a", "Trapeze 0", ["dossier:Rigging"], canvas),
    folderLook("drag-b", "Trapeze 1", ["dossier:Rigging"], canvas),
  ];
  for (const l of extra) await api(page, "look.put", { look: l });
  try {
    await openPage(page, "Show", true);
    // ⌘/Ctrl picks two looks of the same folder (a click without modifiers launches and selects nothing)
    await page.locator("button.look", { hasText: "Trapeze 0" }).click({ modifiers: ["ControlOrMeta"] });
    await page.locator("button.look", { hasText: "Trapeze 1" }).click({ modifiers: ["ControlOrMeta"] });
    // dragged together onto the « sans dossier » header right below (the drop target must be on screen: elementFromPoint knows the viewport only)
    const source = page.locator("button.look", { hasText: "Trapeze 1" });
    const header = page.locator('tr.group-row[data-folder=""]');
    await header.scrollIntoViewIfNeeded();
    const from = (await source.boundingBox())!;
    const to = (await header.boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
    // the ghost label follows the pointer: counted when several looks are carried
    await expect(page.locator(".drag-ghost")).toContainText("2 looks");
    await expect(header).toHaveClass(/drop/);
    await page.mouse.up();
    await expect.poll(async () => folderTags(((await api(page, "look.get", { id: "drag-a" })) as { tags: string[] }).tags)).toEqual([]);
    await expect.poll(async () => folderTags(((await api(page, "look.get", { id: "drag-b" })) as { tags: string[] }).tags)).toEqual([]);
    // the last folder empty, the table is flat again: not one group row
    await expect(page.locator("tr.group-row")).toHaveCount(0);
    await expect(page.locator("button.look", { hasText: "Trapeze 1" })).toBeVisible();
  } finally {
    for (const l of extra) await api(page, "look.delete", { id: l.id, force: true });
  }
  expect(errors).toEqual([]);
});

test("show page: a look's menu creates a folder and goes straight into it", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  await api(page, "look.put", { look: folderLook("new-mc", "Méca 0", ["dossier:Machines"], canvas) });
  try {
    await openPage(page, "Show", true);
    await page.locator("button.look", { hasText: "Méca 0" }).click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Look", exact: true });
    await menu.getByRole("textbox", { name: "Nouveau dossier…" }).fill("Véranda");
    await menu.screenshot({ path: "test-results/folder-menu.png" });
    await menu.getByRole("button", { name: "Nouveau dossier…" }).click();
    await expect(menu.getByRole("textbox", { name: "Nouveau dossier…" })).toHaveValue(""); // the field clears
    await expect.poll(async () => ((await api(page, "look.get", { id: "new-mc" })) as { tags: string[] }).tags).toEqual(["dossier:Véranda"]);
    await expect(page.locator("tr.group-row button", { hasText: "Véranda (1)" })).toBeVisible();
    await page.keyboard.press("Escape");
  } finally {
    await api(page, "look.delete", { id: "new-mc", force: true });
  }
  expect(errors).toEqual([]);
});

test("show page: the looks bar creates a folder, empty or from the picked looks", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  const extra = [folderLook("bar-a", "Trapeze 0", [], canvas), folderLook("bar-b", "Trapeze 1", [], canvas)];
  for (const l of extra) await api(page, "look.put", { look: l });
  try {
    await openPage(page, "Show", true);
    // the ✔ stays disabled while the name is empty
    await page.getByRole("button", { name: "📁 Nouveau dossier…" }).click();
    const bar = page.locator(".folder-create");
    await expect(bar.getByRole("button", { name: "Enregistrer", exact: true })).toBeDisabled();
    // bare-handed, a validation names the folder: it is born empty and its header waits for drops
    await bar.getByRole("combobox", { name: "Nouveau dossier…" }).fill("Génie");
    await bar.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(bar).toBeHidden();
    await expect(page.locator("tr.group-row button", { hasText: "Génie (0)" })).toBeVisible();
    // picked looks follow: the hint counts them, one validation files them in
    await page.getByRole("button", { name: "📁 Nouveau dossier…" }).click();
    await expect(bar).toBeVisible();
    await page.locator("button.look", { hasText: "Trapeze 0" }).click({ modifiers: ["ControlOrMeta"] });
    await page.locator("button.look", { hasText: "Trapeze 1" }).click({ modifiers: ["ControlOrMeta"] });
    await expect(bar).toContainText("2 look(s)");
    await bar.getByRole("combobox", { name: "Nouveau dossier…" }).fill("Trappe");
    await bar.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(bar).toBeHidden();
    await expect.poll(async () => folderTags(((await api(page, "look.get", { id: "bar-a" })) as { tags: string[] }).tags)).toEqual(["dossier:Trappe"]);
    await expect.poll(async () => folderTags(((await api(page, "look.get", { id: "bar-b" })) as { tags: string[] }).tags)).toEqual(["dossier:Trappe"]);
    await expect(page.locator("tr.group-row button", { hasText: "Trappe (2)" })).toBeVisible();
  } finally {
    for (const l of extra) await api(page, "look.delete", { id: l.id, force: true });
    await api(page, "show.folder.delete", { folder: "Génie", force: true });
  }
  expect(errors).toEqual([]);
});

test("show page: Ctrl+click on a mac selects instead of opening the menu", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  await api(page, "look.put", { look: folderLook("mctrl", "Orchidée", [], canvas) });
  try {
    await openPage(page, "Show", true);
    // Ctrl+click is a right-click for the browser: here it selects, like ⌘ does
    await page.locator("button.look", { hasText: "Orchidée" }).click({ modifiers: ["Control"] });
    await expect(page.getByRole("dialog")).toHaveCount(0); // no look menu opened
    await expect(page.locator("tr", { hasText: "Orchidée" })).toHaveClass(/selected/);
    // a true right-click still opens the look's menu
    await page.locator("button.look", { hasText: "Orchidée" }).click({ button: "right" });
    await expect(page.getByRole("dialog", { name: "Look", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
  } finally {
    await api(page, "look.delete", { id: "mctrl", force: true });
  }
  expect(errors).toEqual([]);
});

test("show page: folders nest by path, from the menu and by dragging a header onto another", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  const extra = [folderLook("nest-a", "Trapeze 0", ["dossier:Nid"], canvas), folderLook("nest-b", "Mousse", [], canvas)];
  for (const l of extra) await api(page, "look.put", { look: l });
  await api(page, "show.folder.create", { folder: "Bois" });
  try {
    await openPage(page, "Show", true);
    // a sub-folder is created from the header's menu, with the parent's name ready before the last segment
    await page.locator("tr.group-row[data-folder=Nid]").click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Dossier", exact: true });
    await menu.getByRole("button", { name: "➕ Sous-dossier" }).click();
    const field = menu.getByRole("textbox", { name: "➕ Sous-dossier" });
    await expect(field).toHaveValue("Nid/");
    await field.fill("Nid/Oeuf");
    await field.press("Enter");
    await expect(menu).toBeHidden();
    await expect.poll(async () => ((await api(page, "show.settings")) as { folders: string[] }).folders).toContain("Nid/Oeuf");
    await expect(page.locator("tr.group-row button", { hasText: "Oeuf (0)" })).toBeVisible();
    // a look dropped on the sub-header takes the whole path, and the parent counts its subtree
    const source = page.locator("button.look", { hasText: "Trapeze 0" });
    const target = page.locator('tr.group-row[data-folder="Nid/Oeuf"]');
    const from = (await source.boundingBox())!;
    const to = (await target.boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
    await expect(target).toHaveClass(/drop/);
    await page.mouse.up();
    await expect.poll(async () => folderTags(((await api(page, "look.get", { id: "nest-a" })) as { tags: string[] }).tags)).toEqual(["dossier:Nid/Oeuf"]);
    // the row says where it stands without a label: the member tint marks what the folder holds
    await expect(page.locator("tr", { hasText: "Trapeze 0" })).toHaveClass(/member/);
    await expect(page.locator("tr.group-row button", { hasText: "Nid (1)" })).toBeVisible();
    await page.screenshot({ path: "test-results/folder-tree.png" }); // the tree look, to review
    await expect(page.locator("tr.group-row button", { hasText: "Oeuf (1)" })).toBeVisible();
    // folding the parent folds its whole branch
    await page.locator("tr.group-row button", { hasText: "Nid (1)" }).click();
    await expect(page.locator("button.look", { hasText: "Trapeze 0" })).toBeHidden();
    await expect(page.locator("tr.group-row button", { hasText: "Oeuf (1)" })).toBeHidden();
    await page.locator("tr.group-row button", { hasText: "Nid (1)" }).click();
    // a folder header dragged onto another nests it, looks along
    const carried = page.locator('tr.group-row[data-folder="Nid/Oeuf"]');
    const home = page.locator("tr.group-row[data-folder=Bois]");
    const from2 = (await carried.boundingBox())!;
    const to2 = (await home.boundingBox())!;
    await page.mouse.move(from2.x + from2.width / 2, from2.y + from2.height / 2);
    await page.mouse.down();
    await page.mouse.move(to2.x + to2.width / 2, to2.y + to2.height / 2, { steps: 8 });
    await expect(home).toHaveClass(/drop/);
    await page.mouse.up();
    await expect.poll(async () => folderTags(((await api(page, "look.get", { id: "nest-a" })) as { tags: string[] }).tags)).toEqual(["dossier:Bois/Oeuf"]);
    await expect(page.locator("tr.group-row button", { hasText: "Bois (1)" })).toBeVisible();
    await expect(page.locator("tr.group-row[data-folder=Nid]")).toHaveCount(0); // the emptied parent was not named: it vanishes
    // a look dropped on another look files into that look's folder, the row lighting as its target
    // (hover() brings the pointer on each side itself: bounding boxes go stale under every scroll)
    const bare = page.locator("button.look", { hasText: "Mousse" });
    const member = page.locator("tr[data-look=nest-a]");
    await bare.hover();
    await page.mouse.down();
    await member.hover();
    await expect(member).toHaveClass(/drop-row/);
    await page.mouse.up();
    await expect.poll(async () => folderTags(((await api(page, "look.get", { id: "nest-b" })) as { tags: string[] }).tags)).toEqual(["dossier:Bois/Oeuf"]);
  } finally {
    for (const l of extra) await api(page, "look.delete", { id: l.id, force: true });
    for (const f of ["Bois", "Nid"]) await api(page, "show.folder.delete", { folder: f, force: true });
  }
  expect(errors).toEqual([]);
});

test("show page: a folder header is renamed or disbanded from its menu", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  const extra = [folderLook("head-a", "Méca 0", ["dossier:Machines"], canvas), folderLook("head-b", "Méca 1", ["dossier:Machines"], canvas)];
  for (const l of extra) await api(page, "look.put", { look: l });
  try {
    await openPage(page, "Show", true);
    const menu = page.getByRole("dialog", { name: "Dossier", exact: true });
    // rename: the tag is rewritten on every look of the folder
    await page.locator("tr.group-row[data-folder=Machines]").click({ button: "right" });
    await menu.getByRole("button", { name: "Renommer" }).click();
    const field = menu.getByRole("textbox", { name: "Renommer" });
    await expect(field).toHaveValue("Machines");
    await field.fill("Atelier");
    await field.press("Enter");
    await expect(menu).toBeHidden();
    await expect.poll(async () => folderTags(((await api(page, "look.get", { id: "head-b" })) as { tags: string[] }).tags)).toEqual(["dossier:Atelier"]);
    // disband: its looks go back « sans dossier », confirmed like a delete
    await page.locator("tr.group-row[data-folder=Atelier]").click({ button: "right" });
    onceDialog(page, (d) => void d.accept());
    await menu.getByRole("button", { name: "Dissoudre" }).click();
    await expect(menu).toBeHidden();
    await expect.poll(async () => folderTags(((await api(page, "look.get", { id: "head-a" })) as { tags: string[] }).tags)).toEqual([]);
    // the last folder gone, the table is flat again: not one group row
    await expect(page.locator("tr.group-row")).toHaveCount(0);
    await expect(page.locator("button.look", { hasText: "Méca 1" })).toBeVisible();
  } finally {
    for (const l of extra) await api(page, "look.delete", { id: l.id, force: true });
  }
  expect(errors).toEqual([]);
});

test("show page: a parent folder with no look of its own still has its menu", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  const deep = folderLook("deep-a", "Profond", ["dossier:Haut/Bas"], canvas);
  await api(page, "look.put", { look: deep });
  try {
    await openPage(page, "Show", true);
    const menu = page.getByRole("dialog", { name: "Dossier", exact: true });
    // « Haut » only exists as the parent of « Haut/Bas »: its header opens the menu all the same
    await page.locator("tr.group-row[data-folder=Haut]").click({ button: "right" });
    await menu.getByRole("button", { name: "Renommer" }).click();
    const field = menu.getByRole("textbox", { name: "Renommer" });
    await field.fill("Sommet");
    await field.press("Enter");
    await expect(menu).toBeHidden();
    await expect.poll(async () => folderTags(((await api(page, "look.get", { id: "deep-a" })) as { tags: string[] }).tags)).toEqual(["dossier:Sommet/Bas"]);
  } finally {
    await api(page, "look.delete", { id: deep.id, force: true });
  }
  expect(errors).toEqual([]);
});

test("show page: a deleted look comes back from « Récemment supprimés »", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  await api(page, "look.put", { look: { id: "ephemere", name: "Éphémère", canvas, technique: { kind: "plat", color: "#00ff00" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 } } });
  await api(page, "look.delete", { id: "ephemere" });
  await openPage(page, "Show", true);
  await expect(page.locator("button.look", { hasText: "Éphémère" })).toHaveCount(0);
  const bin = page.locator("details.recently-deleted");
  await bin.locator("summary").click();
  onceDialog(page, (d) => void d.accept());
  await bin.locator("li", { hasText: "Éphémère" }).getByRole("button", { name: "Restaurer" }).click();
  await expect(page.locator("button.look", { hasText: "Éphémère" })).toBeVisible();
  await expect(bin.locator("li", { hasText: "Éphémère" })).toHaveCount(0);
  await api(page, "look.delete", { id: "ephemere", force: true });
  expect(errors).toEqual([]);
});

test("settings: recent activity says who did what, from where, a dragged fader on one line", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page); // the régisseur
  await page.locator("button.look", { hasText: "hole" }).first().click();
  for (const level of [0.2, 0.4, 0.6]) await api(page, "group.level", { id: "master", level });
  await api(page, "group.level", { id: "master", level: 1 });
  await openPage(page, "Réglages");
  const log = page.locator("table.activity");
  await expect(log.locator("tr", { hasText: "Niveau de groupe" }).first()).toContainText("×4");
  await expect(log.locator("tr", { hasText: "Lancer un look" }).first()).toContainText("Régisseur");
  await expect(log.locator("tr", { hasText: "Lancer un look" }).first()).toContainText("hole");
  // filters: only what came from the server itself (the test show's setup), then back to everything
  await page.getByLabel("D'où").selectOption({ label: "serveur" });
  await expect(log.locator("tr", { hasText: "Lancer un look" })).toHaveCount(0);
  await expect(log.locator("tr").first()).toContainText("serveur");
  await page.getByLabel("D'où").selectOption("");
  await page.getByLabel("Qui").selectOption("Régisseur");
  await expect(log.locator("tr", { hasText: "Lancer un look" }).first()).toBeVisible();
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("settings: a change is undone from its line in the recent activity, after saying what came since", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const look = (await api(page, "look.get", { id: "masks" })) as { name: string };
  await api(page, "look.put", { look: { ...look, name: "Masques bleus" } });
  await openPage(page, "Réglages");
  const line = page.locator("table.activity tr", { hasText: "masks" }).filter({ has: page.getByRole("button", { name: /Annuler cette modification/ }) }).first();
  await expect(line).toBeVisible();
  await expect(page.locator("table.activity tr", { hasText: "Niveau de groupe" }).getByRole("button", { name: /Annuler/ })).toHaveCount(0); // a level is state
  let asked = "";
  onceDialog(page, (d) => ((asked = d.message()), void d.accept()));
  await line.getByRole("button", { name: /Annuler cette modification/ }).click();
  await expect.poll(async () => ((await api(page, "look.get", { id: "masks" })) as { name: string }).name).toBe(look.name);
  expect(asked).toContain("« masks »");
  expect(errors).toEqual([]);
});

test("settings: who is online, this page included", async ({ page, browser }) => {
  const errors = watchErrors(page);
  const other = await browser.newContext({ locale: "fr-FR" });
  const tablet = await other.newPage();
  await login(tablet, "5678"); // a volunteer on a tablet
  await login(page, "9999");
  await openPage(page, "Réglages");
  const online = page.locator("ul.online");
  await expect(online.locator("li", { hasText: "Bénévole" })).toBeVisible();
  await expect(online.locator("li", { hasText: "cette page" })).toContainText("Administrateur");
  await other.close();
  await expect(online.locator("li", { hasText: "Bénévole" })).toHaveCount(0, { timeout: 10_000 }); // gone with its page
  expect(errors).toEqual([]);
});

test("midi page: mappings in number order, and a search past a handful", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const numbers = [30, 3, 100, 29, 5, 12, 4];
  for (const n of numbers) await api(page, "midi.mapping.put", { mapping: { id: `sort-${n}`, label: `Tri ${n}`, input: { type: "note", channel: 9, number: n }, on: { command: "look.go", args: { id: "hole" } } } });
  await api(page, "midi.mapping.put", { mapping: { id: "sort-bend", label: "Molette basse", input: { type: "pitchbend", channel: 9, number: 0 }, threshold: 64, on: { command: "look.go", args: { id: "hole" } } } });
  try {
    await openPage(page, "MIDI");
    const rows = page.locator("tr", { hasText: "Tri " });
    await expect(rows).toHaveCount(numbers.length);
    expect(await rows.locator("td:nth-child(3)").allTextContents()).toEqual(["Tri 3", "Tri 4", "Tri 5", "Tri 12", "Tri 29", "Tri 30", "Tri 100"]);
    await page.getByRole("searchbox", { name: /Chercher/ }).fill("note 29");
    await expect(rows).toHaveCount(1);
    await expect(page.getByRole("heading", { name: /Mappings \(1 \/ \d+\)/ })).toBeVisible();
    // a wheel is found as it reads: « pitch bend »
    await page.getByRole("searchbox", { name: /Chercher/ }).fill("pitch bend");
    await expect(page.locator("tr", { hasText: "Molette basse" })).toHaveCount(1);
  } finally {
    await api(page, "midi.mapping.delete", { id: "sort-bend" });
    for (const n of numbers) await api(page, "midi.mapping.delete", { id: `sort-${n}` });
  }
  expect(errors).toEqual([]);
});

test("a proposal is read on the Show page, applied at once, then taken back", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const look = (await api(page, "look.get", { id: "masks" })) as { name: string };
  const made = (await api(page, "show.propose", { title: "Renommer masks", changes: [{ command: "look.put", args: { look: { ...look, name: "Masques IA" } } }] })) as { id: string };
  await openPage(page, "Show", true);
  const card = page.locator(".proposal", { hasText: "Renommer masks" });
  await expect(card).toContainText("name : « masks » → « Masques IA »");
  await card.getByRole("button", { name: "Appliquer" }).click();
  await expect(card).toContainText("appliquée");
  expect(((await api(page, "look.get", { id: "masks" })) as { name: string }).name).toBe("Masques IA");
  await card.getByRole("button", { name: /Défaire/ }).click();
  await expect(card).toContainText("défaite");
  expect(((await api(page, "look.get", { id: "masks" })) as { name: string }).name).toBe(look.name);
  await page.screenshot({ path: "test-results/proposals.png" });
  await card.getByRole("button", { name: "Écarter" }).click();
  await expect(page.locator(".proposal", { hasText: "Renommer masks" })).toHaveCount(0);
  expect(made.id).toMatch(/^p-/);
  expect(errors).toEqual([]);
});

test("live AI: switched on from the Show page, said in every page's header, then off", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Show", true);
  await page.getByLabel("IA en live").click(); // saved, then shown ticked
  await expect(page.getByLabel("IA en live")).toBeChecked();
  await expect(page.locator("header button.badge", { hasText: "IA en live" })).toBeVisible();
  await openPage(page, "Live");
  await expect(page.locator("header button.badge", { hasText: "IA en live" })).toBeVisible(); // on every page
  await page.locator("header button.badge", { hasText: "IA en live" }).click(); // back to where it is switched
  await page.getByLabel("IA en live").click();
  await expect(page.getByLabel("IA en live")).not.toBeChecked();
  await expect(page.locator("header button.badge", { hasText: "IA en live" })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("show check: a summary first, errors before warnings, and it closes", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.fixture.put", { fixture: { id: "overlap", name: "Chevauche", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 5 } });
  try {
    await openPage(page, "Show", true);
    await page.getByRole("button", { name: "Vérifier le show" }).click();
    const report = page.locator(".lint-report");
    await expect(report.locator("strong")).toContainText(/⚠ \d+ alerte\(s\)/);
    await expect(report.locator("li", { hasText: "Chevauche" }).first()).toContainText("mêmes canaux");
    await report.getByRole("button", { name: "Fermer" }).click();
    await expect(report).toHaveCount(0);
    // in English, the server words its findings in English too
    await page.locator("header select").selectOption("en");
    await page.getByRole("button", { name: "Check the show" }).click();
    await expect(report.locator("li", { hasText: "Chevauche" }).first()).toContainText("two fixtures write the same channels");
  } finally {
    await page.locator("header select").selectOption("fr");
    await api(page, "venue.fixture.delete", { id: "overlap" });
  }
  expect(errors).toEqual([]);
});

// ---- show check: information notes and type groups on proposal (T22)
test("show check: notes come last, and a type group is created only on a click, fixed or live", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  for (const [id, address] of [["head-a", 200], ["head-b", 300]] as const) await api(page, "venue.fixture.put", { fixture: { id, name: id, manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address } });
  try {
    await openPage(page, "Show", true);
    await page.getByRole("button", { name: "Vérifier le show" }).click();
    const report = page.locator(".lint-report");
    await expect(report.locator("strong")).toContainText(/ℹ \d+ information\(s\)/);
    await expect(report.locator("li.hint", { hasText: "sans position sur la scène" }).first()).toBeVisible();
    // a note is grey, not the colour of a warning
    const muted = (await page.evaluate(`(() => { const p = document.createElement("span"); p.style.color = "var(--muted)"; document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return c; })()`)) as string;
    await expect(report.locator("li.hint").first()).toHaveCSS("color", muted);
    const proposal = report.getByRole("region", { name: "Groupes par type proposés" });
    await expect(proposal).toContainText("Les étiquettes restent en français"); // the help is written, not only hovered
    await expect(proposal.locator("p.hint", { hasText: "Coché : le groupe suit l'étiquette" })).toHaveCount(1); // once, not under each group
    const lyres = proposal.locator("li", { has: page.locator("span.name", { hasText: /^Lyres$/ }) });
    await expect(lyres).toContainText("3 projecteur(s)");
    await expect(lyres).toContainText("head-a, head-b"); // the fixtures, by name, before the click
    expect(((await api(page, "group.list")) as { id: string }[]).some((g) => g.id === "type-lyre")).toBe(false); // nothing written yet
    // a group gathering them by tag: nothing to propose, read again on each check
    await api(page, "group.put", { group: { id: "mes-lyres", name: "Mes lyres", selector: { tags: ["lyre"] } } });
    await page.getByRole("button", { name: "Vérifier le show" }).click();
    await expect(lyres).toHaveCount(0);
    await api(page, "group.delete", { id: "mes-lyres", force: true });
    // a group of the user's that selects by the tag and another: the change is said before the click
    await api(page, "group.put", { group: { id: "lyres-face", name: "Lyres de face", selector: { tags: ["lyre", "face"] } } });
    const headA = ((await api(page, "venue.fixture.list")) as { id: string }[]).find((f) => f.id === "head-a")!;
    await api(page, "venue.fixture.put", { fixture: { ...headA, tags: ["face"] } });
    await page.getByRole("button", { name: "Vérifier le show" }).click();
    await expect(lyres).toContainText("change aussi : « Lyres de face » +1");
    const live = lyres.getByLabel("mettre à jour automatiquement");
    await expect(live).toBeChecked(); // a live group by tag unless unticked
    await live.uncheck();
    await expect(lyres).not.toContainText("change aussi"); // a fixed list adds no tag
    await lyres.getByRole("button", { name: "Créer le groupe" }).click();
    await expect(lyres).toHaveCount(0); // gathered now: no longer proposed
    const group = ((await api(page, "group.list")) as { id: string; selector?: unknown; members: { fixtures: string[] } }[]).find((g) => g.id === "type-lyre")!;
    expect(group.selector).toBeUndefined();
    expect(group.members.fixtures.sort()).toEqual(["head-a", "head-b", "spot"]);
    // the groups table says what a live group follows and gathers, not « — »
    await api(page, "group.put", { group: { id: "lyres-tag", name: "Lyres par étiquette", selector: { tags: ["face"] } } });
    await page.reload();
    await openPage(page, "Show", true);
    await expect(page.locator("table.listing tr", { hasText: "Lyres par étiquette" })).toContainText("suit face · 1 projecteur");
  } finally {
    for (const id of ["type-lyre", "lyres-face", "lyres-tag", "mes-lyres"]) await api(page, "group.delete", { id, force: true }).catch(() => undefined);
    for (const id of ["head-a", "head-b"]) await api(page, "venue.fixture.delete", { id });
  }
  expect(errors).toEqual([]);
});

test("show check: a type group applied while the check fails says why and reads the proposal again", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  for (const [id, address] of [["head-c", 200], ["head-d", 300]] as const) await api(page, "venue.fixture.put", { fixture: { id, name: id, manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address } });
  try {
    await openPage(page, "Show", true);
    await page.getByRole("button", { name: "Vérifier le show" }).click();
    const proposal = page.locator(".lint-report").getByRole("region", { name: "Groupes par type proposés" });
    const lyres = proposal.locator("li", { has: page.locator("span.name", { hasText: /^Lyres$/ }) });
    await expect(lyres).toHaveCount(1);
    // the check after the click fails: its error is said, and the proposal does not keep the group just made
    await page.route("**/api/plugins/light/commands/show.lint", (route) => route.fulfill({ status: 500, json: { ok: false, error: "vérification en échec pour le test" } }));
    await lyres.getByRole("button", { name: "Créer le groupe" }).click();
    await expect(page.locator(".error", { hasText: "vérification en échec pour le test" })).toBeVisible();
    await expect(lyres).toHaveCount(0);
  } finally {
    await page.unroute("**/api/plugins/light/commands/show.lint");
    await api(page, "group.delete", { id: "type-lyre", force: true }).catch(() => undefined);
    for (const id of ["head-c", "head-d"]) await api(page, "venue.fixture.delete", { id });
  }
  expect(errors.filter((e) => !e.includes("500"))).toEqual([]);
});

test("venue: a show whose settings cannot be read is named above the patch", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.route("**/api/plugins/light/commands/venue.list", async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { result: object[] };
    body.result = body.result.map((r) => ({ ...r, warning: "réglages illisibles (show.json), show laissé hors des lieux : abime (Unexpected token)" }));
    await route.fulfill({ response: res, json: body });
  });
  await openPage(page, "Lieu");
  await expect(page.locator(".venue > p.warn[role=status]")).toContainText("abime");
  await page.unroute("**/api/plugins/light/commands/venue.list");
  expect(errors).toEqual([]);
});

test("venue: the patch reads by address, and fixtures sharing channels are flagged", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.fixture.put", { fixture: { id: "extra", name: "Extra", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 10 } });
  try {
    await openPage(page, "Lieu");
    const universe1 = page.locator("tr", { hasText: /U1\.\d+/ });
    await expect(universe1.locator("td:nth-child(2)")).toHaveText(["Bar 0", "Extra", "Bar 1"]);
    await expect(page.locator("tr", { hasText: "Extra" }).locator(".badge.conflict")).toContainText("chevauche");
    await expect(page.locator("tr", { hasText: "Bar 0" }).locator(".badge.conflict")).toHaveCount(1);
    await api(page, "venue.fixture.put", { fixture: { id: "fog", name: "Fumée", manufacturer: "Acme", model: "Fog", mode: "Full", universe: 2, address: 100 } });
    await expect(page.locator("tr", { hasText: "Fumée" })).toContainText("sans définition");
  } finally {
    await api(page, "venue.fixture.delete", { id: "extra" });
    await api(page, "venue.fixture.delete", { id: "fog" });
  }
  expect(errors).toEqual([]);
});

test("venue: a shared venue says so, asks before deleting a fixture, and detaches", async ({ page, desk, restore }) => {
  const errors = watchErrors(page);
  // setup and cleanup outside the page, through the desk (a refusal throws)
  const call = desk.call;
  const shows = (await call("show.list")) as { id: string; venue: string; active: boolean }[];
  const open = shows.find((s) => s.active)!;
  const venuesBefore = await venueIds(desk);
  await login(page);
  await openPage(page, "Lieu");
  const banner = page.locator(".venue p.hint", { hasText: "Ce lieu est partagé" });
  await expect(page.locator("#venue-patch tr").first()).toBeVisible();
  await expect(banner).toHaveCount(0);
  // another show on the same venue, not opened: the page hears it and says so
  const other = (await call("show.create", { name: "Show partagé", venue: "current", open: false })) as { id: string };
  restore("detached venue removed", (d) => deleteNewVenues(d, venuesBefore)); // after the show is back on the first venue and the other deleted
  restore("other show", (d) => d.call("show.delete", { id: other.id }));
  restore("venue back", (d) => d.call("show.venue.set", { venue: open.venue })); // back on the first venue (same show: no reload)
  await expect(banner).toContainText("Show partagé");
  const spareId = "ui-test-spare"; // a free id of the test's own: its removal is armed only after it is put, so a fixture that was there is never removed
  expect(((await call("venue.fixture.list")) as { id: string }[]).some((f) => f.id === spareId), `a fixture «${spareId}» exists already: not ours to remove`).toBe(false);
  await call("venue.fixture.put", { fixture: { id: spareId, name: "Spare", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 2, address: 400 } });
  restore("spare", (d) => d.call("venue.fixture.delete", { id: spareId, force: true }));
  const del = page.locator("#venue-patch tr", { hasText: "Spare" }).getByRole("button", { name: "Supprimer Spare" });
  await del.click();
  const asked = await dismissQuestion(page);
  expect(asked).toContain("Show partagé"); // asked after show.references answered
  expect(asked).toContain("Installé pour ce show");
  await expect(page.locator("#venue-patch tr", { hasText: "Spare" })).toHaveCount(1); // dismissed: kept
  onceDialog(page, (d) => void d.accept());
  await del.click();
  await expect(page.locator("#venue-patch tr", { hasText: "Spare" })).toHaveCount(0);
  // detach: the open show gets its own copy (same show, no reload), its patch kept; the banner goes
  onceDialog(page, (d) => void d.accept());
  // the answer of show.venue.detach is awaited with the click: the copy stays hidden (preparing) until it is done, venue.list is read only after
  const [detached] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/show.venue.detach") && r.request().method() === "POST", { timeout: 10_000 }),
    banner.getByRole("button", { name: "Dissocier" }).click({ timeout: 5_000 }),
  ]);
  expect(detached.ok(), "show.venue.detach").toBe(true);
  await expect(banner).toHaveCount(0);
  await expect(page.locator("#venue-patch tr", { hasText: "Bar 0" })).toHaveCount(1);
  const venues = (await call("venue.list")) as { id: string; shows: string[]; active: boolean }[];
  expect(venues.find((v) => v.active)!.id).not.toBe(open.venue);
  expect(venues.find((v) => v.id === open.venue)!.shows).toEqual([other.id]);
  expect(errors).toEqual([]);
});

test("venue: right-click a fixture to rename it and give it a marker colour", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Lieu");
  try {
    await page.locator("tr", { hasText: "Bar 1" }).click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
    await expect(menu).toContainText("Bar 1 · U1.16");
    await menu.getByRole("radio", { name: "vert" }).click();
    await menu.getByLabel("Nom").fill("Barre jardin");
    await menu.getByLabel("Nom").press("Enter");
    await expect(menu).toHaveCount(0);
    const row = page.locator("tr", { hasText: "Barre jardin" });
    await expect(row.locator(".swatch-dot")).toHaveCSS("background-color", "rgb(34, 197, 94)");
    await page.screenshot({ path: "test-results/venue-fixture-menu.png" });
    // the same colour where its channels are picked (a channel fader's tree, page Show)
    const channels = (await api(page, "venue.fixture.channels")) as { id: string; name: string; color?: string }[];
    expect(channels.find((f) => f.id === "bar-1")).toMatchObject({ name: "Barre jardin", color: "#22c55e" });
  } finally {
    await api(page, "venue.fixture.mark", { id: "bar-1", name: "Bar 1", color: null });
  }
  expect(errors).toEqual([]);
});

test("venue: moving a fixture from its menu shows the overlap on both fixtures, and clears it once moved back", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Lieu");
  try {
    await page.locator("tr", { hasText: "Bar 1" }).click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
    await expect(menu.getByRole("alert")).toHaveCount(0);
    await menu.getByLabel("Adresse DMX").fill("10");
    await menu.getByRole("button", { name: "Déplacer" }).click();
    // the menu names the other fixture, and the patch flags both
    await expect(menu).toContainText("Bar 1 · U1.10");
    await expect(menu.getByRole("alert")).toContainText("Bar 0");
    await expect(page.locator("tr", { hasText: "Bar 0" }).locator(".badge.conflict")).toHaveCount(1);
    await expect(page.locator("tr", { hasText: "Bar 1" }).locator(".badge.conflict")).toHaveCount(1);
    // the rest of the fixture is written back whole: its role and mode stay
    const moved = ((await api(page, "venue.fixture.list")) as { id: string; address: number; mode: string }[]).find((f) => f.id === "bar-1")!;
    expect(moved).toMatchObject({ address: 10, mode: "15 Channel" });
    await menu.getByLabel("Adresse DMX").fill("16");
    await menu.getByRole("button", { name: "Déplacer" }).click();
    await expect(menu.getByRole("alert")).toHaveCount(0);
    await expect(page.locator("#venue-patch .badge.conflict")).toHaveCount(0); // the rules panel has its own (a locked rule)
  } finally {
    const f = ((await api(page, "venue.fixture.list")) as Record<string, unknown>[]).find((x) => x.id === "bar-1")!;
    await api(page, "venue.fixture.put", { fixture: { ...f, address: 16 } });
  }
  expect(errors).toEqual([]);
});

test("venue: a fixture is deleted from its menu or the ✕ through the same confirmation, naming where it is used", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const spare = (id: string, address: number) => ({ id, name: id, manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 2, address });
  await api(page, "venue.fixture.put", { fixture: spare("menu-del", 300) });
  await api(page, "venue.fixture.put", { fixture: spare("cross-del", 400) });
  await api(page, "fader.put", { fader: { id: "del-fader", name: "Fader suppression", channels: [{ fixture: "menu-del", offset: 0 }, { fixture: "cross-del", offset: 0 }], level: 0 } });
  await openPage(page, "Lieu");
  try {
    // from the menu: dismissed, the fixture stays; accepted, it goes, forced after the informed yes
    await page.locator("tr", { hasText: "menu-del" }).click({ button: "right" });
    await page.getByRole("dialog", { name: "Réglages de l'appareil" }).getByRole("button", { name: "Supprimer", exact: true }).click();
    let asked = await dismissQuestion(page);
    expect(asked).toContain("fader de canaux « Fader suppression »");
    expect(asked).toContain("encore utilisé");
    await expect(page.locator("tr", { hasText: "menu-del" })).toHaveCount(1);
    await expect(page.getByRole("dialog", { name: "Réglages de l'appareil" })).toHaveCount(1); // cancelled: the menu stays
    onceDialog(page, (d) => void d.accept());
    await page.getByRole("dialog", { name: "Réglages de l'appareil" }).getByRole("button", { name: "Supprimer", exact: true }).click();
    await expect(page.locator("tr", { hasText: "menu-del" })).toHaveCount(0);
    await expect(page.getByRole("dialog", { name: "Réglages de l'appareil" })).toHaveCount(0);
    // from the ✕: the same question
    asked = "";
    onceDialog(page, (d) => ((asked = d.message()), void d.accept()));
    await page.locator("tr", { hasText: "cross-del" }).getByRole("button", { name: "Supprimer cross-del" }).click();
    await expect(page.locator("tr", { hasText: "cross-del" })).toHaveCount(0);
    expect(asked).toContain("fader de canaux « Fader suppression »");
    expect(asked).toContain("Le supprimer quand même");
  } finally {
    await api(page, "fader.delete", { id: "del-fader", force: true });
    await api(page, "venue.fixture.delete", { id: "menu-del", force: true });
    await api(page, "venue.fixture.delete", { id: "cross-del", force: true });
  }
  expect(errors).toEqual([]);
});

test("venue: a fixture delete refused because another show cannot be read is offered forced, after a second yes", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.fixture.put", { fixture: { id: "unchecked-del", name: "unchecked-del", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 2, address: 300 } });
  // the server's refusal when another show.json of the venue is damaged (the test server has none such)
  const sent: unknown[] = [];
  await page.route("**/api/plugins/light/commands/venue.fixture.delete", async (route) => {
    const args = route.request().postDataJSON() as { force?: boolean };
    sent.push(args);
    if (args.force) return route.continue();
    await route.fulfill({ status: 400, json: { ok: false, error: "les réglages du show « abime » sont illisibles (show.json). Le supprimer quand même, sans vérifier les autres shows de ce lieu : force: true", detail: { force: true, reason: "les réglages du show « abime » sont illisibles (show.json)" } } });
  });
  await openPage(page, "Lieu");
  const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
  try {
    await page.locator("tr", { hasText: "unchecked-del" }).click({ button: "right" });
    // first yes (the usual question), then a no to the second: nothing forced, the fixture stays
    onceDialog(page, (d) => d.accept());
    await menu.getByRole("button", { name: "Supprimer", exact: true }).click();
    await expect(page.locator(".ask-confirm")).toContainText("« abime » sont illisibles");
    const warning = await dismissQuestion(page);
    expect(warning).toContain("n'ont pas pu être vérifiés");
    expect(warning).not.toContain("force: true"); // the AI's wording stays out of the question
    await expect(page.locator("tr", { hasText: "unchecked-del" })).toHaveCount(1);
    expect(sent).toEqual([{ id: "unchecked-del", force: false }]);
    // yes twice: forced
    onceDialog(page, (d) => void d.accept().then(() => onceDialog(page, (d2) => void d2.accept())));
    await menu.getByRole("button", { name: "Supprimer", exact: true }).click();
    await expect(page.locator("tr", { hasText: "unchecked-del" })).toHaveCount(0);
    expect(sent.at(-1)).toEqual({ id: "unchecked-del", force: true });
    await expect(menu).toHaveCount(0);
  } finally {
    await page.unroute("**/api/plugins/light/commands/venue.fixture.delete");
    await api(page, "venue.fixture.delete", { id: "unchecked-del", force: true });
  }
  expect(errors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);
});

test("venue: the fixture menu shows the zones deduced for a wash and corrects its halo", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 800 });
  await login(page);
  await api(page, "venue.fixture.put", { fixture: { id: "wash-ui", name: "Wash zones", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 2, address: 200 } });
  try {
    await openPage(page, "Lieu");
    const row = page.locator("tr", { hasText: "Wash zones" });
    // opened low in the window, as a right-click near the bottom of the list would
    await row.evaluate((el) => el.dispatchEvent(new el.ownerDocument.defaultView!.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 760, button: 2 })));
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
    await menu.getByRole("button", { name: "Têtes et halo…" }).click();
    const rows = menu.locator(".invert-row > span");
    await expect(rows).toHaveText([/^Zone 1Red 1, Green 1/, /^Zone 2/, /^Zone 3/, /^HaloHalo Red, Halo Green, Halo Blue/, "Le halo suit le look"]);
    await expect(menu).toContainText("zones déduites des noms des canaux, par leur numéro");
    await expect(menu).toContainText("Concerne 1 appareil(s) de ce modèle.");
    await expect(menu.getByRole("radio", { name: "Ce modèle" })).toHaveAttribute("aria-checked", "true");
    // the scope is one radio group: one tab stop, arrows move the choice and the focus
    const modelRadio = menu.getByRole("radio", { name: "Ce modèle" });
    const fixtureRadio = menu.getByRole("radio", { name: "Cet appareil seul" });
    await expect(fixtureRadio).toHaveAttribute("tabindex", "-1");
    await modelRadio.focus();
    await page.keyboard.press("ArrowRight");
    await expect(fixtureRadio).toHaveAttribute("aria-checked", "true");
    await expect(fixtureRadio).toBeFocused();
    await expect(fixtureRadio).toHaveAttribute("tabindex", "0");
    // nothing to say for this fixture alone (no correction yet): no empty line
    await expect(menu.locator("small.hint:empty")).toHaveCount(0);
    await page.keyboard.press("ArrowLeft");
    await expect(modelRadio).toHaveAttribute("aria-checked", "true");
    await expect(modelRadio).toBeFocused();
    // End and Home go to the last and the first choice, as in any radio group
    await page.keyboard.press("End");
    await expect(fixtureRadio).toHaveAttribute("aria-checked", "true");
    await expect(fixtureRadio).toBeFocused();
    await page.keyboard.press("Home");
    await expect(modelRadio).toHaveAttribute("aria-checked", "true");
    await expect(modelRadio).toBeFocused();
    // the menu grew with the heads: it stays inside the window, its last button reachable
    // the ResizeObserver re-places it on the next frame: poll rather than read once
    await expect.poll(async () => { const b = (await menu.boundingBox())!; return b.y >= 0 && b.y + b.height <= 800; }).toBe(true);
    await menu.getByRole("button", { name: "Supprimer" }).scrollIntoViewIfNeeded();
    await expect(menu.getByRole("button", { name: "Supprimer" })).toBeInViewport();
    // this fixture only: its halo becomes a fourth zone, the focus stays on that head
    await menu.getByRole("radio", { name: "Cet appareil seul" }).click();
    const haloToggle = menu.getByRole("button", { name: /^C'est le halo · Halo Red/ });
    await haloToggle.click();
    await expect(rows).toHaveText([/^Zone 1/, /^Zone 2/, /^Zone 3/, /^Zone 4Halo Red/]);
    await expect(haloToggle).toBeFocused();
    await expect(menu).toContainText("Corrigé pour cet appareil.");
    expect(await api(page, "venue.fixture.heads", { fixture: "wash-ui" })).toMatchObject({ overrides: { fixture: { accent: [] } } });
    await page.screenshot({ path: "test-results/venue-fixture-heads.png" });
    // the last full zone cannot become the halo: its button says why instead of sending what the server refuses
    // each click is awaited to its answer (aria-pressed): the next one sends the whole list of halos, and would erase a correction still on its way
    for (const n of [1, 2, 3]) {
      const toggle = menu.getByRole("button", { name: new RegExp(`^C'est le halo · Red ${n},`) });
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-pressed", "true");
    }
    await expect(rows).toHaveText([/^Halo/, /^Halo/, /^Halo/, /^Zone 4Halo Red.*Dernière zone pleine : un halo a besoin d'une zone à côté de lui\.$/, "Le halo suit le look"]);
    await expect(haloToggle).toHaveAttribute("aria-disabled", "true");
    await expect(haloToggle).toHaveAccessibleDescription("Dernière zone pleine : un halo a besoin d'une zone à côté de lui.");
    await haloToggle.focus(); // still reachable, so that its reason is read
    await expect(haloToggle).toBeFocused();
    await haloToggle.click({ force: true });
    await expect(haloToggle).toHaveAttribute("aria-pressed", "false");
    await expect(menu.getByRole("alert")).toHaveCount(0);
    // a zone given back: the lock goes
    const giveBack = menu.getByRole("button", { name: /^C'est le halo · Red 1,/ });
    await giveBack.click();
    await expect(giveBack).toHaveAttribute("aria-pressed", "false");
    await expect(haloToggle).not.toHaveAttribute("aria-disabled", "true");
    // « this model » shows the model's own list, not the fixture's
    await menu.getByRole("radio", { name: "Ce modèle" }).click();
    await expect(rows).toHaveText([/^Zone 1/, /^Zone 2/, /^Zone 3/, /^Halo/, "Le halo suit le look"]);
    // opened again: « this fixture only » is preselected, as it has its own correction
    await page.keyboard.press("Escape");
    await row.click({ button: "right" });
    await menu.getByRole("button", { name: "Têtes et halo…" }).click();
    await expect(menu.getByRole("radio", { name: "Cet appareil seul" })).toHaveAttribute("aria-checked", "true");
    await menu.getByRole("button", { name: "Annuler la correction de cet appareil" }).click();
    await expect(rows).toHaveText([/^Zone 1/, /^Zone 2/, /^Zone 3/, /^Halo/, "Le halo suit le look"]);
  } finally {
    await api(page, "venue.fixture.delete", { id: "wash-ui" });
  }
  expect(errors).toEqual([]);
});

test("venue: export a definition as a .qxf, from the library and from a fixture's menu, with this venue's corrections", async ({ page, desk, restore }) => {
  test.slow(); // a download cancelled by the test's own timeout under load is no download bug
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const own = "ui-test-wash-qxf"; // a free id: the test never touches a fixture that was there
  expect(((await desk.call("venue.fixture.list")) as { id: string }[]).some((f) => f.id === own), `a fixture «${own}» exists already: not ours to remove`).toBe(false);
  restore("wash gone", async (d) => expect(((await d.call("venue.fixture.list")) as { id: string }[]).some((f) => f.id === own)).toBe(false));
  restore("wash", (d) => d.call("venue.fixture.delete", { id: own })); // registered before the put, whatever happens after it
  await desk.call("venue.fixture.put", { fixture: { id: own, name: "Wash qxf", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 2, address: 300 } });
  const original = readFileSync(new URL("../fixtures/wash-zones.qxf", import.meta.url), "utf8");
  await openPage(page, "Lieu");
  // the library: pick the model, download its file as it is, under QLC+'s name
  const library = page.locator("section", { has: page.getByRole("heading", { name: /^Bibliothèque/ }) });
  await library.getByRole("searchbox").fill("Wash Zones");
  await library.getByRole("combobox", { name: "Définition" }).selectOption("Test|Wash Zones");
  // every wait is awaited together with the click: one that expires with nobody awaiting it would be an unhandled rejection, fatal for the run (and its teardown).
  // The download event gives the name; the content is read from the finished download, bounded in time (one left unfinished on a loaded machine has no time limit of its own)
  const [file] = await Promise.all([page.waitForEvent("download", { timeout: 10_000 }), library.getByRole("button", { name: "Exporter le .qxf" }).click({ timeout: 5_000 })]);
  expect(file.suggestedFilename()).toBe("Test-Wash-Zones.qxf");
  expect((await downloadedBytes(file)).toString("utf8")).toBe(original);
  await expect(library.getByRole("status")).toContainText("Téléchargement de Test-Wash-Zones.qxf demandé.");
  // the fixture's menu, with the corrections: the deduced heads written, said
  await page.locator("tr", { hasText: "Wash qxf" }).click({ button: "right" });
  const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
  const box = menu.getByTestId("qxf-export");
  await box.getByRole("checkbox", { name: "avec les corrections de ce lieu" }).check();
  const [corrected] = await Promise.all([page.waitForEvent("download", { timeout: 10_000 }), box.getByRole("button", { name: "Exporter le .qxf" }).click({ timeout: 5_000 })]);
  const xml = (await downloadedBytes(corrected)).toString("utf8");
  expect(xml.match(/<Head>\s*<Channel>/g)).toHaveLength(4); // (the file's comment names <Head> too)
  await expect(box.getByRole("status")).toContainText("4 têtes déclarées");
  await page.screenshot({ path: "test-results/qxf-export-menu.png" });
  // an error is said where the button is, the report region kept (emptied)
  await page.route("**/api/plugins/light/commands/export.download", (route) => route.fulfill({ status: 500, json: { ok: false, error: "export en échec pour le test" } }));
  await box.getByRole("button", { name: "Exporter le .qxf" }).click();
  await expect(box.getByRole("alert")).toContainText("export en échec pour le test");
  await expect(box.getByRole("status")).toBeEmpty();
  await page.unroute("**/api/plugins/light/commands/export.download");
  expect(errors.filter((e) => !/export\.download/.test(e))).toEqual([]);
});

test("venue: the .qxf export report says what does not pass, bounded and fully visible in the fixture menu (desktop and phone)", async ({ page }) => {
  test.slow(); // a download cancelled by the test's own timeout under load is no download bug
  const errors = watchErrors(page);
  await login(page, "9999");
  // a wheel correction QLC+ cannot hold, slot by slot: a long report
  const slots = Object.fromEntries(["0", "16", "32", "48", "64"].map((k) => [k, { answers: ["#ff0000", "#00ff00"], off: true }]));
  await api(page, "venue.wheel.put", { id: "spot", scope: "fixture", wheel: { slots, change: "black" } });
  try {
    for (const size of [
      { width: 1400, height: 900 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(size);
      await openPage(page, "Lieu");
      const row = page.locator("tr", { hasText: "Lyre" }).filter({ has: page.locator("td") }).first();
      await row.click({ button: "right" });
      const menu = page.getByRole("dialog", { name: "Réglages de l'appareil", exact: true });
      const box = menu.getByTestId("qxf-export");
      // the box before the button, and the help shown, not only on hover
      await expect(box.locator(".row > *").first()).toHaveJSProperty("tagName", "LABEL");
      await expect(box).toContainText("Télécharger la définition au format QLC+");
      await box.getByRole("checkbox", { name: "avec les corrections de ce lieu" }).check();
      const download = page.waitForEvent("download", { timeout: 20_000 });
      await box.getByRole("button", { name: "Exporter le .qxf" }).click();
      expect((await download).suggestedFilename()).toBe("Test-Spot-7.qxf");
      const report = box.getByRole("status");
      await expect(report).toContainText("Ne passe pas dans un .qxf");
      await expect(report).toContainText("« jamais choisie » n'existe pas dans QLC+");
      await expect(report).toContainText("par le noir");
      // fully visible: inside the window and inside the menu's visible part
      await expect
        .poll(async () => {
          const r = (await report.boundingBox())!;
          const m = (await menu.boundingBox())!;
          return r.y >= Math.max(0, m.y) - 1 && r.y + r.height <= Math.min(size.height, m.y + m.height) + 1 && r.x >= 0 && r.x + r.width <= size.width + 1;
        })
        .toBe(true);
      await page.screenshot({ path: `test-results/qxf-export-report-${size.width}.png` });
      await page.keyboard.press("Escape");
      await expect(menu).toHaveCount(0);
    }
  } finally {
    await api(page, "venue.wheel.clear", { id: "spot", scope: "fixture" });
  }
  expect(errors).toEqual([]);
});


test("venue: the fixture menu from the keyboard, focus kept inside and given back, colours as one radio group", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Lieu");
  try {
    const row = page.locator("tr", { hasText: "Bar 1" });
    await row.focus();
    await page.keyboard.press("Shift+F10");
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
    await expect(menu).toContainText("Bar 1 · U1.16");
    await expect(menu.getByLabel("Nom")).toBeFocused();
    // Tab goes round inside the menu
    await page.keyboard.press("Shift+Tab");
    await expect(menu.getByRole("button", { name: "Supprimer", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(menu.getByLabel("Nom")).toBeFocused();
    // the 13 swatches: one Tab stop, the arrows choose
    const radios = menu.getByRole("radiogroup", { name: "Couleur de repère" }).getByRole("radio");
    await expect(radios).toHaveCount(13);
    await expect(menu.locator('[role="radio"][tabindex="0"]')).toHaveCount(1);
    await page.keyboard.press("Tab");
    await expect(menu.getByRole("radio", { name: "Sans couleur" })).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(menu.getByRole("radio", { name: "rouge" })).toBeFocused();
    await expect(menu.getByRole("radio", { name: "rouge" })).toHaveAttribute("aria-checked", "true");
    await expect.poll(async () => ((await api(page, "venue.fixture.list")) as { id: string; color?: string }[]).find((f) => f.id === "bar-1")?.color).toBe("#ef4444");
    // Escape closes it and gives the focus back to the row
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(row).toBeFocused();
  } finally {
    await api(page, "venue.fixture.mark", { id: "bar-1", color: null });
  }
  expect(errors).toEqual([]);
});

test("venue: the fixture menu checks a move before sending it, opens from the plan, and says when the fixture is gone", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.fixture.put", { fixture: { id: "gone-fx", name: "gone-fx", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 2, address: 470 } });
  await openPage(page, "Lieu");
  try {
    // from the stage plan: the same menu, on a fixture named for assistive technologies
    const onPlan = page.locator("#venue-stage").getByRole("button", { name: "Bar 1", exact: true });
    await expect(onPlan).toHaveAttribute("aria-pressed", /^(true|false)$/); // a button that selects it, pressed while selected
    await expect(onPlan).not.toHaveAttribute("aria-haspopup");
    await onPlan.click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
    await expect(menu).toContainText("Bar 1 · U1.16");
    const move = menu.getByRole("button", { name: "Déplacer", exact: true });
    const universe = menu.getByLabel("Univers");
    const address = menu.getByLabel("Adresse DMX");
    await expect(move).toBeDisabled(); // nothing changed yet
    await universe.fill("3");
    await expect(move).toBeDisabled();
    await expect(menu).toContainText("L'univers est un nombre entier de 1 à 2");
    await universe.fill("1");
    await address.fill("510");
    await expect(move).toBeDisabled();
    await expect(menu).toContainText("finirait au canal 524");
    // the faulty field points at the sentence saying why
    const why = await address.getAttribute("aria-describedby");
    expect(why).toBeTruthy();
    await expect(menu.locator(`[id="${why}"]`)).toContainText("finirait au canal 524");
    await expect(universe).not.toHaveAttribute("aria-describedby");
    await address.fill("0");
    await expect(menu).toContainText("L'adresse est un nombre entier de 1 à 512");
    await menu.screenshot({ path: "test-results/venue-fixture-move-check.png" });
    // Enter moves from either field
    await address.fill("300");
    await universe.press("Enter");
    await expect(menu).toContainText("Bar 1 · U1.300");
    await page.keyboard.press("Escape");
    // a deletion refused by the server is said in the menu
    await page.locator("tr", { hasText: "gone-fx" }).click({ button: "right" });
    await page.route("**/api/plugins/light/commands/venue.fixture.delete", (route) => route.fulfill({ status: 409, json: { error: "refusé pour le test" } }));
    onceDialog(page, (d) => void d.accept());
    await menu.getByRole("button", { name: "Supprimer", exact: true }).click();
    await expect(menu.getByRole("alert")).toContainText("refusé pour le test");
    await page.unroute("**/api/plugins/light/commands/venue.fixture.delete");
    // deleted meanwhile (another device): said on the page, the menu closed
    await api(page, "venue.fixture.delete", { id: "gone-fx", force: true });
    await expect(menu).toHaveCount(0);
    await expect(page.locator(".page-message.error")).toContainText("supprimé entre-temps");
  } finally {
    const f = ((await api(page, "venue.fixture.list")) as Record<string, unknown>[]).find((x) => x.id === "bar-1")!;
    await api(page, "venue.fixture.put", { fixture: { ...f, universe: 1, address: 16 } });
    await api(page, "venue.fixture.delete", { id: "gone-fx", force: true });
  }
  expect(errors.filter((e) => !e.includes("status of 409"))).toEqual([]);
});

test("T56 venue: compares DMX footprints and channel ranges before adding a fixture on a phone", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 375, height: 812 });
  await login(page);
  await openPage(page, "Lieu");
  const library = page.locator("section", { has: page.getByRole("heading", { name: "Ajouter un appareil" }) });
  const model = library.getByRole("combobox", { name: "Définition" });
  const mode = library.getByRole("region", { name: "Mode", exact: true });
  const add = library.getByRole("button", { name: "Patcher" });
  const patched = async () => ((await api(page, "venue.fixture.list")) as { id: string; mode: string; universe: number; address: number }[]).find((f) => f.id === "par-apercu");
  const six = mode.getByRole("button", { name: /^6 Channel/ });
  const eight = mode.getByRole("button", { name: /^8 Channel/ });
  const pixel = mode.getByRole("button", { name: /^Pixel (?!reversed)/ });
  try {
    await expect(mode).toHaveCount(0);
    await library.getByRole("searchbox", { name: "Rechercher", exact: true }).fill("Mode Par");
    await model.selectOption("Test|Mode Par");
    // the address proposed is the first free one: this test reads the spans from address 1
    await library.getByRole("spinbutton", { name: "Adresse" }).fill("1");
    await expect(six).toContainText("6 canaux · U1.1–6");
    await expect(eight).toContainText("8 canaux · U1.1–8");
    await expect(add).toBeDisabled();
    await library.getByRole("spinbutton", { name: "Univers" }).fill("2");
    const address = library.getByRole("spinbutton", { name: "Adresse" });
    await address.fill("506");
    await expect(six).toContainText("U2.506–511");
    await expect(six).not.toContainText("dépasse 512");
    await expect(eight).toContainText("U2.506–513");
    await expect(eight).toContainText("dépasse 512");
    await six.press("Enter");
    await expect(six).toHaveAttribute("aria-current", "true");
    const sixChannels = library.getByRole("region", { name: "Canaux du mode 6 Channel" });
    await expect(sixChannels.getByRole("rowheader")).toHaveText([/^Dimmer/, /^Red/, /^Green/, /^Blue/, /^Program/, /^Speed/]);
    await expect(sixChannels).toContainText("8–39 Auto 1");
    await expect(sixChannels).toContainText("168–211 Color fade slow");
    await expect(six).toBeFocused();
    await six.press("ArrowDown");
    await expect(eight).toBeFocused();
    await eight.press("Enter");
    const eightChannels = library.getByRole("region", { name: "Canaux du mode 8 Channel" });
    await expect(eightChannels.getByRole("rowheader").first()).toContainText("Strobe");
    await expect(eightChannels).toContainText("11–255 Strobe");
    await pixel.click();
    const pixelChannels = library.getByRole("region", { name: "Canaux du mode Pixel" });
    await expect(pixelChannels.getByRole("rowheader", { name: /Red 2/ })).toContainText("zone 2");
    await expect(pixelChannels.getByRole("rowheader", { name: /Macro/ })).toHaveCount(2);
    await expect(pixelChannels).toContainText("10–127 Rainbow");
    expect(await pixelChannels.evaluate((el) => el.scrollWidth)).toBe(await pixelChannels.evaluate((el) => el.clientWidth));
    await pixelChannels.scrollIntoViewIfNeeded();
    await library.screenshot({ path: "test-results/t56-fixture-mode-mobile.png" });
    expect(await patched()).toBeUndefined();

    await address.fill("400");
    await expect(pixel).toContainText("U2.400–408");
    await library.getByPlaceholder("Nom", { exact: true }).fill("Par aperçu");
    await add.click();
    await expect.poll(patched).toMatchObject({ mode: "Pixel", universe: 2, address: 400 });
  } finally {
    if (!page.isClosed() && await patched()) await api(page, "venue.fixture.delete", { id: "par-apercu" });
  }
  expect(errors).toEqual([]);
});

test("T56 venue: a delayed mode read cannot overwrite a newer selection", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const endpoint = "**/commands/venue.library.mode";
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(endpoint, async (route) => {
    if ((route.request().postDataJSON() as { mode: string }).mode === "6 Channel") await held;
    await route.continue();
  });
  try {
    await openPage(page, "Lieu");
    const library = page.locator("section", { has: page.getByRole("heading", { name: "Ajouter un appareil" }) });
    const model = library.getByRole("combobox", { name: "Définition" });
    await model.selectOption("Test|Mode Par");
    const mode = library.getByRole("region", { name: "Mode", exact: true });
    const first = page.waitForRequest((req) => req.url().endsWith("venue.library.mode") && (req.postDataJSON() as { mode: string }).mode === "6 Channel");
    await mode.getByRole("button", { name: /^6 Channel/ }).click();
    await first;
    await mode.getByRole("button", { name: /^8 Channel/ }).click();
    const channels = library.getByRole("region", { name: "Canaux du mode 8 Channel" });
    await expect(channels).toBeVisible();
    const late = page.waitForResponse((res) => res.url().endsWith("venue.library.mode") && (res.request().postDataJSON() as { mode: string }).mode === "6 Channel");
    release();
    await late;
    await expect(channels).toBeVisible();
    await expect(library.getByRole("region", { name: "Canaux du mode 6 Channel" })).toHaveCount(0);
    await mode.getByRole("button", { name: /^6 Channel/ }).click();
    await expect(library.getByRole("region", { name: "Canaux du mode 6 Channel" })).toBeVisible();
    await model.selectOption("Generic|Generic");
    await expect(library.getByRole("region", { name: "Canaux du mode 6 Channel" })).toHaveCount(0);
    const search = mode.getByRole("searchbox", { name: "Rechercher un mode" });
    await search.fill("64 Channel");
    await search.press("Enter");
    await expect(library.getByRole("region", { name: "Canaux du mode 64 Channel" }).getByRole("rowheader")).toHaveCount(64);
    await expect(library.getByRole("button", { name: "Patcher" })).toBeDisabled();
  } finally {
    release();
    await page.unroute(endpoint);
  }
  expect(errors).toEqual([]);
});

test("T56 venue: names a gobo slot and compares an aliased model with its effective DMX footprint", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const filename = "mode-preview.qxf";
  const xml = readFileSync(new URL("../fixtures/mode-preview.qxf", import.meta.url), "utf8");
  const added = await api(page, "fixture.definition.add", { name: filename, xml });
  expect(added).toMatchObject({ file: filename, folder: "shared" });
  const library = page.locator("section", { has: page.getByRole("heading", { name: "Ajouter un appareil" }) });
  const definition = library.getByRole("combobox", { name: "Définition" });
  try {
    await openPage(page, "Lieu");
    await definition.selectOption("Test|Preview Fixture");
    await library.getByRole("spinbutton", { name: "Univers" }).fill("2");
    await library.getByRole("spinbutton", { name: "Adresse DMX" }).fill("506");
    const modes = library.getByRole("region", { name: "Mode", exact: true });
    const standard = modes.getByRole("button", { name: /^Standard/ });
    await expect(standard).toContainText("6 canaux · U2.506–511");
    await standard.click();
    const channels = library.getByRole("region", { name: "Canaux du mode Standard", exact: true });
    await expect(channels.getByRole("row", { name: /Wheel 1/ })).toContainText("10–20 Triangle · gobos");
    const merge = await api(page, "library.merge", { keep: "shared/mode-par.qxf", drop: [`shared/${filename}`], as: "alias", modes: { Standard: "8 Channel" } });
    expect(merge).toMatchObject({ merged: true });
    await expect(modes.getByRole("button", { name: /^Colour Only/ })).toHaveCount(0);
    await expect(standard).toContainText("8 canaux · U2.506–513");
    await expect(standard).toContainText("dépasse 512");
    const targetChannels = library.getByRole("region", { name: "Canaux du mode 8 Channel", exact: true });
    await expect(targetChannels.getByRole("rowheader")).toHaveCount(8);
    await expect(targetChannels.getByRole("rowheader").first()).toContainText("Strobe");
    await expect(channels).toHaveCount(0);
  } finally {
    if (!page.isClosed()) {
      try {
        if (await definition.isVisible()) {
          // Unmount the preview before its selected definition disappears during cleanup.
          await definition.selectOption("");
          await expect(library.locator(".fixture-mode-preview")).toHaveCount(0);
        }
      } finally {
        await api(page, "library.unalias", { id: "test_previewfixture" });
        await api(page, "library.delete", { id: `shared/${filename}` });
      }
    }
  }
  expect(errors).toEqual([]);
});

/** T6: the synthetic « Mode Par » (test/fixtures/mode-par.qxf, in the library of the UI server), patched by the test itself. */
const modePar = (extra: Record<string, unknown> = {}) => ({ id: "mode-par", name: "Par à modes", manufacturer: "Test", model: "Mode Par", mode: "6 Channel", universe: 2, address: 200, ...extra });

test("venue: the fixture menu changes the DMX mode with its plan, carries channels by name, asks before a loss, and undoes", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.fixture.put", { fixture: modePar() });
  await api(page, "fader.put", { fader: { id: "mode-prog", name: "Programme", channels: [{ fixture: "mode-par", offset: 4 }], level: 0 } });
  const fader = async () => ((await api(page, "fader.list")) as { id: string; channels: { offset: number }[] }[]).find((f) => f.id === "mode-prog");
  const mode = async () => ((await api(page, "venue.fixture.list")) as { id: string; mode: string }[]).find((f) => f.id === "mode-par")?.mode;
  try {
    await openPage(page, "Lieu");
    await page.locator("tr", { hasText: "Par à modes" }).click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
    const section = menu.locator("fieldset.dmx-mode");
    // the definition's modes, the current one marked by a sign and a word
    await expect(section.getByRole("button", { name: /6 Channel/ })).toHaveAttribute("aria-current", "true");
    await expect(section.getByRole("button", { name: /6 Channel/ })).toContainText("en cours");
    // 8 channels: the plan first (nothing written), then applied; the fader follows « Program » by its name
    await section.getByRole("button", { name: /^8 Channel/ }).click();
    const plan = section.getByRole("region", { name: "Passer en « 8 Channel »" });
    await expect(plan).toContainText("6 → 8 canaux");
    await expect(plan).toContainText("Reportés (1)");
    expect(await mode()).toBe("6 Channel");
    await menu.screenshot({ path: "test-results/fixture-mode-plan.png" });
    await plan.getByRole("button", { name: "Appliquer" }).click();
    await expect(section.getByRole("status")).toContainText("Mode changé : « 8 Channel »");
    await expect(section.getByRole("status")).toBeFocused(); // the focus is not lost with the plan gone
    await expect.poll(async () => (await fader())?.channels[0]!.offset).toBe(6);
    expect(await mode()).toBe("8 Channel");
    // renamed since: the undo names it and asks before putting the old state back; then one undo takes the whole change back, and says so
    await api(page, "venue.fixture.mark", { id: "mode-par", name: "Par renommé" });
    let changed = "";
    onceDialog(page, (d) => ((changed = d.message()), void d.accept()));
    await section.getByRole("button", { name: "↶ Défaire" }).click();
    await expect.poll(() => changed).toContain("Par renommé");
    await expect.poll(mode).toBe("6 Channel");
    await expect(section.getByRole("status")).toContainText("Changement de mode défait");
    await expect(section.getByRole("status")).toBeFocused();
    expect((await fader())?.channels[0]!.offset).toBe(4);
    // a plan put aside: the focus goes back to the mode in force
    await section.getByRole("button", { name: /^Pixel reversed/ }).click();
    await section.getByRole("button", { name: "Annuler" }).click();
    await expect(section.getByRole("button", { name: /6 Channel/ })).toBeFocused();
    // Pixel has no « Program »: lost, named, and asked again before it is forced
    await section.getByRole("button", { name: /^Pixel 9/ }).click();
    const lossy = section.getByRole("region", { name: "Passer en « Pixel »" });
    await expect(lossy.getByRole("alert")).toContainText("Program");
    await lossy.getByRole("button", { name: "Appliquer" }).click();
    const asked = await dismissQuestion(page);
    expect(asked).toContain("Programme");
    expect(asked).toContain("Perdu :");
    expect(await mode()).toBe("6 Channel"); // dismissed: nothing written
    onceDialog(page, (d) => void d.accept());
    await lossy.getByRole("button", { name: "Appliquer" }).click();
    await expect.poll(mode).toBe("Pixel");
    expect(await fader()).toBeUndefined(); // left with no channel: deleted
    await section.getByRole("button", { name: "↶ Défaire" }).click();
    await expect.poll(mode).toBe("6 Channel");
    expect((await fader())?.channels[0]!.offset).toBe(4);
  } finally {
    await api(page, "fader.delete", { id: "mode-prog", force: true });
    await api(page, "venue.fixture.delete", { id: "mode-par", force: true });
  }
  expect(errors.filter((e) => !e.includes("commands/show.revert"))).toEqual([]); // the first undo is refused on purpose (renamed since)
});

test("venue: on a shared venue the DMX mode change offers a venue of this show's own, or the change for every show", async ({ page, request }) => {
  const errors = watchErrors(page);
  const call = async (name: string, args: unknown = {}) =>
    ((await (await request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data: args })).json()) as { result: unknown }).result;
  const open = ((await call("show.list")) as { id: string; venue: string; active: boolean }[]).find((s) => s.active)!;
  const venuesBefore = ((await call("venue.list")) as { id: string }[]).map((v) => v.id);
  await call("venue.fixture.put", { fixture: modePar() });
  const other = (await call("show.create", { name: "Show voisin", venue: "current", open: false })) as { id: string };
  const modeIn = async (venue: string) => ((await call("venue.fixture.list")) as { id: string; mode: string }[]).find((f) => f.id === "mode-par")?.mode + `@${((await call("venue.list")) as { id: string; active: boolean }[]).find((v) => v.active)!.id === venue ? "open" : "other"}`;
  await login(page);
  try {
    await openPage(page, "Lieu");
    await page.locator("tr", { hasText: "Par à modes" }).click({ button: "right" });
    const section = page.getByRole("dialog", { name: "Réglages de l'appareil" }).locator("fieldset.dmx-mode");
    await section.getByRole("button", { name: /^8 Channel/ }).click();
    const plan = section.getByRole("region", { name: "Passer en « 8 Channel »" });
    await expect(plan).toContainText("Show voisin");
    await expect(plan.getByRole("button", { name: /^Appliquer/ })).toHaveCount(0);
    // for every show: the plan is read again that way (their looks and faders), then applied on a yes
    await plan.getByRole("button", { name: "Modifier pour tous les shows…" }).click();
    await expect(plan).toContainText("Show voisin : 0 look(s), 0 fader(s) reportés, 0 perte(s)");
    await plan.getByRole("button", { name: "Appliquer pour tous les shows" }).click();
    await expect(section.getByRole("status")).toContainText("Mode changé");
    expect(await modeIn(open.venue)).toBe("8 Channel@open");
    await section.getByRole("button", { name: "↶ Défaire" }).click();
    await expect.poll(() => modeIn(open.venue)).toBe("6 Channel@open");
    // a venue of its own: said first (the show moves, its looks stop), then this show moves to a copy, the other keeps the old mode
    await section.getByRole("button", { name: /^8 Channel/ }).click();
    await plan.getByRole("button", { name: "Créer un lieu pour ce show…" }).click();
    await expect(plan).toContainText("propre copie du lieu");
    await plan.getByRole("button", { name: "Appliquer sur un lieu à ce show" }).click();
    await expect(section.getByRole("status")).toContainText("propre lieu");
    await expect.poll(() => modeIn(open.venue)).toBe("8 Channel@other");
    const venues = (await call("venue.list")) as { id: string; shows: string[] }[];
    expect(venues.find((v) => v.id === open.venue)!.shows).toEqual([other.id]);
    await expect(page.locator(".venue p.hint", { hasText: "Ce lieu est partagé" })).toHaveCount(0);
    // the undo takes the mode back, not the copy: said
    await section.getByRole("button", { name: "↶ Défaire" }).click();
    await expect(section.getByRole("status")).toContainText("reste sur son propre lieu");
    await expect.poll(() => modeIn(open.venue)).toBe("6 Channel@other");
  } finally {
    await call("show.venue.set", { venue: open.venue });
    await call("show.delete", { id: other.id });
    await call("venue.fixture.delete", { id: "mode-par", force: true });
    for (const v of (await call("venue.list")) as { id: string; shows: string[] }[]) if (!venuesBefore.includes(v.id) && v.shows.length === 0) await call("venue.delete", { id: v.id }); // the copy the show detached to
    expect((await call("venue.list")) as unknown[], "no venue left behind").toHaveLength(venuesBefore.length);
  }
  expect(errors).toEqual([]);
});

test("venue plan: the panel sets a channel's working mode by name, reads the one going out, names a look holding it higher, and shows the neighbouring ranges", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "9999");
  await api(page, "venue.fixture.put", { fixture: modePar({ position: { x: 2, y: 1, z: 4 } }) });
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  await api(page, "look.put", { look: { id: "mode-hold", name: "Tient le programme", canvas, technique: { kind: "plat", color: "#000000" }, channels: { targets: [{ fixture: "mode-par", offset: 4 }], steps: [[230]] } } });
  const program = async () => (await dmx(page, 2))[199 + 4];
  try {
    await openPage(page, "Lieu");
    await page.evaluate('document.querySelector(".stage-plan")?.scrollIntoView({ block: "center" })');
    const body = page.locator('.stage-plan g.fixture[data-fixture="mode-par"]').first();
    await openFixturePanel(page, body);
    const panel = page.locator(".fixture-panel");
    // the mode going out now, read on the output: nothing asked yet, « No function »
    const button = panel.getByRole("button", { name: /^Program : / });
    await expect(button).toContainText("No function");
    await button.click();
    // opened right under its button, the focus inside; Escape closes it and gives the focus back
    const list = page.getByRole("dialog", { name: /^Program — / });
    await expect(list.getByRole("searchbox")).toBeFocused(); // more than 8 rows: the search first
    await page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(button).toBeFocused();
    await button.click();
    // variants indented under their mode, in one list; a mode's own row shows the values it sends (its first variant)
    await expect(list.locator("li.variant", { hasText: "Auto 2" })).toBeVisible();
    await expect(list.locator("li:not(.variant)", { hasText: "Sound" })).toContainText("104–135");
    await list.getByRole("button", { name: /^Auto 2/ }).click();
    await expect.poll(program).toBe(55); // the middle of 40–71
    await expect(button).toContainText("Auto 2");
    await expect(button).toBeFocused();
    // the fader of that channel shows the range it is in, and its neighbours with their values
    const ladder = panel.getByRole("list", { name: "Plages de Program" });
    await expect(ladder.locator("li.now")).toContainText("Auto 2");
    await expect(ladder.locator("li.now")).toContainText("55");
    await expect(ladder).toContainText("Auto 3");
    await expect(ladder).toContainText("Auto 1");
    await panel.scrollIntoViewIfNeeded();
    await panel.screenshot({ path: "test-results/fixture-panel-modes.png" });
    // a look writing it higher wins (highest takes precedence): the panel names it
    await api(page, "look.go", { id: "mode-hold" });
    await expect.poll(program).toBe(230);
    await button.click();
    await list.getByRole("button", { name: /^Auto 1/ }).click();
    await expect(panel.getByRole("status").filter({ hasText: "Tient le programme" })).toContainText("il l'emporte");
    await expect(button).toContainText("Color fade fast");
    await api(page, "look.stop", { id: "mode-hold" });
    await expect.poll(program).toBe(23);
    await expect(panel.getByRole("status").filter({ hasText: "Tient le programme" })).toHaveCount(0);
    // below the mode: the DCA dosing the channel's fader is named, then the rule bounding it
    await api(page, "group.put", { group: { id: "mode-doseur", name: "Doseur", members: { fixtures: [], groups: [], looks: [] }, master: { level: 0.5, mute: false }, presets: { included: [], excluded: [] } } });
    const own = ((await api(page, "fader.list")) as { id: string; channels: { fixture: string; offset: number }[] }[]).find((f) => f.channels.length === 1 && f.channels[0]!.fixture === "mode-par" && f.channels[0]!.offset === 4)!;
    await api(page, "fader.put", { fader: { ...own, dca: "mode-doseur" } });
    await button.click();
    await list.getByRole("button", { name: /^Auto 2/ }).click();
    await expect(panel.getByRole("status").filter({ hasText: "Program" })).toContainText("dosé par le DCA « Doseur »");
    await api(page, "fader.put", { fader: { ...own, dca: undefined } });
    await api(page, "rule.put", { where: "show", rule: { id: "mode-cap", name: "Plafond programme", scope: { fixture: "mode-par" }, target: { channel: "Program" }, max: 30 } });
    await button.click();
    await list.getByRole("button", { name: /^Auto 2/ }).click();
    await expect(panel.getByRole("status").filter({ hasText: "Program" })).toContainText("borné par la règle « Plafond programme »");
    await api(page, "rule.delete", { where: "show", id: "mode-cap" });
    // on a phone the list still opens in view, under its button
    await page.setViewportSize({ width: 400, height: 860 });
    await button.scrollIntoViewIfNeeded();
    await button.click();
    const shown = (await list.boundingBox())!;
    expect(shown.y).toBeGreaterThanOrEqual(0);
    expect(shown.y + 40).toBeLessThan(860);
    expect(shown.x + shown.width).toBeLessThanOrEqual(400);
    await page.screenshot({ path: "test-results/fixture-panel-modes-phone.png" });
    await page.keyboard.press("Escape");
  } finally {
    await api(page, "look.stop", { id: "mode-hold" });
    await api(page, "look.delete", { id: "mode-hold", force: true });
    await api(page, "rule.delete", { where: "show", id: "mode-cap" });
    for (const f of (await api(page, "fader.list")) as { id: string; channels: { fixture: string }[] }[]) if (f.channels.some((c) => c.fixture === "mode-par")) await api(page, "fader.delete", { id: f.id, force: true });
    await api(page, "group.delete", { id: "mode-doseur", force: true });
    await api(page, "venue.fixture.delete", { id: "mode-par", force: true });
  }
  expect(errors).toEqual([]);
});

test("search picker: the arrows go from the search to the rows, Escape first empties the search, Enter takes the only row left (T32)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "9999");
  await api(page, "venue.fixture.put", { fixture: modePar({ position: { x: 2, y: 1, z: 4 } }) });
  try {
    await openPage(page, "Lieu");
    await page.evaluate('document.querySelector(".stage-plan")?.scrollIntoView({ block: "center" })');
    const body = page.locator('.stage-plan g.fixture[data-fixture="mode-par"]').first();
    await openFixturePanel(page, body);
    const button = page.locator(".fixture-panel").getByRole("button", { name: /^Program : / });
    await button.click();
    const list = page.getByRole("dialog", { name: /^Program — / });
    const search = list.getByRole("searchbox", { name: "Rechercher un mode" });
    await expect(search).toBeFocused();
    // without case or accents, by every word: the variant found keeps its mode in view above it
    await search.fill("AUTO 2");
    await expect(list.locator(".search-list li")).toHaveCount(2);
    await expect(list.locator("li.variant")).toHaveText(/Auto 2/);
    // Down goes to the first row, Down again to the next, Up back, Up again to the search
    await page.keyboard.press("ArrowDown");
    await expect(list.locator(".search-list button").first()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(list.getByRole("button", { name: /^Auto 2/ })).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expect(search).toBeFocused();
    // Escape empties the search and keeps the list open; a second one closes it
    await page.keyboard.press("Escape");
    await expect(search).toHaveValue("");
    await expect(list).toBeVisible();
    await expect(list.locator("li.variant", { hasText: "Auto 3" })).toBeVisible();
    // Enter takes the only row the search leaves
    await search.fill("auto 3");
    await expect(list.locator("li.variant")).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(list).toHaveCount(0);
    await expect(button).toContainText("Auto 3");
    await button.click();
    await expect(search).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
  } finally {
    await api(page, "venue.fixture.delete", { id: "mode-par", force: true });
  }
  expect(errors).toEqual([]);
});

test("live: a channel fader on a channel cut into functions shows its ranges when it has room, and never leaves its cell", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.fixture.put", { fixture: modePar() });
  await api(page, "fader.put", { fader: { id: "mode-live", name: "Programme", channels: [{ fixture: "mode-par", offset: 4 }], level: 0.2 } });
  const widget = (id: string, x: number, w: number) => ({ id, kind: "channel-fader", target: "mode-live", x, y: 0, w, h: 4 });
  await api(page, "dashboard.put", { dashboard: { id: "modes-live", name: "Plages", columns: 12, widgets: [widget("narrow", 0, 1), widget("wide", 2, 3)] } });
  try {
    for (const size of [{ width: 1280, height: 800 }, { width: 400, height: 860 }]) {
      await page.setViewportSize(size);
      await page.reload();
      await page.locator(".dash-top .bar .tab", { hasText: "Plages" }).click();
      const narrow = page.locator('[data-widget="narrow"]');
      const wide = page.locator('[data-widget="wide"]');
      await expect(narrow.locator(".range-ladder")).toHaveCount(0); // one cell wide: no column, the range input says it
      await expect(narrow.getByRole("slider")).toHaveAttribute("aria-valuetext", "51 — Auto 2");
      await expect(wide.locator(".range-ladder li.now")).toContainText("Auto 2");
      for (const cell of [narrow, wide]) {
        const outer = (await cell.boundingBox())!;
        for (const part of await cell.locator(".track, .range-ladder").all()) {
          const b = (await part.boundingBox())!;
          expect(b.x).toBeGreaterThanOrEqual(outer.x - 0.5);
          expect(b.x + b.width).toBeLessThanOrEqual(outer.x + outer.width + 0.5);
        }
      }
    }
    await page.screenshot({ path: "test-results/live-fader-ranges.png" });
  } finally {
    await api(page, "dashboard.delete", { id: "modes-live", force: true });
    await api(page, "fader.delete", { id: "mode-live", force: true });
    await api(page, "venue.fixture.delete", { id: "mode-par", force: true });
  }
  expect(errors).toEqual([]);
});

test("show page: undoing a mode change edited since names what was edited and asks first", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.fixture.put", { fixture: modePar() });
  const mode = async () => ((await api(page, "venue.fixture.list")) as { id: string; mode: string }[]).find((f) => f.id === "mode-par")?.mode;
  try {
    await api(page, "venue.fixture.mode", { id: "mode-par", mode: "8 Channel" });
    await api(page, "venue.fixture.mark", { id: "mode-par", name: "Par retouché" });
    await openPage(page, "Show");
    // earlier tests left reverted proposals of the same title: the applied one is the newest
    const row = page.locator("section.proposals .proposal.applied", { hasText: "Mode DMX de Par à modes" }).first();
    const undo = row.getByRole("button", { name: "↶ Défaire" });
    await expect(undo).toBeVisible();
    await expect(row).toBeVisible();
    await undo.click();
    const asked = await dismissQuestion(page);
    expect(asked).toContain("appareil « Par retouché »");
    expect(await mode()).toBe("8 Channel"); // dismissed: nothing undone
    onceDialog(page, (d) => void d.accept());
    await undo.click();
    await expect.poll(mode).toBe("6 Channel");
  } finally {
    await api(page, "venue.fixture.delete", { id: "mode-par", force: true });
  }
  expect(errors.filter((e) => !e.includes("commands/show.revert"))).toEqual([]); // the first undo is refused on purpose
});

test("venue: the menu's undo over a canvas enlarged since asks for each refusal, then goes through", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.fixture.put", { fixture: modePar({ mode: "Pixel" }) });
  await api(page, "venue.canvas.put", { canvas: { id: "mode-pix", name: "Pixels essai", topology: "line", cells: 2, render: [{ from: 0, to: 0, targets: [{ fixture: "mode-par", head: 0 }] }, { from: 1, to: 1, targets: [{ fixture: "mode-par", head: 1 }] }] } });
  const mode = async () => ((await api(page, "venue.fixture.list")) as { id: string; mode: string }[]).find((f) => f.id === "mode-par")?.mode;
  const asked: string[] = [];
  try {
    await openPage(page, "Lieu");
    await page.locator("tr", { hasText: "Par à modes" }).click({ button: "right" });
    const section = page.getByRole("dialog", { name: "Réglages de l'appareil" }).locator("fieldset.dmx-mode");
    // to 6 channels: the canvas loses its heads (forced on a yes)
    onceDialog(page, (d) => void d.accept());
    await section.getByRole("button", { name: /^6 Channel/ }).click();
    await section.getByRole("region", { name: "Passer en « 6 Channel »" }).getByRole("button", { name: "Appliquer" }).click();
    await expect.poll(mode).toBe("6 Channel");
    // the canvas enlarged since, and a look of exact steps written on its three cells
    await api(page, "venue.canvas.put", { canvas: { id: "mode-pix", name: "Pixels essai", topology: "line", cells: 3, render: [] }, force: true });
    await api(page, "look.put", { look: { id: "mode-steps", name: "Pas exacts", canvas: "mode-pix", technique: { kind: "pas", steps: [["#ff0000", "#00ff00", "#0000ff"]] } } });
    // the undo: edited since (one yes), then a canvas whose look no longer lines up (a second yes), then done
    onDialog(page, (d) => void (asked.push(d.message()), d.accept()));
    await section.getByRole("button", { name: "↶ Défaire" }).click();
    await expect.poll(mode).toBe("Pixel");
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain("Pixels essai");
    expect(asked[1]).toContain("Défaire quand même ?");
    await expect(section.getByRole("status")).toContainText("Changement de mode défait");
  } finally {
    await api(page, "look.delete", { id: "mode-steps", force: true });
    await api(page, "venue.canvas.delete", { id: "mode-pix", force: true });
    await api(page, "venue.fixture.delete", { id: "mode-par", force: true });
  }
  expect(errors.filter((e) => !e.includes("commands/show.revert"))).toEqual([]); // the first two undos are refused on purpose
});

test("venue: the patch table names its columns", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Lieu");
  await expect(page.locator("#venue-patch thead th")).toHaveText(["Dans le nouveau canevas :", "Nom", "Mode", "Univers", "Rôle", "Présent", "Retirer"]);
  expect(errors).toEqual([]);
});

test("notes: grouped by kind, one line each, edited in place", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Notes");
  const looks = page.locator("details.note-group", { has: page.locator("summary", { hasText: "Looks" }) });
  await expect(looks).toHaveAttribute("open", "");
  const row = looks.locator("li", { hasText: "note de test" });
  await row.locator(".note-text").click();
  await row.getByRole("textbox").fill("note de test, relue");
  await row.getByRole("button", { name: "Enregistrer" }).click();
  await expect(looks.locator("li", { hasText: "note de test, relue" })).toBeVisible();
  // from the keyboard too: a note is a button, Enter opens it for editing
  const edited = looks.locator("li", { has: page.locator("strong", { hasText: /^checker$/ }) });
  await edited.getByRole("button", { name: "note de test, relue" }).focus();
  await page.keyboard.press("Enter");
  await expect(edited.getByRole("textbox")).toHaveValue(/^note de test, relue/); // the server dates a note
  await edited.getByRole("button", { name: "Enregistrer" }).click();
  await api(page, "notes.set", { collection: "looks", id: "checker", notes: "note de test" });
  expect(errors).toEqual([]);
});

test("installable on a tablet's home screen: manifest and icons are served", async ({ request, page }) => {
  const manifest = await request.get("/manifest.webmanifest");
  expect(manifest.status()).toBe(200);
  const m = (await manifest.json()) as { start_url: string; display: string; icons: { src: string }[] };
  expect(m).toMatchObject({ start_url: "/#live", display: "standalone" });
  for (const icon of [...m.icons.map((i) => i.src), "/apple-touch-icon.png"]) expect((await request.get(icon)).status(), icon).toBe(200);
  await page.goto("/");
  await expect(page).toHaveTitle("Lumière");
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/manifest.webmanifest");
});

test("built assets are cached for good, the page itself is checked each time", async ({ request }) => {
  const index = await request.get("/");
  expect(index.headers()["cache-control"]).toBe("public, max-age=0");
  const asset = /assets\/index-[^"]+\.js/.exec(await index.text())![0];
  const res = await request.get(`/${asset}`);
  expect(res.status()).toBe(200);
  expect(res.headers()["cache-control"]).toContain("immutable");
  expect((await request.get("/assets/nope.js")).status()).toBe(404); // a missing asset is not the app page
});

test("a session closed on the server sends the page back to sign-in, with the reason", async ({ page, request }) => {
  const errors = watchErrors(page);
  await login(page);
  const token = await page.evaluate(() => sessionStorage.getItem("token"));
  await request.post("/api/auth/logout", { headers: { authorization: `Bearer ${token}` } });
  // its first command gets a 401, unless the page got there by itself: the heartbeat closes the
  // socket of a closed session, whose reconnection is refused
  await page.locator("nav.pages").getByRole("button", { name: "Show", exact: true }).click({ timeout: 5000 }).catch(() => undefined);
  await expect(page.locator("form.pin-login")).toBeVisible();
  await expect(page.getByText(/Session terminée/)).toBeVisible();
  // the browser itself logs the refused requests and a socket whose ticket predates the sign-out
  expect(errors.filter((e) => !e.includes("status of 401") && !e.includes("WebSocket connection"))).toEqual([]);
});

test("a Panic pressed by mistake is undone with « Revenir », within the minute", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.locator("button.look", { hasText: "hole" }).first().click();
  await expect(page.locator("button.look", { hasText: "hole" }).first()).toHaveClass(/on/);
  await page.getByRole("button", { name: "Panic neutre" }).first().click();
  await expect(page.locator("button.look", { hasText: "hole" }).first()).not.toHaveClass(/on/);
  const undo = page.getByRole("button", { name: /Revenir/ });
  await expect(undo).toBeVisible({ timeout: 5000 });
  await page.screenshot({ path: "test-results/panic-undo.png", clip: { x: 190, y: 50, width: 700, height: 140 } });
  await undo.click();
  await expect(page.locator("button.look", { hasText: "hole" }).first()).toHaveClass(/on/);
  await expect(undo).toHaveCount(0, { timeout: 5000 }); // once
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("full screen keeps the tablet awake, and lets it sleep again on the way out", async ({ page }) => {
  // a stand-in for the Screen Wake Lock: what the page asked for, and what it gave back
  await page.addInitScript(() => {
    const log: string[] = [];
    (globalThis as unknown as { wakeLog: string[] }).wakeLog = log;
    Object.defineProperty(navigator, "wakeLock", { value: { request: async () => (log.push("request"), { release: async () => void log.push("release") }) } });
  });
  await login(page);
  const wakeLog = () => page.evaluate(() => (globalThis as unknown as { wakeLog: string[] }).wakeLog);
  await page.getByRole("button", { name: "Plein écran" }).click();
  await expect.poll(wakeLog).toEqual(["request"]);
  await page.getByRole("button", { name: "Plein écran" }).click();
  await expect.poll(wakeLog).toEqual(["request", "release"]);
});

test("« stay signed in on this device »: a new tab opens signed in, until « Quitter »", async ({ page, context }) => {
  await page.goto("/");
  await page.getByLabel("Rester connecté sur cet appareil").check();
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
  const tab = await context.newPage(); // a new tab, or the home-screen app opened again: no sessionStorage
  await tab.goto("/");
  await expect(tab.locator("header.top")).toBeVisible();
  await tab.getByRole("button", { name: "Quitter" }).click();
  const another = await context.newPage();
  await another.goto("/");
  await expect(another.locator("form.pin-login")).toBeVisible(); // signed out on this device too
  await expect(another.getByLabel("Rester connecté sur cet appareil")).not.toBeChecked();
});

test("without « stay signed in », a new tab asks to sign in", async ({ page, context }) => {
  await login(page);
  const tab = await context.newPage();
  await tab.goto("/");
  await expect(tab.locator("form.pin-login")).toBeVisible();
});

test("a page whose file an update replaced: the tab reloads once and shows it, never in a loop", async ({ page }) => {
  await login(page);
  // the tab knows the old name of the Songs page's file, which the server no longer has (404)
  let missing = 1;
  await page.route("**/assets/Songs-*.js", (route) => (missing-- > 0 ? route.fulfill({ status: 404, body: "" }) : route.continue()));
  let loads = 0;
  page.on("load", () => loads++);
  await openPage(page, "Chants");
  await expect.poll(() => loads).toBe(1); // reloaded once
  await openPage(page, "Chants");
  await expect(page.locator(".songs")).toBeVisible(); // and the page shows after it
  // really missing: one reload, then the error stays (no loop)
  await page.unroute("**/assets/Songs-*.js");
  await page.evaluate("sessionStorage.removeItem('reloadedForMissingChunk')");
  await page.route("**/assets/Songs-*.js", (route) => route.fulfill({ status: 404, body: "" }));
  loads = 0;
  await page.reload(); // the tab reopens on Chants: missing, one more reload, then it says so in the page's place
  await expect(page.getByRole("alert")).toContainText("Cette page n'a pas pu se charger");
  await page.waitForTimeout(1500);
  expect(loads).toBe(2); // ours, and the one reload: no loop
  await openPage(page, "Live"); // the rest still works
  await expect(page.locator(".dgrid")).toBeVisible();
});

test("reloading while the server restarts keeps the session: it waits, then comes back signed in", async ({ page }) => {
  await login(page);
  await page.route("**/api/auth/me", (route) => route.fulfill({ status: 502, body: "Bad Gateway" })); // the proxy, server down
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("Serveur injoignable");
  await expect(page.locator("form.pin-login")).toHaveCount(0);
  await page.unroute("**/api/auth/me");
  await expect(page.locator("header.top")).toBeVisible({ timeout: 10_000 }); // the next try gets in, no sign-in asked
});

test("a lost link to the server is said plainly, and goes away once it is back", async ({ page }) => {
  // the WebSockets go through the test: cut them as a server restart would, then let them back
  let down = false;
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    if (down) return void ws.close();
    ws.connectToServer();
    sockets.push(ws);
  });
  await login(page);
  await expect(page.locator(".dot.ok")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  down = true;
  for (const ws of sockets) await ws.close();
  await expect(page.getByRole("alert")).toContainText("Liaison avec le serveur coupée", { timeout: 10_000 });
  down = false;
  await expect(page.getByRole("alert")).toHaveCount(0, { timeout: 10_000 });
  await expect(page.locator(".dot.ok")).toBeVisible();
});

test("the header's state is read again when the link comes back, and nothing is read before the role is known", async ({ page, request }) => {
  const reads: { url: string; signedIn: boolean }[] = [];
  page.on("request", (r) => {
    if (/\/api\/plugins\/light\/state$/.test(r.url())) reads.push({ url: r.url(), signedIn: /^Bearer (?!null|undefined)\S+/.test(r.headers().authorization ?? "") });
  });
  let down = false;
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    if (down) return void ws.close();
    ws.connectToServer();
    sockets.push(ws);
  });
  await page.goto("/");
  await expect(page.locator("form.pin-login")).toBeVisible(); // the role is not known: no sign-in, no read
  await page.waitForTimeout(500);
  expect(reads).toEqual([]);
  await page.locator("form.pin-login select").selectOption("regisseur");
  await page.getByPlaceholder(/PIN/).fill("1234");
  await page.locator("form.pin-login button").click();
  await expect(page.locator("header.top")).toBeVisible();
  await expect.poll(() => reads.length).toBeGreaterThan(0);
  expect(reads.every((r) => r.signedIn)).toBe(true);
  await expect(page.locator(".dot.ok")).toBeVisible();
  await expect(page.locator("header.top")).not.toContainText("forcé");
  try {
    down = true;
    for (const ws of sockets) await ws.close();
    await expect(page.getByRole("alert")).toContainText("Liaison avec le serveur coupée", { timeout: 10_000 });
    // forced while the link is down: no event reaches the page, so only a new read can tell it
    await runCommand(request, "dmx.set", { universe: 1, channel: 20, value: 90 });
    await page.waitForTimeout(300);
    await expect(page.locator("header.top")).not.toContainText("forcé");
    down = false;
    await expect(page.locator("header.top")).toContainText("1 canal(aux) forcé(s)", { timeout: 10_000 });
  } finally {
    await runCommand(request, "dmx.release", { universe: 1 });
  }
});

test("getting started: a new empty show becomes playable from the Live page", async ({ page, request }) => {
  const errors = watchErrors(page);
  // setup and cleanup with the master token: opening a show reloads the app under page.evaluate
  const call = async (name: string, args: unknown = {}) =>
    ((await (await request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data: args })).json()) as { result: unknown }).result;
  const before = ((await call("show.list")) as { id: string; active: boolean }[]).find((s) => s.active)!.id;
  await login(page);
  const guide = page.getByRole("region", { name: "Pour commencer" });
  await expect(guide).toHaveCount(0); // the test show is ready to play
  await expect(page.locator(".show-name")).toBeVisible(); // the app knows the open show: a switch reloads it
  const reloaded = page.waitForEvent("load");
  const created = (await call("show.create", { name: "Premier show", venue: "new" })) as { id: string };
  try {
    await reloaded; // the header shows the new name a moment before the reload: wait for the reload itself
    await expect(page.locator("header.top")).toContainText("Premier show");
    await expect(guide).toBeVisible();
    await expect(guide.getByRole("button", { name: "Un canevas avec tout le patch" })).toBeDisabled();
    await call("venue.fixture.put", { fixture: { id: "bar-a", name: "Bar A", manufacturer: "Test", model: "Bar 4", mode: "15 Channel", universe: 1, address: 1 } });
    await expect(guide.getByText("Patcher les projecteurs (1)")).toBeVisible();
    await guide.getByRole("button", { name: "Un canevas avec tout le patch" }).click();
    await guide.getByRole("button", { name: /Presets automatiques/ }).click();
    await guide.getByRole("button", { name: "Générer depuis le show" }).click();
    await expect(guide).toHaveCount(0);
    await expect(page.locator(".dgrid button.look").first()).toBeVisible();
  } finally {
    await page.goto("about:blank"); // leave before the app reloads on the show switch: no request cut mid-flight
    await call("show.open", { id: before });
    await call("show.delete", { id: created.id });
  }
  expect(errors).toEqual([]);
});

test("DMX console: shows live values and parks a channel", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Console DMX");
  // by default, the patched channels of universe 1, grouped by fixture and named
  const bar0 = page.getByRole("region", { name: "Bar 0" });
  await expect(bar0.locator(".ch")).toHaveCount(15);
  await expect(page.locator(".fx")).toHaveCount(2);
  const ch10 = bar0.locator(".ch").nth(9);
  await ch10.locator("input").fill("200");
  await expect(ch10).toHaveClass(/parked/);
  await expect(ch10.locator(".val")).toHaveText("200");
  // a forced channel is said on every page, until released
  await expect(page.locator("header.top")).toContainText("🔧 1 canal(aux) forcé(s)", { timeout: 5000 });
  // and the console says why a channel has its value
  await ch10.getByRole("button", { name: "Pourquoi ce canal 10" }).click();
  const why = page.getByRole("region", { name: "Pourquoi ce canal 10" });
  await expect(why).toContainText("U1.10 = 200");
  await expect(why).toContainText("Bar 0 · canal 10");
  await expect(why).toContainText("Forcé à 200");
  await why.getByRole("button", { name: "Fermer" }).click();
  await expect(why).toHaveCount(0);
  await page.getByRole("button", { name: "Tout relâcher" }).click();
  await expect(ch10).not.toHaveClass(/parked/);
  await expect(page.locator("header.top")).not.toContainText("forcé", { timeout: 5000 });
  await page.getByRole("radio", { name: "Les 512 canaux" }).click();
  await expect(page.locator(".ch")).toHaveCount(512);
  await page.getByRole("radio", { name: "Canaux patchés" }).click(); // the choice is remembered: leave the default
  expect(errors).toEqual([]);
});

test("a colour channel cut into functions says its ceiling in the DMX console, the fixture heads and the panel", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "9999");
  await api(page, "venue.fixture.put", { fixture: { id: "cap-red", name: "Rouge plafonné", manufacturer: "Test", model: "Capped Red", mode: "3 Channel", universe: 1, address: 400, position: { x: 2, y: 1, z: 4 } } });
  try {
    expect(await api(page, "dmx.explain", { universe: 1, channel: 400 })).toMatchObject({ ceiling: { value: 127, above: "Strobe" } });
    await openPage(page, "Console DMX");
    await page.getByRole("button", { name: "Pourquoi ce canal 400" }).click();
    await expect(page.getByRole("region", { name: "Pourquoi ce canal 400" })).toContainText("Looks plafonnés à 127 : au-delà, Strobe");
    // a fader asking the function: said as a function, not as a channel out of the light
    await api(page, "fader.put", { fader: { id: "cap-fn", name: "Fn plafonné", channels: [{ fixture: "cap-red", offset: 0 }], level: 1, range: { min: 128, max: 255 } } });
    await expect(page.getByRole("region", { name: "Pourquoi ce canal 400" })).toContainText("Une fonction est envoyée : ni le grand master ni les DCA de l'appareil ou des looks ne la dosent.");
    await expect(page.getByRole("region", { name: "Pourquoi ce canal 400" })).not.toContainText("hors lumière");
    // the green beside it is a plain level: nothing to say
    await page.getByRole("button", { name: "Pourquoi ce canal 401" }).click();
    await expect(page.getByRole("region", { name: "Pourquoi ce canal 401" })).not.toContainText("plafonnés");
    // a single-colour fixture: the heads menu says the ceiling too
    await openPage(page, "Lieu");
    await page.locator("tr", { hasText: "Rouge plafonné" }).evaluate((el) => el.dispatchEvent(new el.ownerDocument.defaultView!.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300, button: 2 })));
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
    await menu.getByRole("button", { name: "Têtes et halo…" }).click();
    await expect(menu).toContainText("Une seule couleur pour tout l'appareil.");
    await expect(menu).toContainText("Looks plafonnés avant une fonction : Red (looks : 127 max)");
    await page.keyboard.press("Escape");
    // the panel: a text badge beside the channel, linked to its fader, and no sideways scroll on a phone
    await page.setViewportSize({ width: 390, height: 800 });
    await page.evaluate('document.querySelector(".stage-plan")?.scrollIntoView({ block: "center" })');
    const body = page.locator('.stage-plan g.fixture[data-fixture="cap-red"]').first();
    await openFixturePanel(page, body);
    const badge = page.locator(".fixture-panel .channel-ceiling");
    await expect(badge).toHaveCount(1);
    await expect(badge).toHaveText("looks : 127 max");
    await expect(page.locator(".fixture-panel").getByRole("slider", { name: /Red/ })).toHaveAttribute("aria-describedby", (await badge.getAttribute("id"))!);
    expect(await page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth")).toBe(true);
  } finally {
    await api(page, "fader.delete", { id: "cap-fn" }).catch(() => undefined);
    await api(page, "venue.fixture.delete", { id: "cap-red" });
  }
  expect(errors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);
});

test("DMX console: « Pourquoi ce canal » names the zone or the halo and the look painting it", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.fixture.put", { fixture: { id: "why-wash", name: "Wash pourquoi", manufacturer: "Test", model: "Wash Zones", mode: "18 Channel", universe: 1, address: 300 } });
  await api(page, "venue.canvas.put", { canvas: { id: "why-wash", name: "Wash pourquoi", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "why-wash", head: 1 }] }] } });
  await api(page, "look.put", { look: { id: "why-red", name: "Zone 2 rouge", canvas: "why-wash", technique: { kind: "plat", color: "#ff0000" } } });
  await api(page, "look.go", { id: "why-red" });
  try {
    await openPage(page, "Console DMX");
    const wash = page.getByRole("region", { name: "Wash pourquoi" });
    // Red 2 is the 7th channel (306), the halo's red the 15th (314)
    await wash.getByRole("button", { name: "Pourquoi ce canal 306" }).click();
    const zone = page.getByRole("region", { name: "Pourquoi ce canal 306" });
    await expect(zone).toContainText("Wash pourquoi · canal 7 (Red 2, color) · Zone 2");
    await expect(zone).toContainText("Couleur peinte par « Zone 2 rouge »");
    await zone.getByRole("button", { name: "Fermer" }).click();
    await wash.getByRole("button", { name: "Pourquoi ce canal 314" }).click();
    const halo = page.getByRole("region", { name: "Pourquoi ce canal 314" });
    await expect(halo).toContainText("(Halo Red, color) · Halo");
    await expect(halo).toContainText("Couleur peinte par « Zone 2 rouge »"); // the halo follows the zone it paints
  } finally {
    await api(page, "look.stop", { id: "why-red" });
    await api(page, "look.delete", { id: "why-red" });
    await api(page, "venue.canvas.delete", { id: "why-wash" });
    await api(page, "venue.fixture.delete", { id: "why-wash" });
  }
  expect(errors).toEqual([]);
});

// ---- DCAs dose a raw scene, through a parent reached twice, a linked fader and the grand master (T35)
test("DCA: a raw scene follows its DCA once, a fader's DCA and the grand master, and the console says why", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  // a generic dimmer (a lamp, no .qxf) at 450, lit by a raw scene at 255
  await api(page, "venue.fixture.put", { fixture: { id: "t35-lamp", name: "Lampe DCA", manufacturer: "Generic", model: "Generic", mode: "1 Channel", universe: 1, address: 450 } });
  await api(page, "venue.canvas.put", { canvas: { id: "t35", name: "T35", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "t35-lamp", head: -1 }] }] } });
  await api(page, "look.put", { look: { id: "t35-scene", name: "Scène lampe", canvas: "t35", technique: { kind: "aucune" }, channels: { targets: [{ fixture: "t35-lamp", offset: 0 }], steps: [[255]] } } });
  const group = (id: string, name: string, level: number, members: { fixtures?: string[]; groups?: string[] }) =>
    api(page, "group.put", { group: { id, name, members: { fixtures: members.fixtures ?? [], groups: members.groups ?? [], looks: [] }, master: { level, mute: false } } });
  const lamp = async () => (await dmx(page))[449];
  try {
    await api(page, "look.go", { id: "t35-scene" });
    await expect.poll(lamp).toBe(255);
    // two sub-groups holding the lamp under one parent DCA at 50 %: the parent counts once (128, not 64)
    await group("t35-a", "Sous A", 1, { fixtures: ["t35-lamp"] });
    await group("t35-b", "Sous B", 1, { fixtures: ["t35-lamp"] });
    await group("t35-parent", "DCA lampes", 0.5, { groups: ["t35-a", "t35-b"] });
    await expect.poll(lamp).toBe(128);
    // the grand master lowers it too
    await api(page, "grandmaster.set", { level: 0.5 });
    await expect.poll(lamp).toBe(64);
    await api(page, "grandmaster.set", { level: 1 });
    // a fader on the lamp, linked to another DCA at 50 %: the look writing the fader's channel follows that DCA
    await group("t35-fader-dca", "DCA du fader", 0.5, {});
    await api(page, "fader.put", { fader: { id: "t35-fader", name: "Fader lampe", channels: [{ fixture: "t35-lamp", offset: 0 }], level: 0, dca: "t35-fader-dca" } });
    await expect.poll(lamp).toBe(64);
    await openPage(page, "Console DMX");
    const fixture = page.getByRole("region", { name: "Lampe DCA" });
    await fixture.getByRole("button", { name: "Pourquoi ce canal 450" }).click();
    const why = page.getByRole("region", { name: "Pourquoi ce canal 450" });
    await expect(why).toContainText("U1.450 = 64");
    await expect(why).toContainText("grand master 100 % × Sous A 100 % × Sous B 100 % × DCA lampes 50 % = 50 %");
    await expect(why.locator(".why-raw-dosed")).toHaveText("Gradateur ou couleur bruts : le look qui l'écrit est dosé par cette intensité");
    await expect(why).toContainText("Looks sur ce canal, dosés aussi par le DCA lié à son fader : DCA du fader 50 % = 50 %");
    await expect(why).toContainText("Look à canaux bruts « Scène lampe »");
    await expect(why).toContainText("Fader de canaux « Fader lampe » 0 % × DCA du fader 50 %"); // its own value, its DCAs named
    await expect(why).toContainText("× grand master 100 % → 0 %");
    await page.screenshot({ path: "test-results/t35-console-why.png" });
    await page.keyboard.press("Escape"); // Escape closes the panel
    await expect(why).toHaveCount(0);
    // a machine channel (a bar's Program) says it is not dosed, instead of an intensity it does not follow
    await page.getByRole("region", { name: "Bar 0" }).getByRole("button", { name: "Pourquoi ce canal 3" }).click();
    const program = page.getByRole("region", { name: "Pourquoi ce canal 3" });
    await expect(program).toContainText("Canal hors lumière : non dosé (ni grand master ni DCA)");
    await expect(program).not.toContainText("Intensité");
  } finally {
    await api(page, "grandmaster.set", { level: 1 });
    await api(page, "look.stop", { id: "t35-scene" });
    await api(page, "fader.delete", { id: "t35-fader", force: true });
    for (const id of ["t35-parent", "t35-a", "t35-b", "t35-fader-dca"]) await api(page, "group.delete", { id, force: true });
    await api(page, "look.delete", { id: "t35-scene", force: true });
    await api(page, "venue.canvas.delete", { id: "t35" });
    await api(page, "venue.fixture.delete", { id: "t35-lamp" });
  }
  expect(errors).toEqual([]);
});

test("an editor window with no way out keeps Tab inside, and Escape asks before a changed draft is lost", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Show");
  await page.getByRole("button", { name: "+ Nouveau groupe" }).click();
  const editor = page.locator(".group-editor");
  await expect(editor).toBeVisible();
  // the controls by role and label: the name field first, then the DCA box ... the close button last
  const name = editor.getByRole("textbox", { name: "Nom", exact: true });
  const dca = editor.getByRole("checkbox", { name: "DCA", exact: true });
  const close = editor.getByRole("button", { name: "Fermer", exact: true });
  await close.focus();
  await page.keyboard.press("Tab");
  await expect(name, "Tab from the last control goes to the first").toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(close, "Shift+Tab from the first control goes to the last").toBeFocused();
  await name.focus();
  await page.keyboard.press("Tab");
  await expect(dca, "in the middle Tab simply moves on").toBeFocused();
  // from the window itself (it takes the focus, not being a tab stop): in either direction the focus stays inside
  const box = page.locator("[role=dialog]").last();
  await box.evaluate((el) => el.focus());
  await page.keyboard.press("Shift+Tab");
  await expect(close, "Shift+Tab from the window itself goes round to the last control").toBeFocused();
  await box.evaluate((el) => el.focus());
  await page.keyboard.press("Tab");
  await expect(name, "Tab from the window itself goes to the first control").toBeFocused();
  // an edit is never lost to a key: Escape asks first (docs/specs/ui-dashboards.md, « Fermeture et brouillon »)
  await name.fill("Groupe d’Échap");
  await page.keyboard.press("Escape");
  const discard = page.getByRole("dialog", { name: "Abandonner les modifications de ce groupe ?" });
  await expect(discard).toBeVisible();
  await discard.getByRole("button", { name: "Continuer l’édition" }).click();
  await expect(editor).toBeVisible();
  await expect(editor.getByRole("textbox", { name: /^Nom/ })).toHaveValue("Groupe d’Échap"); // its name now says the id too
  await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  await pressYes(discard.getByRole("button", { name: "Abandonner" }));
  await expect(editor).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("DCA: the group editor, the fader editor and the raw channels say what a DCA doses (T35)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Show");
  await page.getByRole("button", { name: "+ Nouveau groupe" }).click();
  const editor = page.locator(".group-editor");
  await editor.getByLabel("DCA", { exact: true }).check();
  await expect(editor.locator(".dca-doses li")).toHaveCount(4);
  await expect(editor.locator(".dca-doses")).toContainText("sur les projecteurs que ce groupe ne contient pas déjà");
  await expect(editor.locator(".dca-doses")).toContainText("Il compte une seule fois");
  await expect(editor.getByLabel("DCA", { exact: true })).toHaveAttribute("aria-describedby", /.+/);
  await editor.screenshot({ path: "test-results/t35-group-editor.png" });
  await editor.getByLabel("DCA", { exact: true }).uncheck();
  await expect(editor.locator(".dca-doses")).toHaveCount(0); // said only where it applies
  await editor.getByRole("button", { name: "Fermer", exact: true }).click();
  await discardDraft(page); // a new group is a DCA by default: unticking it is a change, asked about
  await expect(editor).toHaveCount(0);
  // the raw channels of a look say which of them follow the DCAs
  await page.getByRole("button", { name: "+ Nouveau look" }).click();
  const look = page.locator(".look-editor").last();
  await look.getByRole("checkbox", { name: /^Canaux bruts/ }).check();
  await expect(look.locator(".raw-dca")).toContainText("Un gradateur ou une couleur bruts suivent le grand master et les DCA de leur projecteur");
  await look.getByRole("button", { name: "Fermer", exact: true }).click();
  await expect(look).toHaveCount(0);
  // the fader editor says it once a DCA is chosen
  await page.getByRole("button", { name: "+ Nouveau fader de canaux" }).click();
  const fader = page.locator(".fader-editor, .look-editor").last();
  await expect(fader.locator(".fader-dca")).toHaveCount(0);
  await fader.getByLabel("Dosé par le DCA").selectOption({ index: 1 });
  await expect(fader.locator(".fader-dca")).toHaveText("Un look qui écrit ces canaux (gradateur, couleur) suit aussi ce DCA.");
  expect(errors).toEqual([]);
});

// ---- DMX console: the built-in Reset protection and a voluntary reset (T22)
const resetHeadXml = `<?xml version="1.0" encoding="UTF-8"?><FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition"><Manufacturer>Test</Manufacturer><Model>Reset Head</Model><Type>Moving Head</Type><Channel Name="Pan" Preset="PositionPan"/><Channel Name="Tilt" Preset="PositionTilt"/><Channel Name="Dimmer" Preset="IntensityDimmer"/><Channel Name="Control"><Group Byte="0">Maintenance</Group><Capability Min="0" Max="149">No function</Capability><Capability Min="150" Max="199">Reset pan/tilt</Capability><Capability Min="200" Max="255">Reset all</Capability></Channel><Mode Name="4 Channel"><Channel Number="0">Pan</Channel><Channel Number="1">Tilt</Channel><Channel Number="2">Dimmer</Channel><Channel Number="3">Control</Channel></Mode></FixtureDefinition>`;
test("DMX console: a Reset channel stays at rest, says why, and « Réinitialiser l'appareil » resets that fixture", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "fixture.definition.add", { name: "test-reset-head.qxf", xml: resetHeadXml, replace: true });
  await api(page, "venue.fixture.put", { fixture: { id: "reset-head", name: "Tête reset", manufacturer: "Test", model: "Reset Head", mode: "4 Channel", universe: 1, address: 100 } });
  await api(page, "dmx.set", { universe: 1, channel: 103, value: 250 }); // forced into its Reset range
  try {
    await openPage(page, "Console DMX");
    const head = page.getByRole("region", { name: "Tête reset" });
    await expect(head.locator(".ch").nth(3).locator(".val")).toHaveText("0"); // held at rest: what the show sends, not the top of « No function »
    await head.getByRole("button", { name: "Pourquoi ce canal 103" }).click();
    const why = page.getByRole("region", { name: "Pourquoi ce canal 103" });
    await expect(why).toContainText("Protection du canal Reset");
    await expect(why).not.toContainText("(intégrée)");
    await expect(why).toContainText("250 → 0");
    await expect(why).toContainText("pas pendant un chant"); // the help is written, not only hovered
    const button = why.getByRole("button", { name: "Réinitialiser l'appareil" });
    await expect(button).toHaveClass(/danger/);
    let asked = "";
    onceDialog(page, (d) => ((asked = d.message()), void d.accept()));
    await button.click();
    await expect(why.getByRole("status")).toContainText("Reset envoyé pendant 5 s");
    expect(asked).toContain("Control : Reset all (200–255)"); // the range sent, named
    expect(asked).toContain("autres plages Reset, non envoyées : Reset pan/tilt (150–199)"); // and the one left alone
    await expect(button).toBeDisabled(); // once at a time
    await expect(why).toContainText("U1.103 = 227", { timeout: 3000 }); // the middle of its Reset range, for a few seconds
    await expect(why).toContainText("U1.103 = 0", { timeout: 10000 }); // then protected again
    await expect(why.getByRole("status")).toHaveText("", { timeout: 3000 }); // the message goes with the window
    await expect(button).toBeEnabled();
    // a fixture running past 512: its last channel is shown as never sent
    await api(page, "venue.fixture.put", { fixture: { id: "late-head", name: "Tête tardive", manufacturer: "Test", model: "Reset Head", mode: "4 Channel", universe: 1, address: 510 } });
    await page.reload();
    await openPage(page, "Console DMX");
    const late = page.getByRole("region", { name: "Tête tardive" });
    await expect(late.locator(".ch.unsent")).toHaveCount(1);
    await expect(late.locator(".ch.unsent")).toContainText("513");
    await expect(late.locator(".ch.unsent .unsent-note")).toHaveText("non envoyé"); // written, not only hovered
    await expect(late.locator(".ch.unsent input")).toBeDisabled();
  } finally {
    await api(page, "dmx.release", {});
    for (const id of ["reset-head", "late-head"]) await api(page, "venue.fixture.delete", { id }).catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("venue: the fixture menu confirms reset for the exact fixture and reports the command response", async ({ page }) => {
  const calls: unknown[] = [];
  await page.route("**/commands/fixture.reset", async (route) => {
    calls.push(route.request().postDataJSON());
    await route.fulfill({ json: { result: { seconds: 5, warning: "Réinitialisation partielle (simulation)" } } });
  });
  await login(page);
  await api(page, "fixture.definition.add", { name: "test-reset-head.qxf", xml: resetHeadXml, replace: true });
  // Shares the first bar's address: resolving a Console channel would pick the wrong fixture.
  await api(page, "venue.fixture.put", { fixture: { id: "menu-reset-head", name: "Tête reset menu", manufacturer: "Test", model: "Reset Head", mode: "4 Channel", universe: 1, address: 16 } });
  try {
    await openPage(page, "Lieu");
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
    const reset = menu.getByRole("button", { name: "Réinitialiser l'appareil" });
    await page.getByRole("row").filter({ hasText: "Bar 1" }).press("Shift+F10");
    await expect(menu).toBeVisible();
    await expect(reset).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.getByRole("row").filter({ hasText: "Tête reset menu" }).press("Shift+F10");
    await expect(reset).toHaveClass(/danger/);
    await expect(menu).toContainText("pas pendant un chant");
    await reset.click();
    const asked = await dismissQuestion(page);
    expect(asked).toContain("Tête reset menu");
    expect(asked).toContain("Control : Reset all (200–255)");
    expect(asked).toContain("Reset pan/tilt (150–199)");
    expect(calls).toEqual([]);
    onceDialog(page, (d) => void d.accept());
    await reset.click();
    await expect(menu.getByRole("status").filter({ hasText: "Réinitialisation partielle (simulation)" })).toBeVisible();
    await expect(reset).toBeDisabled();
    const fixtures = (await api(page, "venue.fixture.list")) as { id: string; reset?: { signature: string } }[];
    const resetSignature = fixtures.find((f) => f.id === "menu-reset-head")?.reset?.signature;
    expect(resetSignature).toMatch(/^[a-f0-9]{64}$/);
    expect(calls).toEqual([{ id: "menu-reset-head", confirm: true, resetSignature }]);
  } finally {
    await api(page, "venue.fixture.delete", { id: "menu-reset-head" });
  }
});

test("DMX console: reset submits the preview signature and reports refusal without success feedback", async ({ page }) => {
  const calls: unknown[] = [];
  await page.route("**/commands/fixture.reset", async (route) => {
    calls.push(route.request().postDataJSON());
    await route.fulfill({ status: 422, json: { error: "Une réinitialisation de cet appareil est déjà en cours." } });
  });
  await login(page);
  await api(page, "fixture.definition.add", { name: "test-reset-head.qxf", xml: resetHeadXml, replace: true });
  await api(page, "venue.fixture.put", { fixture: { id: "console-reset-head", name: "Tête reset console", manufacturer: "Test", model: "Reset Head", mode: "4 Channel", universe: 1, address: 100 } });
  try {
    await openPage(page, "Console DMX");
    await page.getByRole("region", { name: "Tête reset console" }).getByRole("button", { name: "Pourquoi ce canal 103" }).click();
    const why = page.getByRole("region", { name: "Pourquoi ce canal 103" });
    onceDialog(page, (d) => void d.accept());
    await why.getByRole("button", { name: "Réinitialiser l'appareil" }).click();
    await expect(page.getByText("Une réinitialisation de cet appareil est déjà en cours.")).toBeVisible();
    await expect(why.getByRole("status")).toHaveText("");
    const explanation = (await api(page, "dmx.explain", { universe: 1, channel: 103 })) as { reset: { signature: string } };
    expect(explanation.reset.signature).toMatch(/^[a-f0-9]{64}$/);
    expect(calls).toEqual([{ id: "console-reset-head", confirm: true, resetSignature: explanation.reset.signature }]);
  } finally {
    await api(page, "venue.fixture.delete", { id: "console-reset-head" });
  }
});

test("DMX console: a reset refused after the universe was changed is not shown under the other universe", async ({ page }) => {
  let refuse: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (refuse = resolve));
  await page.route("**/commands/fixture.reset", async (route) => {
    await held;
    await route.fulfill({ status: 422, json: { error: "Réinitialisation refusée tard." } });
  });
  await login(page);
  await api(page, "fixture.definition.add", { name: "test-reset-head.qxf", xml: resetHeadXml, replace: true });
  await api(page, "venue.fixture.put", { fixture: { id: "console-reset-head", name: "Tête reset console", manufacturer: "Test", model: "Reset Head", mode: "4 Channel", universe: 1, address: 100 } });
  try {
    await openPage(page, "Console DMX");
    await page.getByRole("region", { name: "Tête reset console" }).getByRole("button", { name: "Pourquoi ce canal 103" }).click();
    const why = page.getByRole("region", { name: "Pourquoi ce canal 103" });
    onceDialog(page, (d) => void d.accept());
    const asked = page.waitForRequest("**/commands/fixture.reset");
    await why.getByRole("button", { name: "Réinitialiser l'appareil" }).click();
    await asked;
    await page.locator(".console select").selectOption("2");
    refuse();
    const answered = page.waitForResponse((r) => r.url().endsWith("/fixture.reset"));
    await answered;
    await page.waitForTimeout(400);
    await expect(page.getByText("Réinitialisation refusée tard.")).toHaveCount(0);
  } finally {
    await api(page, "venue.fixture.delete", { id: "console-reset-head" });
  }
});

test("venue: the fixture menu scrolls inside a narrow visual viewport, including after zoom", async ({ browser }) => {
  const context = await browser.newContext({
    baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR",
    viewport: { width: 320, height: 640 }, hasTouch: true, isMobile: true,
  });
  try {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await login(page);
    await openPage(page, "Lieu");
    const row = page.getByRole("row").filter({ hasText: "Lyre" });
    const name = row.getByText("Lyre", { exact: true });
    await name.scrollIntoViewIfNeeded();
    const bounds = (await name.boundingBox())!;
    const point = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await page.waitForTimeout(700);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
    const remove = menu.getByRole("button", { name: "Supprimer", exact: true });
    const fits = (target: Locator) => target.evaluate((element) => {
      const viewport = window.visualViewport!;
      const rect = element.getBoundingClientRect();
      return rect.left >= viewport.offsetLeft - 1 && rect.top >= viewport.offsetTop - 1 &&
        rect.right <= viewport.offsetLeft + viewport.width + 1 && rect.bottom <= viewport.offsetTop + viewport.height + 1;
    });
    await expect(menu).toBeVisible();
    await expect.poll(() => fits(menu)).toBe(true);
    await cdp.send("Emulation.setPageScaleFactor", { pageScaleFactor: 1.25 });
    await expect.poll(() => page.evaluate(() => window.visualViewport?.scale)).toBe(1.25);
    await expect.poll(() => fits(menu)).toBe(true);
    await remove.scrollIntoViewIfNeeded();
    await expect.poll(() => menu.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await expect.poll(() => fits(remove)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  } finally {
    await context.close();
  }
});

// ---- DMX console: who places a moving head's pan (the motion layer, T25)
test("DMX console: « Pourquoi ce canal » on a pan channel names who places the head and who is masked", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  await api(page, "venue.fixture.put", { fixture: { id: "why-head", name: "Lyre pourquoi", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 1, address: 104 } });
  await api(page, "look.put", { look: { id: "why-scene", name: "Scène pan", canvas, technique: { kind: "aucune" }, channels: { targets: [{ fixture: "why-head", offset: 0 }], steps: [[40]] } } });
  try {
    await openPage(page, "Console DMX");
    const head = page.getByRole("region", { name: "Lyre pourquoi" });
    await head.getByRole("button", { name: "Pourquoi ce canal 104" }).click();
    const why = page.getByRole("region", { name: "Pourquoi ce canal 104" });
    await expect(why.locator(".why-motion")).toHaveText("Couche Mouvement (pan) : position de repos (personne ne la réclame)");
    // a scene that writes the channel raw: it glides there, then holds the axis and is named as its source
    await api(page, "look.go", { id: "why-scene" });
    await expect(why.locator(".why-motion")).toContainText("look « Scène pan » · glisse de 50 % vers 16 %, encore", { timeout: 3000 });
    await expect(why.locator(".why-motion")).toHaveText("Couche Mouvement (pan) : look « Scène pan »", { timeout: 5000 });
    await expect(why).toContainText("Look à canaux bruts « Scène pan »");
    // the pad takes the head: the scene still writes the channel but no longer places it, and is said masked
    await api(page, "position.set", { fixtures: ["why-head"], pan: 0.8 });
    await expect(why.locator(".why-motion")).toHaveText("Couche Mouvement (pan) : position manuelle (pad, visée)", { timeout: 3000 });
    await expect(why.locator(".why-motion-masked")).toHaveText("Voudrait la déplacer : look « Scène pan » — masqué par : position manuelle (pad, visée)");
    await expect(why).not.toContainText("Look à canaux bruts");
    // sent home, the scene is released on this head: said so, not « masked by »
    await api(page, "position.home", { fixtures: ["why-head"] });
    await expect(why.locator(".why-motion")).toContainText("position de repos", { timeout: 3000 });
    await expect(why.locator(".why-motion-masked")).toHaveText("look « Scène pan » — relâché");
    // a Panic holds the head; handing it back lets it go to rest
    await api(page, "panic");
    await expect(why.locator(".why-motion")).toHaveText("Couche Mouvement (pan) : tenue après un Panic (la lyre reste où elle est)", { timeout: 3000 });
    await api(page, "position.release", { fixtures: ["why-head"] });
    await expect(why.locator(".why-motion")).toContainText("position de repos", { timeout: 3000 });
  } finally {
    await api(page, "panic.undo").catch(() => undefined);
    await api(page, "look.stop", { id: "why-scene" }).catch(() => undefined);
    await api(page, "position.release", {});
    await api(page, "look.delete", { id: "why-scene", force: true }).catch(() => undefined);
    await api(page, "venue.fixture.delete", { id: "why-head" }).catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("songs page: sections start their looks", async ({ page, desk, restore }) => {
  const errors = watchErrors(page);
  await login(page);
  await stopWhatStarts(desk, restore);
  await page.getByRole("button", { name: "Chants" }).click();
  await expect(page.getByText("Chant test")).toBeVisible();
  await page.locator("button.look", { hasText: "Refrain" }).click();
  await expect(page.locator("button.look", { hasText: "Refrain" })).toHaveClass(/on/);
  await page.getByRole("button", { name: "Feuille de conduite" }).click();
  await expect(page.locator("pre.monitor")).toContainText("Chant test");
  expect(errors).toEqual([]);
});

test("every page loads without errors, in French and English", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "9999"); // admin: Settings shows the roles
  for (const name of ["Show", "Lieu", "MIDI", "OSC", "Import", "Notes", "Réglages", "Chants", "Console DMX", "Live"]) {
    await openPage(page, name);
    await page.waitForTimeout(150);
    await page.screenshot({ path: `test-results/page-${name.replace(/\s/g, "-")}.png`, fullPage: true });
  }
  await openPage(page, "Réglages");
  await expect(page.locator(".users-table strong", { hasText: "Régisseur" })).toBeVisible();
  await openPage(page, "Notes");
  await expect(page.getByText("note de test")).toBeVisible();
  await openPage(page, "Import");
  await expect(page.getByText("Choisir un fichier .qxw")).toBeVisible();
  await openPage(page, "OSC");
  await expect(page.getByText("/light/panic", { exact: true })).toBeVisible();
  await page.locator("header select").selectOption("en");
  await expect(page.locator("nav.pages button", { hasText: "Settings" })).toBeVisible();
  await page.locator("header select").selectOption("fr");
  expect(errors).toEqual([]);
});

test("XY pad moves the heads and hands them back to the looks", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const pad = page.locator(".xy .pad");
  await expect(pad).toBeVisible();
  await expect(pad.getByTestId("xy-sent-dot")).toBeVisible();
  const box = (await pad.boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.75, box.y + box.height * 0.25);
  await expect(page.locator(".xy-position")).toHaveText("75 / 75");
  await expect.poll(async () => (await dmx(page, 2)).slice(0, 3)).toEqual([191, expect.any(Number), 191]); // pan, pan fine, tilt
  await expect(pad.getByTestId("xy-requested-dot")).toHaveCount(0); // arrived: the 16-bit read back is the same point
  await page.getByRole("button", { name: "Rendre la main", exact: true }).click();
  await expect.poll(async () => (await dmx(page, 2))[0]).toBe(128); // back to the centre
  await page.screenshot({ path: "test-results/xy.png", fullPage: true });
  expect(errors).toEqual([]);
});

test("look editor: create with a live preview, then paint steps", async ({ page, desk, restore }) => {
  const errors = watchErrors(page);
  await login(page);
  const own = "ui-test-damier"; // the look's id, made of its name: a free one, so the test never touches a look that was there
  expect(((await desk.call("look.list")) as { id: string }[]).some((l) => l.id === own), `a look «${own}» exists already: not ours to remove`).toBe(false);
  restore("look gone", async (d) => expect(((await d.call("look.list")) as { id: string }[]).some((l) => l.id === own)).toBe(false));
  expect(await activeLooks(desk), "looks are playing already: this test would stop them").toEqual([]);
  restore("look", (d) => d.call("look.delete", { id: own })); // registered first, so it runs after the stop below
  restore("look stopped", (d) => d.call("look.stop", { id: own }));
  await openPage(page, "Show");
  await page.getByRole("button", { name: "+ Nouveau look" }).click();
  const editor = page.locator(".look-editor");
  await editor.getByLabel("Nom", { exact: true }).fill("UI-test damier");
  await editor.getByLabel("Technique").selectOption("damier");
  await expect(editor.locator(".fields .colors input.swatch")).toHaveCount(2);
  await expect(editor.locator(".preview-row .cell")).toHaveCount(8); // server preview on the 8-cell canvas
  // an LED bar is one rectangle there too: its cells touch, two bars stay apart
  const stripCells = await editor.locator(".preview-row .cell").evaluateAll((cs) => cs.map((c) => ({ x: c.getBoundingClientRect().x, right: c.getBoundingClientRect().right, start: c.classList.contains("block-start") })));
  for (let i = 1; i < stripCells.length; i++) {
    const gap = stripCells[i]!.x - stripCells[i - 1]!.right;
    if (stripCells[i]!.start) expect(gap).toBeGreaterThan(1);
    else expect(Math.abs(gap)).toBeLessThan(0.6);
  }
  await expect(editor.locator(".preview-row .cell.free")).toHaveCount(0);
  await page.screenshot({ path: "test-results/look-editor.png", fullPage: true });
  await editor.getByRole("button", { name: "Enregistrer et lancer" }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.locator("button.look", { hasText: "UI-test damier" })).toHaveClass(/on/);
  await expect.poll(async () => (await dmx(page)).slice(3, 15).some((v) => v > 0)).toBe(true);

  // edit: raw steps, first cell painted « éteint »
  await page.getByRole("button", { name: "Modifier UI-test damier" }).click();
  await editor.getByLabel("Technique").selectOption("pas");
  await expect(editor.locator(".steps-editor .step-row .cell")).toHaveCount(8);
  // above the steps, the fixture behind each run of cells, each name right over its first square (the editor has one block row: the narrow selector only states it)
  const blocks = editor.locator(".steps-editor .step-blocks .block");
  await expect(blocks).toHaveText(["Bar 0", "Bar 1"]);
  const firstRow = editor.locator(".steps-editor .step-row:not(.step-blocks)").first().locator(".cell");
  for (const [block, cell] of [[0, 0], [1, 4]] as const) {
    const [b, c] = [(await blocks.nth(block).boundingBox())!, (await firstRow.nth(cell).boundingBox())!];
    expect(Math.abs(b.x - c.x)).toBeLessThan(1.5);
  }
  await editor.getByLabel("éteint").check();
  await editor.locator(".steps-editor .step-row .cell").first().dispatchEvent("pointerdown");
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  const look = (await api(page, "look.list", { brief: false })) as { id: string; technique: { kind: string; steps: string[][] } }[];
  const mine = look.find((l) => l.id === own)!;
  expect(mine.technique.kind).toBe("pas");
  expect(mine.technique.steps[0]![0]).toBe("-");
  await expect.poll(async () => (await dmx(page)).slice(3, 9)).toEqual([0, 0, 0, 255, 255, 255]); // head 1 off, head 2 white

  // the damier comes back from the earlier versions
  await page.getByRole("button", { name: "Modifier UI-test damier" }).click();
  await editor.locator("summary", { hasText: "Versions précédentes" }).click();
  onceDialog(page, (d) => void d.accept());
  await editor.locator(".versions li").first().getByRole("button", { name: "Restaurer" }).click();
  await expect(editor).toHaveCount(0);
  await expect
    .poll(async () => ((await api(page, "look.list")) as { id: string; technique: { kind: string } }[]).find((l) => l.id === own)!.technique.kind)
    .toBe("damier");
  expect(errors).toEqual([]);
});

test("illustrated raw ranges keep keyboard focus and follow the button while the look scrolls", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let missingReads = 0;
  await page.route("**/commands/library.gobo.get", (route) => {
    missingReads++;
    return route.fulfill({ json: { ok: true, result: { found: false } } });
  });
  const asset = { id: "e".repeat(64), format: "png" };
  const ranges = Array.from({ length: 16 }, (_, i) => ({
    name: `Motif ${i + 1}`, min: i * 16, max: i * 16 + 15,
    ...(i === 0 && { artwork: { reference: `light-gobos/${asset.id}.png`, asset } }),
  }));
  const channelNames = ["Gobos", "Prisme", "Focus", "Zoom", "Frost", "Macro", "Vitesse", "Mode"];
  await page.route("**/commands/venue.fixture.channels", (route) => route.fulfill({ json: {
    ok: true, result: [{ id: "wheel", name: "Roue", channels: channelNames.map((name, offset) => ({ name, offset, ...(offset === 0 && { ranges }) })) }],
  } }));
  await login(page);
  await openPage(page, "Show");
  await page.getByRole("button", { name: "+ Nouveau look" }).click();
  const editor = page.locator(".look-editor");
  await editor.getByLabel("Technique").selectOption("aucune");
  await editor.getByRole("checkbox", { name: /^Canaux bruts/ }).check();
  await editor.getByRole("checkbox", { name: "Roue" }).check();
  for (let offset = 0; offset < channelNames.length; offset++) {
    await editor.getByLabel("canal", { exact: true }).selectOption({ label: channelNames[offset]! });
    await editor.getByRole("button", { name: "+ Ajouter le canal" }).click();
  }
  const grid = editor.getByRole("region", { name: "Pas des canaux bruts" });
  const lastCell = grid.getByLabel("pas 1 · Roue · Mode", { exact: true });
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const scrollers = await grid.evaluate((el) => {
      const modal = el.closest(".modal-backdrop")!;
      return { gridOverflows: el.scrollWidth > el.clientWidth, modalOverflow: modal.scrollWidth - modal.clientWidth };
    });
    expect(scrollers).toEqual({ gridOverflows: true, modalOverflow: 0 });
    await grid.focus();
    // two frames after the reset: a key pressed in the very frame of a programmatic scroll can lose its keyboard scroll animation
    await grid.evaluate(async (el) => { el.scrollLeft = 0; await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))); });
    await grid.press("ArrowRight");
    await expect.poll(() => grid.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    await lastCell.focus();
    await expect(lastCell).toBeInViewport({ ratio: 1 });
    expect(await grid.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    const addStep = editor.getByRole("button", { name: "+ Ajouter un pas" });
    await addStep.evaluate((el) => el.scrollIntoView({ block: "center" })); // not scrollIntoViewIfNeeded: a button cut by a pixel counts as seen
    await expect(addStep).toBeInViewport({ ratio: 1 });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const trigger = editor.getByRole("button", { name: /pas 1 · Roue · Gobos · fonction/ });
  await trigger.scrollIntoViewIfNeeded();
  await trigger.press("Enter");
  const picker = editor.getByRole("dialog", { name: "pas 1 · Roue · Gobos · fonction" });
  const search = picker.getByRole("searchbox");
  const last = picker.getByRole("button", { name: /Motif 16/ });
  await expect(search).toBeFocused();
  await expect(picker.getByRole("button", { name: /^Motif 1 / }).locator(".range-artwork")).toHaveText("–");
  expect(missingReads).toBe(1);
  expect(await search.evaluate((el) => el.clientWidth / el.parentElement!.clientWidth)).toBeGreaterThan(0.9);
  await search.press("ArrowDown");
  await page.keyboard.press("End");
  await expect(last).toBeFocused();
  expect(await picker.locator(".search-list").evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await last.press("Tab");
  await expect(search).toBeFocused();
  await search.press("Shift+Tab");
  await expect(last).toBeFocused();

  const moved = await trigger.evaluate((el) => {
    const modal = el.closest(".modal-backdrop")!;
    const before = modal.scrollTop;
    modal.scrollTop += before > 95 ? -95 : 95;
    return Math.abs(modal.scrollTop - before);
  });
  expect(moved).toBeGreaterThan(20);
  const expectAnchored = () => expect.poll(() => trigger.evaluate((el) => {
    const menu = el.parentElement!.querySelector(".mode-menu")!.getBoundingClientRect();
    const button = el.getBoundingClientRect();
    const expectedTop = button.bottom + 4 + menu.height + 8 > innerHeight ? Math.max(8, button.top - 4 - menu.height) : button.bottom + 4;
    return Math.abs(menu.top - expectedTop);
  })).toBeLessThan(2);
  await expectAnchored();
  // A preview arriving before the controls moves the trigger without scrolling the modal.
  const shifted = await trigger.evaluate((el) => {
    const before = el.getBoundingClientRect().top;
    el.closest<HTMLElement>(".modal-backdrop")!.style.overflowAnchor = "none";
    el.closest<HTMLElement>(".look-editor")!.style.paddingTop = "105px";
    return el.getBoundingClientRect().top - before;
  });
  expect(shifted).toBeGreaterThan(90);
  await expectAnchored();
  await last.press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(editor.getByLabel("pas 1 · Roue · Gobos", { exact: true })).toHaveValue("0"); // a wheel with no open slot starts at 0, never on its last byte

  // Switch steps by pointer. The old search must neither stay open nor steal focus from the new one.
  await page.setViewportSize({ width: 1280, height: 1100 });
  await editor.getByRole("button", { name: "+ Ajouter un pas" }).click();
  const second = editor.getByRole("button", { name: /pas 2 · Roue · Gobos · fonction/ });
  const secondPicker = editor.getByRole("dialog", { name: "pas 2 · Roue · Gobos · fonction" });
  await second.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await second.click();
  await expect(secondPicker.getByRole("searchbox")).toBeFocused();
  await trigger.click();
  await expect(secondPicker).toHaveCount(0);
  await expect(second).toHaveAttribute("aria-expanded", "false");
  await expect(search).toBeFocused();
  await expect(picker.getByRole("button", { name: /^Motif 1 / }).locator(".range-artwork")).toHaveText("–");
  await picker.getByRole("button", { name: /^Motif 3 / }).click();
  await expect(editor.locator(".mode-menu")).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(editor.getByLabel("pas 1 · Roue · Gobos", { exact: true })).toHaveValue("32");
  await expect(editor.getByLabel("pas 2 · Roue · Gobos", { exact: true })).toHaveValue("0");
  await second.click();
  await secondPicker.getByRole("searchbox").press("Escape");
  await expect(editor.locator(".mode-menu")).toHaveCount(0);
  await expect(second).toBeFocused();
  expect(missingReads).toBe(1);
});

test("machine button: a look with raw channels and no colour", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  await openPage(page, "Show");
  await page.getByRole("button", { name: "+ Nouveau look" }).click();
  const editor = page.locator(".look-editor");
  await editor.getByLabel("Nom", { exact: true }).fill("Machine");
  await editor.getByLabel("Technique").selectOption("aucune");
  await editor.getByRole("checkbox", { name: /^Canaux bruts/ }).check();
  await editor.getByRole("checkbox", { name: "Bar 0" }).check();
  await editor.getByLabel("canal", { exact: true }).selectOption({ label: "Program" });
  await editor.getByRole("button", { name: "+ Ajouter le canal" }).click();
  // a channel cut into functions offers them by name: the value goes to the start of the range
  await editor.getByLabel("pas 1 · Bar 0 · Program · fonction").selectOption({ label: "Sound Control (192–255)" });
  await expect(editor.getByLabel("pas 1 · Bar 0 · Program", { exact: true })).toHaveValue("192");
  await editor.getByLabel("pas 1 · Bar 0 · Program", { exact: true }).fill("200");
  await expect(editor.getByLabel("pas 1 · Bar 0 · Program · fonction")).toHaveValue("2"); // still « Sound Control »
  await page.screenshot({ path: "test-results/look-raw-channels.png", fullPage: true });
  await editor.getByRole("button", { name: "Enregistrer et lancer" }).click();
  // a machine channel alone lights nothing: the server says so (look.go warnings) and the editor stays open to read it
  await expect(editor.getByTestId("look-saved-warnings")).toContainText("n'éclaire pas seul");
  await editor.getByTestId("look-saved-close").click();
  await expect(editor).toHaveCount(0);
  await expect.poll(async () => (await dmx(page))[2]).toBe(200);
  const mine = ((await api(page, "look.list", { brief: false })) as { id: string; channels?: unknown }[]).find((l) => l.id === "machine")!;
  expect(mine.channels).toEqual({ targets: [{ fixture: "bar-0", offset: 2 }], steps: [[200]] });
  await api(page, "look.stopall");
  await expect.poll(async () => (await dmx(page))[2]).toBe(0);
  await api(page, "look.delete", { id: "machine", force: true });
  expect(errors).toEqual([]);
});

test("look editor: in a window, cells in the canvas's order by default, the stage's order on demand, the preview played on the stage", async ({ page, desk, restore }) => {
  const errors = watchErrors(page);
  await login(page);
  const own = "ui-test-ordre-scene"; // the look's own id, free
  const fixtures = (await desk.call("venue.fixture.list")) as { id: string; position?: object }[]; // as found, saved before the first change
  const before = Object.fromEntries(fixtures.map((f) => [f.id, f]));
  expect(((await desk.call("look.list")) as { id: string }[]).some((l) => l.id === own), `a look «${own}» exists already: not ours to remove`).toBe(false);
  restore("bars back", async (d) => expect(((await d.call("venue.fixture.list")) as { id: string }[]).filter((f) => f.id.startsWith("bar-"))).toEqual(fixtures.filter((f) => f.id.startsWith("bar-"))));
  for (const id of ["bar-0", "bar-1"]) restore(id, (d) => d.call("venue.fixture.put", { fixture: before[id] })); // one step each: a refusal on one never stops the other
  restore("look", (d) => d.call("look.delete", { id: own }));
  // Bar 1 on the jardin side of Bar 0
  const place = (id: string, x: number) => desk.call("venue.fixture.put", { fixture: { ...before[id], position: { x, y: 1, z: 0.3 } } });
  await place("bar-0", 2);
  await place("bar-1", -2);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string; cells: number }[]).find((c) => c.cells === 8)!;
  await desk.call("look.put", { look: { id: own, name: "Ordre scène", canvas: canvas.id, technique: { kind: "pas", steps: [Array.from({ length: 8 }, () => "-")] } } });
  await openPage(page, "Show");
  await page.getByRole("button", { name: "Modifier Ordre scène" }).click();
  const editor = page.getByRole("dialog", { name: "Ordre scène" }); // over the page, wherever the list was
  // the canvas's order by default (decision of 2026-11-22), the stage's order on demand
  await expect(editor.locator(".cells-view .step-blocks .block")).toHaveText(["Bar 0", "Bar 1"]);
  await expect(editor.locator(".steps-editor .step-blocks .block")).toHaveText(["Bar 0", "Bar 1"]);
  await editor.getByLabel("dans l'ordre de la scène").check();
  await expect(editor.locator(".cells-view .step-blocks .block")).toHaveText(["Bar 1", "Bar 0"]); // from jardin to cour
  await expect(editor.locator(".steps-editor .step-blocks .block")).toHaveText(["Bar 1", "Bar 0"]);
  await expect(editor.locator(".preview-row .cell.block-start")).toHaveCount(1); // a separator where Bar 0 begins
  // the first square shown is Bar 1's first head: canvas cell 4
  await editor.locator(".steps-editor .step-row:not(.step-blocks)").first().locator(".cell").first().dispatchEvent("pointerdown");
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  const saved = ((await api(page, "look.get", { id: own })) as { technique: { steps: string[][] } }).technique.steps[0]!;
  expect(saved.findIndex((c) => c !== "-")).toBe(4);
  // opened again: the canvas's order, and the preview on the stage plan
  await page.getByRole("button", { name: "Modifier Ordre scène" }).click();
  await expect(editor.getByLabel("dans l'ordre de la scène")).not.toBeChecked();
  await expect(editor.locator(".cells-view .step-blocks .block")).toHaveText(["Bar 0", "Bar 1"]);
  await editor.getByRole("button", { name: "Visualiser" }).click();
  await expect(editor.locator(".stage-plan")).toBeVisible();
  // cell 4 was painted: it lights Bar 1's first head on the plan, and no other head of either bar
  const heads = (id: string) => editor.locator(`.stage-plan g.fixture[data-fixture="${id}"] > g > rect:not(.selection):not(.strobe-outline):not(.bar-outline)`);
  const fills = (id: string) => heads(id).evaluateAll((rs) => rs.map((r) => r.getAttribute("fill") ?? ""));
  const painted = saved[4]!.toLowerCase(); // the colour of cell 4, as saved
  expect(painted).toMatch(/^#[0-9a-f]{6}$/);
  expect(painted).not.toBe("#000000");
  await expect.poll(() => fills("bar-1")).toEqual([painted, "#000000", "#000000", "#000000"]);
  expect(await fills("bar-0")).toEqual(["#000000", "#000000", "#000000", "#000000"]);
  await page.screenshot({ path: "test-results/look-editor-stage.png", fullPage: true });
  await editor.getByRole("button", { name: "Fermer" }).click();
  await expect(editor).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("look editor: random choices, as for the order of the steps", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Show");
  await page.getByRole("button", { name: "+ Nouveau look" }).click();
  const editor = page.locator(".look-editor");
  await editor.getByLabel("Nom", { exact: true }).fill("Hasard");
  await editor.getByLabel("Technique").selectOption("palette");
  await editor.getByLabel("Tirage au hasard").check();
  await expect(editor.getByLabel("Tirage au hasard")).toBeChecked();
  await editor.getByLabel("Mouvement (lyres)").check();
  await editor.getByRole("combobox", { name: /^Forme/ }).selectOption("aleatoire");
  await editor.getByLabel("Ordre mélangé").check();
  await expect(editor.locator(".preview-row .cell")).toHaveCount(8);
  await page.screenshot({ path: "test-results/look-random.png", fullPage: true });
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  const mine = ((await api(page, "look.list", { brief: false })) as { id: string; technique: { kind: string; random?: boolean }; move?: { shape: string; shuffle?: boolean } }[]).find((l) => l.id === "hasard")!;
  expect(mine.technique).toMatchObject({ kind: "palette", random: true });
  expect(mine.move).toMatchObject({ shape: "aleatoire", shuffle: true });
  await api(page, "look.delete", { id: "hasard", force: true });
  expect(errors).toEqual([]);
});

test("settings: DJ software connected over OS2L, its tempo and its buttons", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const status = (await api(page, "os2l.status")) as { port: number };
  const before = (await api(page, "tempo.get")) as { bpm: number; source: string };
  await api(page, "tempo.set", { source: "manual" }); // the server starts on the MIDI clock, silent here: the DJ would take over anyway
  const { connect } = await import("node:net");
  const dj = connect(status.port, "127.0.0.1");
  await new Promise((r) => dj.once("connect", r));
  await openPage(page, "Réglages");
  const section = page.locator(".os2l");
  await expect(section).toContainText(`:${status.port}`); // the address to give VirtualDJ
  dj.write(JSON.stringify({ evt: "beat", change: true, pos: 1, bpm: 127, strength: 0.4 }));
  dj.write(JSON.stringify({ evt: "btn", name: "breath", state: "on" }));
  await expect(section).toContainText("127.0 BPM", { timeout: 6000 });
  await expect(section).toContainText("breath (on)");
  await expect.poll(async () => ((await api(page, "tempo.get")) as { source: string }).source).toBe("os2l");
  await expect.poll(async () => ((await api(page, "look.list")) as { id: string; active: boolean }[]).find((l) => l.id === "breath")?.active).toBe(true);
  dj.destroy();
  await api(page, "look.stopall");
  await api(page, "tempo.set", { bpm: before.bpm, source: before.source });
  expect(errors).toEqual([]);
});

test("AbleSet: followed from the MIDI page, says when it does not answer", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "MIDI");
  const follow = page.getByLabel("Suivre AbleSet");
  await follow.click();
  await expect(follow).toBeChecked();
  await expect(page.locator(".ableset")).toContainText("AbleSet ne répond pas"); // none on the test machine
  expect(((await api(page, "ableset.status")) as { enabled: boolean }).enabled).toBe(true);
  await follow.click();
  await expect(follow).not.toBeChecked();
  expect(((await api(page, "ableset.status")) as { enabled: boolean }).enabled).toBe(false);
  expect(errors).toEqual([]);
});

test("AbleSet answering: a song is sent there from the Chants page", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  // a fake AbleSet on a free port the server is pointed to: its heartbeat to whoever subscribes, and the jumps it gets
  const { createSocket } = await import("node:dgram");
  const { decodeOsc, encodeOsc } = await import("../../src/plugins/light/osc/codec.js");
  // the server's own port, put back afterwards: read before the socket exists, so a failed read leaves nothing open
  const before = (await api(page, "ableset.status")) as { port: number };
  const ableset = createSocket("udp4");
  const jumps: string[] = [];
  let beat: NodeJS.Timeout | undefined;
  ableset.on("message", (buf, rinfo) => {
    for (const m of decodeOsc(buf)) {
      if (m.address === "/setlist/jumpToSong") jumps.push(String(m.args[0] as string | number));
      if (m.address !== "/subscribe" || beat) continue;
      const arg = m.args[1];
      const port = typeof arg === "number" ? arg : (arg as { value: number }).value;
      beat = setInterval(() => ableset.send(encodeOsc({ address: "/heartbeat", args: [] }), port, rinfo.address), 500);
    }
  });
  // on a port of its own: another suite running at the same time has its fake AbleSet too
  await new Promise<void>((r) => ableset.bind(0, "127.0.0.1", r));
  try {
    await api(page, "ableset.configure", { enabled: true, host: "127.0.0.1", port: ableset.address().port });
    await openPage(page, "Chants");
    const send = page.getByRole("button", { name: "AbleSet Chant test" });
    await expect(send).toBeVisible({ timeout: 8000 });
    await send.click();
    await expect.poll(() => jumps).toEqual(["Chant test"]);
  } finally {
    if (beat) clearInterval(beat);
    ableset.close();
    await api(page, "ableset.configure", { enabled: false, port: before.port });
  }
  expect(errors).toEqual([]);
});

test("a DJ's numbered command (OS2L) mapped to the grand master, from the MIDI page", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "MIDI");
  await page.getByRole("button", { name: "+ Nouveau mapping" }).click();
  const editor = page.locator(".mapping-editor");
  await editor.getByLabel("Source").selectOption("os2l");
  await expect(editor.getByLabel("Canal")).toHaveCount(0); // a DJ command has no MIDI channel
  await editor.getByLabel("Commande DJ n° (0-127)").fill("7");
  await editor.getByLabel("Action").selectOption("grandmaster");
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.locator(".midi table tr", { hasText: "DJ (OS2L) n° 7" })).toBeVisible();
  const { port } = (await api(page, "os2l.status")) as { port: number };
  const { connect } = await import("node:net");
  const dj = connect(port, "127.0.0.1");
  await new Promise((r) => dj.once("connect", r));
  try {
    dj.write(JSON.stringify({ evt: "cmd", id: 7, param: 0.25 }));
    await expect.poll(async () => Math.round(((await api(page, "show.settings")) as { grandMaster: number }).grandMaster * 100)).toBe(25);
  } finally {
    dj.destroy();
    await api(page, "grandmaster.set", { level: 1 });
    const mapping = ((await api(page, "midi.mapping.list")) as { id: string; input: { port?: string } }[]).find((m) => m.input.port === "OS2L");
    if (mapping) await api(page, "midi.mapping.delete", { id: mapping.id });
  }
  expect(errors).toEqual([]);
});

test("MIDI page: the RTP-MIDI sessions of the network, joined, kept, or by address", async ({ page }) => {
  const errors = watchErrors(page);
  // the network is played by the test: no Bonjour, no session leaves this machine
  const sent: [string, unknown][] = [];
  await page.route("**/api/plugins/light/commands/midi.status", async (route) => {
    const real = (await (await route.fetch()).json()) as { result: { rtp: object; profileConfig: { rtp: object } } };
    real.result.rtp = { enabled: true, port: 5006, wanted: 5004, peers: [] };
    real.result.profileConfig.rtp = { enabled: true, port: 5004, name: "light-mcp-server" };
    await route.fulfill({ json: real });
  });
  await page.route("**/api/plugins/light/commands/midi.rtp.sessions", (route) =>
    route.fulfill({
      json: {
        ok: true,
        result: {
          sessions: [
            { name: "light-mcp-server", host: "regie", address: "192.0.2.9", port: 5006, connected: false, kept: false, self: true },
            { name: "iPad de scène", host: "ipad", address: "192.0.2.21", port: 5004, connected: false, kept: false, self: false },
            // an interface announcing a session per port: folded
            ...[1, 2, 3, 4, 5].map((n) => ({ name: `Interface-0${n}`, host: "interface", address: "192.0.2.40", port: 5002 + 2 * n, connected: false, kept: false, self: false })),
          ],
        },
      },
    }),
  );
  for (const name of ["midi.rtp.connect", "midi.rtp.keep", "midi.rtp.disconnect"])
    await page.route(`**/api/plugins/light/commands/${name}`, (route) => (sent.push([name, route.request().postDataJSON()]), route.fulfill({ json: { ok: true, result: {} } })));
  await login(page);
  await openPage(page, "MIDI");
  const panel = page.locator("section.rtp");
  await expect(panel).toContainText("Session de la régie « light-mcp-server » · port 5006");
  await expect(panel).toContainText("le port 5004 est pris");
  const iface = panel.locator("details.rtp-device");
  await expect(iface.locator("summary")).toContainText("interface 192.0.2.40 · 5 session(s)");
  await expect(iface.getByRole("listitem").first()).toBeHidden(); // folded until opened
  await iface.locator("summary").click();
  await expect(iface.getByRole("listitem")).toHaveCount(5);
  await expect(panel.getByRole("listitem")).toHaveCount(6); // this stage's own session is not offered
  await expect(panel.locator(".rtp-device", { hasText: "iPad de scène" })).toContainText("ipad 192.0.2.21 · 1 session(s)");
  const ipad = panel.getByRole("listitem").filter({ hasText: "iPad de scène" });
  await expect(ipad).toContainText(":5004");
  await ipad.getByRole("button", { name: "Connecter" }).click();
  await expect.poll(() => sent.length).toBe(1);
  await ipad.getByRole("checkbox", { name: "toujours" }).click(); // shown as the server says: the (played) network keeps it unticked
  await expect.poll(() => sent.length).toBe(2);
  await panel.getByLabel("adresse:port").fill("192.0.2.30:5008");
  await panel.getByRole("button", { name: "Connecter" }).last().click();
  await expect.poll(() => sent.length).toBe(3);
  expect(sent).toEqual([
    ["midi.rtp.connect", { name: "iPad de scène" }],
    ["midi.rtp.connect", { name: "iPad de scène", keep: true }],
    ["midi.rtp.connect", { address: "192.0.2.30", port: 5008 }],
  ]);
  await page.screenshot({ path: "test-results/midi-rtp.png", fullPage: true });
  expect(errors).toEqual([]);
});

test("settings: choose a universe's outputs, Art-Net, sACN, DMX USB", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Réglages");
  const row = page.locator(".routes .route", { hasText: "Univers 2" });
  const artnet = page.getByLabel("Univers 2 · Art-Net");
  await expect(artnet).toHaveValue("1");
  await expect(page.getByLabel("Univers 2 · sACN")).toHaveCount(0); // not ticked: no field
  await artnet.fill("5");
  await row.getByRole("checkbox", { name: "sACN" }).check();
  await expect(page.getByLabel("Univers 2 · sACN")).toHaveValue("2"); // offered: the same number
  // a route saved with targets is sent to the chosen nodes only; the one chosen is listed, even unseen
  await expect(row.getByRole("radio", { name: "nodes choisies" })).toBeChecked();
  await expect(row.locator(".send-nodes li", { hasText: "127.0.0.2" })).toContainText("pas vue sur le réseau");
  await expect(row.getByRole("checkbox", { name: /127\.0\.0\.2/ })).toBeChecked();
  await row.screenshot({ path: "test-results/settings-route-nodes.png" });
  const asked: string[] = [];
  onDialog(page, (d) => (asked.push(d.message()), void d.accept()));
  await row.getByRole("button", { name: "Enregistrer" }).click();
  await expect.poll(async () => ((await api(page, "output.status")) as { config: { routes: unknown[] } }).config.routes[1]).toEqual({ universe: 2, artnet: { portAddress: 5, send: "nodes", targets: ["127.0.0.2"] }, sacn: { universe: 2 } });
  expect(asked[0]).toContain("tout de suite");
  await expect(row.getByRole("button", { name: "Enregistrer" })).toHaveCount(0);
  // DMX USB only: Art-Net and sACN unticked, the (fake) FTDI interface ticked, as a USB Pro
  await row.getByRole("checkbox", { name: "Art-Net" }).uncheck();
  await row.getByRole("checkbox", { name: "sACN" }).uncheck();
  await row.getByRole("checkbox", { name: "DMX USB" }).check();
  await expect(page.getByLabel("Univers 2 · DMX USB")).toHaveValue(/usbserial-TEST1/);
  await page.getByLabel("Univers 2 · type d'interface").selectOption("pro");
  await row.getByRole("button", { name: "Enregistrer" }).click();
  await expect.poll(async () => ((await api(page, "output.status")) as { config: { routes: { usb?: { kind: string } }[] } }).config.routes[1]).toEqual({ universe: 2, usb: { path: expect.stringMatching(/usbserial-TEST1$/), kind: "pro" } });
  await expect(page.locator("ul.usb li")).toContainText(/usbserial-TEST1 \(USB Pro\) · envoie$/);
  await page.screenshot({ path: "test-results/settings-routes.png", fullPage: true });
  // back as it was, by the command
  await api(page, "output.route", { universe: 2, artnet: { portAddress: 1 }, sacn: null, usb: null });
  await expect(artnet).toHaveValue("1");
  await expect(page.locator("ul.usb")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("settings: a banner says when an Art-Net route reaches nobody, and offers broadcast first, then the node found", async ({ page }) => {
  const errors = watchErrors(page);
  // output.status is given what a dead target looks like (the test server has no node, and loopback sends never fail)
  await page.route("**/api/plugins/light/commands/output.status", async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { result: { coverage: object; destinations: { universe: number; artnet?: string[] }[] } };
    body.result.coverage = { ...body.result.coverage, misdirected: [{ universe: 1, portAddress: 0, targets: ["127.0.0.2"], nodes: [{ key: "198.51.100.7#0", ip: "198.51.100.7", shortName: "Node scène" }] }] };
    // universe 2 goes to a broadcast address the network refuses: the loopback /8 one (127.0.0.255 is a host there)
    body.result.destinations = body.result.destinations.map((d) => (d.universe === 2 ? { ...d, artnet: ["127.255.255.255"] } : d));
    Object.assign(body.result, {
      sendHealth: { windowSeconds: 10, hosts: [{ host: "127.0.0.2", sends: 100, errors: 90, failing: true }, { host: "127.255.255.255", sends: 50, errors: 50, failing: true }] },
      outOfSubnet: ["198.51.100.7"],
    });
    await route.fulfill({ response: res, json: body });
  });
  const routed: unknown[] = [];
  await page.route("**/api/plugins/light/commands/output.route", async (route) => {
    routed.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, result: {} } }); // the machine config stays as it is
  });
  const asked: string[] = [];
  onDialog(page, (d) => (asked.push(d.message()), void d.accept()));
  await login(page);
  await openPage(page, "Réglages");
  await expect(page.getByRole("status").filter({ hasText: "Art-Net" })).toHaveCount(2);
  const banner = page.locator(".reach", { hasText: "Univers 1" }); // its two reasons in one banner
  await expect(banner).toHaveAttribute("role", "status");
  await expect(banner).toContainText("Univers 1 → Art-Net 0");
  await expect(banner).toContainText("les envois vers 127.0.0.2 échouent");
  await expect(banner.locator("small[aria-live=off]")).toContainText("(sur 100, 90 en erreur"); // the counters stay out of the live region
  await expect(banner).toContainText("cette adresse ne répond plus");
  await expect(banner).toContainText("la node répond peut-être depuis 198.51.100.7");
  await banner.screenshot({ path: "test-results/settings-reach.png" });
  // broadcast first, as the primary action; the node found after it, marked out of this machine's subnet
  const actions = banner.getByRole("button");
  await expect(actions.first()).toHaveText("Passer en broadcast");
  await expect(actions.first()).toHaveClass(/primary/);
  await expect(actions.nth(1)).toContainText("Recibler vers la node Node scène (198.51.100.7)");
  await expect(actions.nth(1)).toContainText("hors du sous-réseau");
  await actions.nth(1).click();
  await expect.poll(() => routed.length).toBe(1);
  expect(routed[0]).toEqual({ universe: 1, artnet: { portAddress: 0, send: "nodes", targets: ["198.51.100.7"] } });
  expect(asked[0]).toContain("vers 198.51.100.7"); // the confirmation names the IP aimed at
  await actions.first().click();
  await expect.poll(() => routed.length).toBe(2);
  expect(routed[1]).toEqual({ universe: 1, artnet: { portAddress: 0, send: "broadcast" } });
  expect(asked[1]).toContain("tout le réseau");
  // a broadcast address failing: the network refuses the sends, and broadcast is no way out
  const refused = page.locator(".reach", { hasText: "Univers 2" });
  await expect(refused).toContainText("le réseau refuse les envois vers 127.255.255.255");
  await expect(refused).not.toContainText("la node répond peut-être");
  await expect(refused.getByRole("button", { name: "Passer en broadcast" })).toHaveCount(0);
  expect(asked.length).toBe(2); // each change of the machine config is confirmed first
  expect(errors).toEqual([]);
});

test("automatic presets light a venue in one click", async ({ page }) => {
  const errors = watchErrors(page);
  onDialog(page, (d) => void d.accept());
  await login(page);
  await openPage(page, "Show");
  await page.getByRole("button", { name: "★ Presets automatiques" }).click();
  const auto = page.locator("button.look", { hasText: "Blanc chaud" });
  await expect(auto).toBeVisible();
  await auto.click();
  await expect(auto).toHaveClass(/on/);
  await expect.poll(async () => (await dmx(page)).slice(3, 15).some((v) => v > 0)).toBe(true);
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("song editor: sections, timeline, grid fill, then a setlist", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Chants");
  await page.getByRole("button", { name: "+ Nouveau chant" }).click();
  const editor = page.locator(".song-editor");
  await editor.getByLabel("Titre").fill("Mon chant");
  // the song's intentions are picked (T15b: stored by id, shown by label)
  const moods = editor.locator(".theme-picker").getByRole("searchbox");
  for (const word of ["joie", "louange"]) {
    await moods.fill(word);
    await moods.press("Enter");
  }
  await expect(editor.locator(".theme-chips .chip")).toHaveText([/Joie/, /Louange/]);
  await editor.getByLabel("look 1").selectOption("checker");
  await editor.getByRole("button", { name: "+ Section" }).click();
  await editor.getByLabel("Section 2", { exact: true }).fill("Refrain");
  await editor.locator("table.sections tbody tr").nth(1).locator("input[type=number]").first().fill("16");
  await expect(editor.locator(".timeline .block")).toHaveCount(2);
  await expect(editor.locator(".timeline .block.empty")).toHaveText("Refrain"); // no look yet
  await page.screenshot({ path: "test-results/song-editor.png", fullPage: true });
  await editor.getByRole("button", { name: "Remplir la grille" }).click();
  await expect(editor.locator(".timeline .block.empty")).toHaveCount(0); // the grid proposed a look
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  const songs = (await api(page, "song.list")) as { id: string; sections: { name: string; look?: string; bars: number }[] }[];
  const mine = songs.find((x) => x.id === "mon-chant")!;
  expect(mine.sections.map((x) => [x.name, x.bars])).toEqual([["Intro", 8], ["Refrain", 16]]);
  expect(mine.sections[0]!.look).toBe("checker");
  expect(mine.sections[1]!.look).toBeTruthy();
  await expect(page.locator("section.song", { hasText: "Mon chant" }).locator("button.look")).toHaveCount(2);

  await page.getByRole("button", { name: "+ Nouvelle setlist" }).click();
  const sl = page.locator(".setlist-editor");
  await sl.getByLabel("Nom").fill("Ma setlist");
  await sl.getByLabel("Ajouter un chant").selectOption("mon-chant");
  await sl.getByLabel("Ajouter un chant").selectOption("chant");
  await sl.locator(".setlist-songs li").nth(1).getByRole("button", { name: "↑" }).click();
  await sl.getByRole("button", { name: "Enregistrer" }).click();
  await expect(sl).toHaveCount(0);
  const lists = (await api(page, "setlist.list")) as { id: string; songs: string[] }[];
  expect(lists.find((l) => l.id === "ma-setlist")!.songs).toEqual(["chant", "mon-chant"]);
  expect(errors).toEqual([]);
});

test("song editor: the tempo heard in a recording fills the BPM", async ({ page }) => {
  const errors = watchErrors(page);
  // a 20 s recording at 124 BPM: clicks on a soft noise, 16-bit WAV
  const rate = 22050;
  const samples = new Int16Array(20 * rate);
  let seed = 7;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (let i = 0; i < samples.length; i++) samples[i] = Math.round(300 * noise());
  for (let k = 0; (k * 60 * rate) / 124 < samples.length; k++) {
    const start = Math.round((k * 60 * rate) / 124);
    for (let i = 0; i < 600 && start + i < samples.length; i++) samples[start + i] = Math.max(-32767, Math.min(32767, samples[start + i]! + Math.round(20000 * noise() * Math.exp(-i / 130))));
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + samples.byteLength, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples.byteLength, 40);
  await login(page);
  await openPage(page, "Chants");
  await page.getByRole("button", { name: "+ Nouveau chant" }).click();
  const editor = page.locator(".song-editor");
  await editor.getByLabel("Tempo depuis un fichier audio").setInputFiles({ name: "chant.wav", mimeType: "audio/wav", buffer: Buffer.concat([header, Buffer.from(samples.buffer)]) });
  const found = editor.locator(".tempo-audio strong");
  await expect(found).toContainText("BPM", { timeout: 10_000 });
  const bpm = Number(((await found.textContent()) ?? "").replace(/[^\d.]/g, ""));
  expect(bpm).toBeGreaterThan(123.7);
  expect(bpm).toBeLessThan(124.3);
  await editor.getByRole("button", { name: "Utiliser" }).click();
  expect(Number(await editor.getByLabel("BPM").inputValue())).toBe(bpm);
  expect(errors).toEqual([]);
});

test("song editor: the sections heard in a recording become the song's sections", async ({ page }) => {
  const errors = watchErrors(page);
  // 8 soft bars, 16 loud and bright, 8 soft, at 100 BPM, as a 16-bit WAV
  const rate = 22050;
  const bar = (60 / 100) * 4;
  let seed = 3;
  const noise = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const samples = new Float32Array(Math.round((0.37 + 32 * bar + 0.5) * rate));
  let low = 0;
  for (let i = 0; i < samples.length; i++) {
    const b = Math.floor((i / rate - 0.37) / bar);
    low = 0.97 * low + 0.03 * noise();
    samples[i] = b >= 8 && b < 24 ? 0.25 * noise() : 0.6 * low;
  }
  for (let k = 0; (k * 60) / 100 < 32 * bar; k++) {
    const start = Math.round((0.37 + (k * 60) / 100) * rate);
    for (let i = 0; i < 0.03 * rate && start + i < samples.length; i++) samples[start + i]! += 0.8 * noise() * Math.exp(-i / (0.006 * rate));
  }
  const pcm = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(v * 32767))), i * 2));
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  await login(page);
  await openPage(page, "Chants");
  await page.getByRole("button", { name: "+ Nouveau chant" }).click();
  const editor = page.locator(".song-editor");
  await editor.getByLabel("Tempo depuis un fichier audio").setInputFiles({ name: "chant.wav", mimeType: "audio/wav", buffer: Buffer.concat([header, pcm]) });
  await expect(editor.locator(".tempo-audio")).toContainText("Sections entendues : 8 + 16 + 8 mesures", { timeout: 10_000 });
  await editor.getByRole("button", { name: "Utiliser ces sections" }).click();
  await expect(editor.getByLabel("Section 2", { exact: true })).toHaveValue("Partie 2");
  await expect(editor.locator("table.sections tbody tr")).toHaveCount(3);
  expect(errors).toEqual([]);
});

test("timeline action: placed in the song editor, fired by ▶ playback", async ({ page, desk, restore }) => {
  const errors = watchErrors(page);
  await login(page);
  // the preconditions come first, before anything is changed: no song plays (the test would stop it)
  const transport = async (d: Desk) => ((await d.call("song.state")) as { transport?: { playing: boolean } }).transport?.playing ?? false;
  expect(await transport(desk), "a song is playing already: this test would stop it").toBe(false);
  await stopWhatStarts(desk, restore);
  const master = async (d: Desk) => ((await d.call("group.list")) as { id: string; master?: { level: number } }[]).find((g) => g.id === "master")?.master?.level;
  const masterBefore = await master(desk);
  restore("master back", async (d) => expect(await master(d)).toBe(masterBefore)); // runs after the restoring below, and after the transport is stopped
  restore("master level", async (d) => masterBefore === undefined || d.call("group.level", { id: "master", level: masterBefore }));
  // the test saves a cue into « Chant test » alone: that song is put back as it was (the others are never rewritten)
  type Song = { id: string; title?: string };
  const songBefore = ((await desk.call("song.list")) as Song[]).find((x) => x.title === "Chant test")!;
  restore("song back", async (d) => expect(((await d.call("song.list")) as Song[]).find((x) => x.id === songBefore.id)).toEqual(songBefore));
  restore("song", (d) => d.call("song.put", { song: songBefore }));
  await openPage(page, "Chants");
  await page.getByRole("button", { name: "Modifier Chant test" }).click();
  const editor = page.locator(".song-editor");
  await editor.getByRole("button", { name: "+ Action" }).click();
  await editor.getByLabel("Action 1").selectOption("group.level");
  await editor.getByLabel("Cible 1").selectOption("master");
  await editor.getByLabel("Valeur 1").fill("50");
  await editor.locator("table.cues tbody tr").first().locator("input[type=number]").nth(1).fill("2"); // beat 2 of bar 1
  await expect(editor.locator(".timeline .cue-mark")).toHaveCount(1);
  await page.screenshot({ path: "test-results/song-cues.png", fullPage: true });
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  restore("song transport stopped", (d) => d.call("song.stop")); // armed last, just before the play: it runs first, before the restoring a song action could undo
  await page.getByRole("button", { name: "Lecture Chant test" }).click();
  await expect(page.locator("section.song.current .position")).toContainText("mesure 1.");
  await expect.poll(async () => ((await api(page, "group.list")) as { id: string; master?: { level: number } }[]).find((g) => g.id === "master")?.master?.level).toBe(0.5);
  await page.getByRole("button", { name: "Arrêt Chant test" }).click();
  expect(errors).toEqual([]);
});

test("storyboard of a song, shown and downloadable", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Chants");
  await page.getByRole("button", { name: "Planche Chant test" }).click();
  const board = page.locator(".board-view svg");
  await expect(board).toBeVisible();
  await expect(board.locator("g.section")).toHaveCount(2);
  await expect(board).toContainText("« début »");
  await expect(page.locator(".board a", { hasText: "SVG" })).toHaveAttribute("download", "Chant test.svg");
  await page.screenshot({ path: "test-results/board.png", fullPage: true });
  await page.getByRole("button", { name: "Fermer la planche", exact: true }).click();
  await expect(board).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("storyboard can be closed by its accessible name in English", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("lang", "en"));
  await login(page);
  await openPage(page, "Songs", true);
  await page.getByRole("button", { name: "Storyboard Chant test", exact: true }).click();
  const close = page.getByRole("button", { name: "Close storyboard", exact: true });
  await expect(close).toBeVisible();
  await close.click();
  await expect(page.locator(".board-view")).toHaveCount(0);
});

test("live 2D stage preview follows the output", async ({ page, desk, restore }) => {
  const errors = watchErrors(page);
  await login(page);
  // The test places the bars, drops the unplaced spot on the stage and draws two zones of its own (free ids: it never touches a zone that was there).
  // What it finds is saved first and put back by the fixture's undos, through a client that needs no page.
  const SCENE = "ui-test-plan-scene";
  const RISER = "ui-test-plan-pupitre";
  const fixturesBefore = (await desk.call("venue.fixture.list")) as { id: string; position?: object }[];
  const zoneIds = ((await desk.call("stage.zone.list")) as { id: string }[]).map((z) => z.id);
  expect([SCENE, RISER].filter((id) => zoneIds.includes(id)), "zones of this test exist already: not ours to remove").toEqual([]);
  restore("fixtures back", async (d) => expect(await d.call("venue.fixture.list")).toEqual(fixturesBefore));
  for (const f of fixturesBefore) restore(f.id, (d) => d.call("venue.fixture.put", { fixture: f })); // one step each: a refusal on one never stops the others
  restore("zones back", async (d) => expect(((await d.call("stage.zone.list")) as { id: string }[]).map((z) => z.id)).toEqual(zoneIds));
  for (const id of [RISER, SCENE]) restore(`zone ${id}`, async (d) => { if (((await d.call("stage.zone.list")) as { id: string }[]).some((z) => z.id === id)) await d.call("stage.zone.delete", { id }); });
  expect(await activeLooks(desk), "looks are playing already: this test would stop them").toEqual([]);
  restore("masks stopped", (d) => d.call("look.stop", { id: "masks" })); // the look this test starts, no other
  for (const f of fixturesBefore) {
    const { position: _gone, ...unplaced } = f; // the stage as the test needs it: nothing placed yet
    if (f.position) await desk.call("venue.fixture.put", { fixture: unplaced });
  }
  await openPage(page, "Lieu");
  const plan = page.locator(".stage-plan svg");
  await expect(plan).toBeVisible();
  await expect(plan.locator("g.fixture")).toHaveCount(3);
  await expect(page.locator(".stage-plan .hint")).toContainText("3 projecteur(s) sans position");
  // the heads only: the bar's outline has fill "none" whatever the output is
  const bar = plan.locator('g.fixture[data-fixture="bar-0"] > g > rect:not(.selection):not(.strobe-outline):not(.bar-outline)');
  const barFills = () => bar.evaluateAll((rs) => rs.map((r) => r.getAttribute("fill")));
  await expect.poll(barFills).toEqual(["#000000", "#000000", "#000000", "#000000"]);
  await desk.call("look.go", { id: "masks" });
  await expect.poll(barFills).toEqual(["#ff0000", "#ff0000", "#ff0000", "#ff0000"]); // lit, live: masks is red on every head
  await page.screenshot({ path: "test-results/stage-preview.png", fullPage: true });
  // zoom: the plan grows inside its frame, which scrolls; back to the whole room
  const frame = page.locator(".stage-plan .plan-scroll");
  const width = (await plan.boundingBox())!.width;
  await page.getByRole("button", { name: "Zoomer sur le plan" }).click();
  await page.getByRole("button", { name: "Zoomer sur le plan" }).click();
  await expect(page.locator(".stage-plan .zoom")).toContainText("×2");
  expect((await plan.boundingBox())!.width).toBeGreaterThan(width * 1.9);
  expect(await frame.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  await page.getByRole("button", { name: "Dézoomer le plan" }).click();
  await page.getByRole("button", { name: "Dézoomer le plan" }).click();
  await expect(page.getByRole("button", { name: "Dézoomer le plan" })).toBeDisabled();
  expect(Math.round((await plan.boundingBox())!.width)).toBe(Math.round(width));
  // a strobing fixture: a still marker, never a flashing screen
  const patch = ((await api(page, "venue.fixture.list")) as { id: string; universe: number; address: number }[]).find((f) => f.id === "bar-0")!;
  const strobeOffset = ((await api(page, "venue.fixture.channels")) as { id: string; channels: { offset: number; attribute: string }[] }[]).find((f) => f.id === "bar-0")!.channels.find((c) => c.attribute === "strobe")!.offset;
  const strobeChannel = patch.address + strobeOffset;
  const strobe = { universe: patch.universe, channels: [strobeChannel] };
  const forced = ((await desk.call("dmx.get", { universe: patch.universe })) as { parked: Record<string, number> }).parked;
  expect(Object.keys(forced), "the strobe channel is forced already: this test would release it").not.toContain(String(strobeChannel));
  await expect(plan.locator(".strobe-mark")).toHaveCount(0);
  restore("strobe", (d) => d.call("dmx.release", { universe: patch.universe, channels: [strobeChannel] }));
  await desk.call("dmx.set", { universe: patch.universe, channel: strobeChannel, value: 200 });
  await expect(plan.locator('g.fixture[data-fixture="bar-0"] .strobe-mark')).toBeVisible();
  await page.screenshot({ path: "test-results/stage-preview-strobe.png", fullPage: true });
  await desk.call("dmx.release", strobe); // the strobe is also released by its undo, registered before it was set
  await expect(plan.locator(".strobe-mark")).toHaveCount(0);
  // a modelled stage: zones and positions
  await desk.call("stage.zone.put", { zone: { id: SCENE, name: "Scène", type: "stage", polygon: [[-4, 0], [4, 0], [4, 5], [-4, 5]] } });
  await desk.call("stage.zone.put", { zone: { id: RISER, name: "Pupitre", type: "riser", polygon: [[2.5, 0.5], [3.5, 0.5], [3.5, 1.5], [2.5, 1.5]], protected: true } });
  const fixtures = (await api(page, "venue.fixture.list")) as { id: string }[];
  for (const f of fixtures.filter((x) => x.id.startsWith("bar-"))) {
    await desk.call("venue.fixture.put", { fixture: { ...f, position: { x: f.id === "bar-0" ? -2 : 2, y: 4.5, z: 0.2 } } });
  }
  await page.reload();
  await expect(page.locator(`.stage-plan svg g.zone[data-zone="${SCENE}"], .stage-plan svg g.zone[data-zone="${RISER}"]`)).toHaveCount(2); // the test's own two
  await expect(page.locator(".stage-plan .hint")).toContainText("1 projecteur(s) sans position");
  await page.screenshot({ path: "test-results/stage-preview-placed.png", fullPage: true });
  // drag the unplaced moving head onto the stage
  await page.getByLabel("Placer les projecteurs").check();
  const spot = page.locator('.stage-plan g.fixture[data-fixture="spot"] rect').first();
  await spot.scrollIntoViewIfNeeded();
  const from = (await spot.boundingBox())!;
  const stage = (await page.locator(`.stage-plan g.zone[data-zone="${SCENE}"] polygon`).first().boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height * 0.8, { steps: 8 }); // front part of the stage, still on screen
  await page.mouse.up();
  await expect.poll(async () => ((await api(page, "venue.fixture.list")) as { id: string; position?: { x: number; y: number; z: number } }[]).find((f) => f.id === "spot")?.position).toEqual({ x: expect.any(Number), y: expect.any(Number), z: 0.3 });
  const placed = ((await api(page, "venue.fixture.list")) as { id: string; position: { x: number; y: number } }[]).find((f) => f.id === "spot")!.position;
  expect(Math.abs(placed.x)).toBeLessThan(0.5); // dropped at the middle of the stage (x from -4 to 4)
  expect(placed.y).toBeGreaterThan(0.5); // 80 % of the way to the front: y ≈ 1 m
  expect(placed.y).toBeLessThan(1.5);
  await expect(page.locator(".stage-plan .hint")).not.toContainText("sans position");
  await page.getByLabel("Placer les projecteurs").uncheck();
  await page.getByLabel("Viser avec les lyres").check();
  const spotManual = async () => ((await api(page, "position.list")) as { id: string; manual: unknown }[]).find((h) => h.id === "spot")?.manual;
  expect(await spotManual()).toBeNull(); // the spot exists and has no aim yet: only now is its release armed, for it alone
  restore("spot aim", (d) => d.call("position.release", { fixtures: ["spot"] }));
  await plan.click({ position: { x: 300, y: 60 } }); // the head, now placed, aims at the clicked spot
  await expect.poll(spotManual).toMatchObject({ pan: expect.any(Number), tilt: expect.any(Number) });
  // front view: heights; dragging a bar up raises it
  await page.getByRole("button", { name: "Face", exact: true }).click();
  await expect(page.locator(".stage-plan .hint")).toContainText("hauteurs");
  await page.getByLabel("Placer les projecteurs").check();
  const bar0 = page.locator('.stage-plan g.fixture[data-fixture="bar-0"] rect').first();
  await bar0.scrollIntoViewIfNeeded();
  const b = (await bar0.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y - 120, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => ((await api(page, "venue.fixture.list")) as { id: string; position?: { y: number; z: number } }[]).find((f) => f.id === "bar-0")?.position?.z ?? 0).toBeGreaterThan(1);
  const raised = ((await api(page, "venue.fixture.list")) as { id: string; position: { y: number } }[]).find((f) => f.id === "bar-0")!.position;
  expect(raised.y).toBe(4.5); // depth kept
  await page.screenshot({ path: "test-results/stage-front.png", fullPage: true });
  await page.getByLabel("Placer les projecteurs").uncheck();
  await page.getByRole("button", { name: "Dessus", exact: true }).click();
  expect(errors).toEqual([]);
});

test("venue plan: several fixtures chosen, moved together, lined up and spread, on a magnetic grid", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  type Fx = { id: string; position?: { x: number; y: number; z: number } };
  const before = (await api(page, "venue.fixture.list")) as Fx[];
  const at = async (id: string) => ((await api(page, "venue.fixture.list")) as Fx[]).find((f) => f.id === id)!.position!;
  const put = (id: string, position: { x: number; y: number; z: number }) => api(page, "venue.fixture.put", { fixture: { ...before.find((f) => f.id === id)!, position } });
  await put("bar-0", { x: -2, y: 3, z: 0.2 });
  await put("bar-1", { x: 1, y: 2.5, z: 0.2 });
  await put("spot", { x: 3, y: 1, z: 4 });
  const fx = (id: string) => page.locator(`.stage-plan g.fixture[data-fixture="${id}"] rect`).first();
  const centre = async (id: string) => {
    const body = page.locator(`.stage-plan g.fixture[data-fixture="${id}"] > g`).first(); // all its heads
    await body.scrollIntoViewIfNeeded();
    const b = (await body.boundingBox())!;
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };
  const dragBy = async (from: { x: number; y: number }, dx: number, dy: number) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + dx, from.y + dy, { steps: 6 });
    await page.mouse.up();
  };
  try {
    await openPage(page, "Lieu");
    await page.getByLabel("Placer les projecteurs").check();
    await page.getByLabel("Grille").selectOption("0.5");
    await page.getByLabel("Aligner sur les autres").uncheck();
    // the plan in the middle of the screen: where the earlier tests leave the scroll, a fixture may
    // sit right under the sticky header, and a drag upwards would end on the header
    await page.evaluate('document.querySelector(".stage-plan")?.scrollIntoView({ block: "center" })');
    // a click chooses one, Shift adds another
    await fx("bar-0").click();
    await fx("bar-1").click({ modifiers: ["Shift"] });
    await expect(page.locator(".place-panel")).toContainText("2 projecteurs choisis");
    expect(await at("bar-0")).toEqual({ x: -2, y: 3, z: 0.2 }); // a click moves nothing
    await page.getByRole("button", { name: "Même profondeur" }).click();
    await expect.poll(async () => [(await at("bar-0")).y, (await at("bar-1")).y]).toEqual([2.75, 2.75]);
    // dragged together: the one held lands on the 50 cm grid, the other keeps its place beside it
    await dragBy(await centre("bar-1"), 70, 0);
    await expect.poll(async () => (await at("bar-1")).x).toBeGreaterThan(1);
    const [b0, b1] = [await at("bar-0"), await at("bar-1")];
    expect((b1.x * 2) % 1).toBe(0);
    expect(b1.y).toBe(3); // 2.75 on the grid
    expect([b0.x, b0.y, b0.z]).toEqual([b1.x - 3, 3, 0.2]);
    // with the guides: the spot, dragged near bar-1's column, is held on it
    await page.getByLabel("Aligner sur les autres").check();
    await fx("spot").click();
    const [spot, bar1] = [await centre("spot"), await centre("bar-1")];
    await dragBy(spot, bar1.x - spot.x + 3, -30);
    await expect.poll(async () => (await at("spot")).x).toBe(b1.x);
    // a frame drawn on the stage chooses all three; spread across, then nudged upstage by a grid step
    // from outside the fixtures' own boxes (their hit area included), whatever size the plan is drawn at
    const boxes = await Promise.all(["bar-0", "bar-1", "spot"].map(async (id) => (await page.locator(`.stage-plan g.fixture[data-fixture="${id}"]`).first().boundingBox())!));
    const [left, top] = [Math.min(...boxes.map((b) => b.x)) - 20, Math.min(...boxes.map((b) => b.y)) - 20];
    const [right, bottom] = [Math.max(...boxes.map((b) => b.x + b.width)) + 20, Math.max(...boxes.map((b) => b.y + b.height)) + 20];
    await dragBy({ x: left, y: top }, right - left, bottom - top);
    await expect(page.locator(".place-panel")).toContainText("3 projecteurs choisis");
    await page.getByRole("button", { name: "Répartir en largeur" }).click();
    await expect.poll(async () => (await at("bar-1")).x).not.toBe(b1.x);
    const xs = [(await at("bar-0")).x, (await at("spot")).x, (await at("bar-1")).x].sort((a, b) => a - b);
    expect(Math.abs(xs[1]! - (xs[0]! + xs[2]!) / 2)).toBeLessThan(0.011); // evenly spaced
    const depth = (await at("bar-0")).y;
    await page.keyboard.press("ArrowUp");
    await expect.poll(async () => (await at("bar-0")).y).toBe(depth + 0.5);
    await page.screenshot({ path: "test-results/venue-plan-chosen.png", fullPage: true });
    await page.keyboard.press("Escape");
    await expect(page.locator(".place-panel")).toContainText("Clic : choisir");
    await page.getByLabel("Placer les projecteurs").uncheck();
  } finally {
    for (const f of before) await api(page, "venue.fixture.put", { fixture: f });
  }
  expect(errors).toEqual([]);
});

test("restoring a backup shows the differences first", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const backup = await page.evaluate(async () => {
    const res = await fetch("/api/plugins/light/archive", { headers: { authorization: `Bearer ${sessionStorage.getItem("token")}` } });
    return Array.from(new Uint8Array(await res.arrayBuffer()));
  });
  const file = { name: "show.lightshow", mimeType: "application/zip", buffer: Buffer.from(backup) };
  await openPage(page, "Fichiers");
  const input = page.locator('input[type=file][accept*="lightshow"]');
  // identical backup: nothing to restore
  await input.setInputFiles(file);
  await expect(page.locator(".page-message.info")).toContainText("identique");
  // a look renamed since the backup: the dialog lists it, accepting restores it
  const look = (await api(page, "look.get", { id: "hole" })) as { id: string; name: string };
  await api(page, "look.put", { look: { ...look, name: "Renommé" } });
  let message = "";
  onceDialog(page, (d) => {
    message = d.message();
    void d.accept();
  });
  await input.setInputFiles(file);
  await expect.poll(async () => ((await api(page, "look.list")) as { id: string; name: string }[]).find((l) => l.id === "hole")?.name).toBe(look.name);
  expect(message).toContain("~ looks/hole.json");
  expect(errors).toEqual([]);
});

test("guided calibration of a moving head", async ({ page, desk, restore }) => {
  const errors = watchErrors(page);
  await login(page);
  // The spot is saved before the first change, and the zone is the test's own (a free id): what was there is never rewritten or deleted.
  const MARK = "ui-test-calib-marque";
  type Head = { id: string; orientation?: { yaw: number } };
  const manualOf = async (c: Desk = desk) => ((await c.call("position.list")) as { id: string; manual: unknown }[]).find((h) => h.id === "spot")?.manual;
  const spotBefore = ((await desk.call("venue.fixture.list")) as Head[]).find((f) => f.id === "spot")!;
  const zoneIds = ((await desk.call("stage.zone.list")) as { id: string }[]).map((z) => z.id);
  expect(zoneIds, "the zone of this test exists already: not ours to remove").not.toContain(MARK);
  expect(await desk.call("calibration.list", { fixture: "spot" }), "the spot has marks already: this test would clear them").toEqual([]);
  expect(await manualOf(), "the spot has an aim already: this test would release it").toBeNull();
  restore("zones back", async (d) => expect(((await d.call("stage.zone.list")) as { id: string }[]).map((z) => z.id)).toEqual(zoneIds));
  restore("spot back", async (d) => expect(((await d.call("venue.fixture.list")) as Head[]).find((f) => f.id === "spot")).toEqual(spotBefore));
  restore("spot", (d) => d.call("venue.fixture.put", { fixture: spotBefore }));
  restore("zone", async (d) => { if (((await d.call("stage.zone.list")) as { id: string }[]).some((z) => z.id === MARK)) await d.call("stage.zone.delete", { id: MARK }); });
  // armed now that the preconditions hold, for the spot alone: the test's own aim and marks are the only ones
  restore("aim back", async (d) => expect(await manualOf(d)).toBeNull());
  restore("marks back", async (d) => expect(await d.call("calibration.list", { fixture: "spot" })).toEqual([]));
  restore("marks", (d) => d.call("calibration.clear", { fixture: "spot" }));
  restore("spot aim", (d) => d.call("position.release", { fixtures: ["spot"] }));
  // a head with no orientation: what shows afterwards comes from « Appliquer »
  const { orientation: _none, ...bare } = spotBefore;
  await desk.call("venue.fixture.put", { fixture: { ...bare, position: { x: 0, y: 2, z: 5 }, mount: "hung" } });
  expect(((await desk.call("venue.fixture.list")) as Head[]).find((f) => f.id === "spot")!.orientation).toBeUndefined();
  await desk.call("stage.zone.put", { zone: { id: MARK, name: "Marque", type: "stage", polygon: [[-3, 0], [-2, 0], [-2, 1], [-3, 1]] } });
  await openPage(page, "Lieu");
  await page.getByText("Calibrer les lyres").click();
  const box = page.locator(".calibration");
  await box.getByLabel("Repère").selectOption(MARK);
  const pad = box.locator(".xy .pad");
  await pad.scrollIntoViewIfNeeded(); // below the fold on the Lieu page: a click by coordinates would miss it
  const r = (await pad.boundingBox())!;
  await page.mouse.click(r.x + r.width * 0.3, r.y + r.height * 0.4);
  await box.getByRole("button", { name: /Enregistrer ce repère/ }).click();
  await expect(box.getByRole("button", { name: /Enregistrer ce repère/ })).toContainText("(1)");
  await box.getByLabel("Repère").selectOption("");
  await box.getByLabel("x (m)").fill("3");
  await box.getByLabel("y (m)").fill("4");
  // the point fields opened above the pad: it moved, measure it again
  const r2 = (await pad.boundingBox())!;
  await page.mouse.click(r2.x + r2.width * 0.75, r2.y + r2.height * 0.2);
  // the mark is the position really sent: wait for the gesture to reach the head
  await expect.poll(async () => Math.round((((await api(page, "position.list")) as { id: string; sent: { pan: number } | null }[]).find((h) => h.id === "spot")?.sent?.pan ?? 0) * 100)).toBe(75);
  await box.getByRole("button", { name: /Enregistrer ce repère/ }).click();
  await expect(box.getByRole("button", { name: /Enregistrer ce repère/ })).toContainText("(2)");
  await box.getByRole("button", { name: "Calculer" }).click();
  await expect(box.locator(".report")).toContainText("yaw");
  await page.screenshot({ path: "test-results/calibration.png", fullPage: true });
  onceDialog(page, (d) => void d.accept()); // random aiming: a large error, confirmation asked
  await box.getByRole("button", { name: "Appliquer" }).click();
  const reported = Number(/yaw (-?[\d.]+)°/.exec((await box.locator(".report").textContent()) ?? "")?.[1]);
  expect(Number.isNaN(reported)).toBe(false);
  await expect.poll(async () => ((await api(page, "venue.fixture.list")) as Head[]).find((f) => f.id === "spot")?.orientation?.yaw).toBeCloseTo(reported, 1); // the persisted result is the one reported
  expect(errors).toEqual([]);
});

// ---- manual calibration (T8, lot 6): the assistant's « Manuelle » tab
type CalHead = { id: string; mode?: string; position?: { x: number; y: number; z: number }; mount?: string; orientation?: { yaw?: number; panOffset?: number; tiltOffset?: number; invertPan?: boolean; invertTilt?: boolean; swapPanTilt?: boolean; limits?: { pan?: [number, number]; tilt?: [number, number] } } };
type CalTravel = { model: { panMax?: number; tiltMax?: number } | null; own: { panMax?: number; tiltMax?: number } | null; panMax: number; tiltMax: number };
const calHead = async (page: Page) => ((await api(page, "venue.fixture.list")) as CalHead[]).find((f) => f.id === "spot")!;
const calManual = async (page: Page) => ((await api(page, "position.list", { fixtures: ["spot"] })) as { id: string; manual: { pan: number; tilt: number } | null }[])[0]?.manual ?? null;
/** A degree as a field of the French interface reads it back: two decimals at most, a comma, a true minus. */
const calFr = (v: number): string => {
  const r = Math.round(v * 100) / 100 || 0;
  return `${r < 0 ? "−" : ""}${String(Math.abs(r)).replace(".", ",")}`;
};
/** Counts the page's own calls of a command (the tests' api() calls of other commands do not count). */
function calCalls(page: Page, name: string, also: (body: string) => boolean = () => true): () => number {
  let n = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith(`/commands/${name}`) && also(r.postData() ?? "")) n++;
  });
  return () => n;
}
/** A console error for a refusal of this command (422), the only one a test expects. */
const calRefused = (e: string, name: string): boolean => e.includes("status of 422") && e.includes(`/commands/${name}`);

/** The moving head hung above the stage and a floor mark it can reach, as the guided calibration test sets them. */
async function calSetup(page: Page): Promise<CalHead> {
  const spot = await calHead(page);
  await api(page, "venue.fixture.put", { fixture: { ...spot, position: { x: 0, y: 2, z: 5 }, mount: "hung" } });
  await api(page, "stage.zone.put", { zone: { id: "marque", name: "Marque", type: "stage", polygon: [[-3, 0], [-2, 0], [-2, 1], [-3, 1]] } });
  await api(page, "position.release", { fixtures: ["spot"] });
  return spot;
}
/** The head as it was, its travel corrections gone, nothing held. */
async function calRestore(page: Page, spot: CalHead): Promise<void> {
  await api(page, "venue.fixture.put", { fixture: spot });
  await api(page, "venue.fixture.travel.set", { fixture: "spot", scope: "model", panMax: null, tiltMax: null });
  await api(page, "venue.fixture.travel.set", { fixture: "spot", scope: "fixture", panMax: null, tiltMax: null });
  await api(page, "position.release", { fixtures: ["spot"] });
}
/** Opens the Lieu page's assistant on its manual tab, confirms the head may move, aims at the mark. */
async function calOpenManual(page: Page, { confirm = true, aim = true, venue = "Lieu", assistant = "Calibrer les lyres", tab = "Manuelle" } = {}): Promise<Locator> {
  await openPage(page, venue);
  await page.getByText(assistant).click();
  const box = page.locator(".calibration");
  await box.getByRole("tab", { name: tab }).click();
  if (confirm) await box.getByRole("group", { name: "La lyre va bouger en direct" }).getByRole("button", { name: "Faire bouger la lyre" }).click();
  if (aim) {
    await box.getByLabel("Repère").selectOption("marque");
    await box.getByRole("button", { name: "Viser le repère" }).click();
    await expect(box.locator(".calibration-pad .xy")).toBeVisible();
  }
  return box;
}

test("manual calibration: asked once, then each field writes the orientation and the head aims again", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const spot = await calSetup(page);
  const orients = calCalls(page, "venue.fixture.orient");
  // a second head on the plan: choosing it does not ask again
  await api(page, "venue.fixture.put", { fixture: { id: "spot-b", name: "Lyre B", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 200, position: { x: 2, y: 2, z: 5 }, mount: "hung" } });
  try {
    const box = await calOpenManual(page, { confirm: false, aim: false });
    // the output is live: nothing moves before the confirmation
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en direct");
    const ask = box.getByRole("group", { name: "La lyre va bouger en direct" });
    await expect(ask).toContainText("Lyre");
    await expect(ask.getByRole("alert")).toContainText("Lyre");
    await expect(box.getByRole("button", { name: "Viser le repère" })).toHaveCount(0);
    await page.screenshot({ path: "test-results/t8-manual-confirm.png", fullPage: true });
    await ask.getByRole("button", { name: "Faire bouger la lyre" }).click();
    // confirmed: the first gesture takes the focus
    await expect(box.getByRole("button", { name: "Viser le repère" })).toBeFocused();
    // asked once: another head does not ask again
    await box.getByLabel("Lyres").selectOption("spot-b");
    await expect(box.getByRole("group", { name: "La lyre va bouger en direct" })).toHaveCount(0);
    await expect(box.getByRole("button", { name: "Viser le repère" })).toBeVisible();
    await box.getByLabel("Lyres").selectOption("spot");
    await box.getByLabel("Repère").selectOption("marque");
    await expect(box.getByRole("group", { name: "La lyre va bouger en direct" })).toHaveCount(0);
    // a height that is not a number: aiming is off, said under the field
    const height = box.getByLabel("Hauteur z (m)");
    await height.fill("haut");
    await expect(height).toHaveAttribute("aria-invalid", "true");
    await expect(box.getByText("un nombre en mètres est attendu")).toBeVisible();
    await expect(box.getByRole("button", { name: "Viser le repère" })).toBeDisabled();
    await height.fill("0");
    await box.getByRole("button", { name: "Viser le repère" }).click();
    await expect(box.locator(".calibration-pad .xy")).toBeVisible();
    await expect.poll(() => calManual(page)).not.toBeNull();
    const aimed = (await calManual(page))!;

    // the heading: typed with a comma, written on Enter (once, leaving the field after it writes nothing more), the head aims the mark again
    const yaw = box.getByLabel("Cap (°)", { exact: true });
    let before = orients();
    await yaw.fill("12,5");
    await yaw.press("Enter");
    await yaw.blur();
    await expect.poll(async () => (await calHead(page)).orientation?.yaw).toBe(12.5);
    await expect.poll(async () => (await calManual(page))?.pan).not.toBe(aimed.pan);
    expect(orients() - before).toBe(1);
    // normalised by the server (360 reads back 0): the field shows what is stored
    await yaw.fill("360");
    await yaw.press("Enter");
    await expect.poll(async () => (await calHead(page)).orientation?.yaw).toBe(0);
    await expect(yaw).toHaveValue("0");
    // Enter without a change writes nothing
    before = orients();
    await yaw.press("Enter");
    await page.waitForTimeout(500);
    expect(orients()).toBe(before);
    // the pan offset by the arrows: three presses, one write
    const panOffset = box.getByLabel("Décalage pan (°)", { exact: true });
    await panOffset.focus();
    before = orients();
    for (let i = 0; i < 3; i++) await panOffset.press("ArrowUp");
    await expect.poll(async () => (await calHead(page)).orientation?.panOffset).toBe(0.3);
    await page.waitForTimeout(500);
    expect(orients() - before).toBe(1);
    // the precision stored is shown and kept: 0,25 reads back 0,25, an arrow goes to 0,35, a negative one with a true minus
    await api(page, "venue.fixture.orient", { id: "spot", panOffset: 0.25, tiltOffset: -1.5 });
    await expect(panOffset).toHaveValue("0,25");
    await expect(box.getByLabel("Décalage tilt (°)", { exact: true })).toHaveValue("−1,5");
    await panOffset.focus();
    await panOffset.press("ArrowUp");
    await expect.poll(async () => (await calHead(page)).orientation?.panOffset).toBe(0.35);
    // the tilt offset by its + button (a finger)
    await box.getByRole("button", { name: "Décalage tilt (°) · plus 0,1°" }).click();
    await expect.poll(async () => (await calHead(page)).orientation?.tiltOffset).toBe(-1.4);
    // a pause pending when the field goes away (the tab left) is written, not lost
    await box.getByRole("button", { name: "Décalage tilt (°) · plus 0,1°" }).click();
    await box.getByRole("tab", { name: "Guidée" }).click();
    await expect.poll(async () => (await calHead(page)).orientation?.tiltOffset).toBe(-1.3);
    await box.getByRole("tab", { name: "Manuelle" }).click();
    await box.getByRole("group", { name: "La lyre va bouger en direct" }).getByRole("button", { name: "Faire bouger la lyre" }).click();
    await box.getByRole("button", { name: "Viser le repère" }).click();
    await expect(box.locator(".calibration-pad .xy")).toBeVisible();
    // a switch: one write for a double press
    before = orients();
    await box.getByRole("button", { name: "Inverser Y (tilt)", exact: true }).dblclick();
    await expect.poll(async () => (await calHead(page)).orientation?.invertTilt).toBe(true);
    await expect(box.getByRole("button", { name: "Inverser Y (tilt)", exact: true })).toHaveAttribute("aria-pressed", "true");
    expect(orients() - before).toBe(1);
    // by the keyboard: Space twice, the switch keeps the focus while its write is on its way and toggles twice
    const invertPan = box.getByRole("button", { name: "Inverser X (pan)", exact: true });
    await invertPan.focus();
    await invertPan.press("Space");
    await expect(invertPan).toHaveAttribute("aria-pressed", "true");
    await expect(invertPan).toBeFocused();
    await invertPan.press("Space");
    await expect(invertPan).toHaveAttribute("aria-pressed", "false");
    await expect(invertPan).toBeFocused();
    await expect.poll(async () => (await calHead(page)).orientation?.invertPan ?? false).toBe(false);

    // a lone end, sent: nothing written, both ends asked
    before = orients();
    await box.getByLabel("Butée tilt · de").fill("-10");
    await box.getByLabel("Butée tilt · de").press("Enter");
    await expect(box.locator(".manual-stop").nth(1).getByRole("alert")).toContainText("les deux bornes sont attendues");
    expect(orients()).toBe(before);
    await box.getByLabel("Butée tilt · de").fill("");
    await box.getByLabel("Butée tilt · de").press("Enter");
    await expect(box.locator(".manual-stop").nth(1).getByRole("alert")).toHaveCount(0);
    // the stops: the first end alone is not written while the second is typed, the pair when the row is left
    before = orients();
    await box.getByLabel("Butée pan · de").fill("-100");
    await box.getByLabel("Butée pan · de").press("Tab");
    await box.getByLabel("Butée pan · à").fill("100");
    expect(orients()).toBe(before);
    await box.getByLabel("Butée pan · à").press("Tab");
    await expect.poll(async () => (await calHead(page)).orientation?.limits?.pan).toEqual([-100, 100]);
    expect(orients() - before).toBe(1);
    // an end beyond the travel: said as soon as it is typed, with the travel, nothing written
    await box.getByLabel("Butée pan · de").fill("-300");
    await expect(box.locator(".manual-stop").first().getByRole("alert")).toContainText("hors de la course (± 270°)");
    await box.getByLabel("Butée pan · de").press("Enter");
    expect((await calHead(page)).orientation?.limits?.pan).toEqual([-100, 100]);
    // changed elsewhere: the draft and its alert give way to the stored stop
    await api(page, "venue.fixture.orient", { id: "spot", limits: { pan: [-90, 90] } });
    await expect(box.getByLabel("Butée pan · de")).toHaveValue("−90");
    await expect(box.locator(".manual-stop").first().getByRole("alert")).toHaveCount(0);
    await box.getByRole("button", { name: "Retirer · Butée pan" }).click();
    await expect.poll(async () => (await calHead(page)).orientation?.limits).toBeUndefined();

    // the travel for the model: the modes keeping their own are said
    await box.getByLabel("Course pan (°)").fill("500");
    await box.getByRole("button", { name: "Corriger pour ce modèle" }).click();
    await expect.poll(async () => ((await api(page, "venue.fixture.travel", { fixture: "spot" })) as CalTravel).model?.panMax).toBe(500);
    await expect(box.getByTestId("manual-keeping")).toContainText("« Basic »");
    await expect(box.getByTestId("manual-travel-now")).toContainText("pan 500° (le modèle)");
    // and for this fixture only: without a correction of its own, the value it inherits can be pinned as it is
    await box.getByRole("radio", { name: "Cet appareil seul" }).click();
    await expect(box.getByRole("button", { name: "Corriger pour cet appareil" })).toBeEnabled();
    await box.getByLabel("Course tilt (°)").fill("250");
    await box.getByRole("button", { name: "Corriger pour cet appareil" }).click();
    await expect.poll(async () => ((await api(page, "venue.fixture.travel", { fixture: "spot" })) as CalTravel).own).toEqual({ panMax: 500, tiltMax: 250 });
    await expect(box.getByTestId("manual-travel-now")).toContainText("tilt 250° (cet appareil)");
    // its own on both axes, nothing typed: nothing to write
    await expect(box.getByRole("button", { name: "Corriger pour cet appareil" })).toBeDisabled();
    // out of the schema's bounds: said, not sent
    await box.getByLabel("Course pan (°)").fill("2000");
    await expect(box.getByText("La course va de 1 à 1080°.")).toBeVisible();
    await expect(box.getByRole("button", { name: "Corriger pour cet appareil" })).toBeDisabled();
    await box.getByLabel("Course pan (°)").fill("500");
    await box.getByRole("button", { name: "Retirer la correction de l'appareil" }).click();
    await expect.poll(async () => ((await api(page, "venue.fixture.travel", { fixture: "spot" })) as CalTravel).own).toBeNull();
    await box.getByRole("radio", { name: "Ce modèle" }).click();
    await box.getByRole("button", { name: "Retirer la correction du modèle" }).click();
    await expect.poll(async () => ((await api(page, "venue.fixture.travel", { fixture: "spot" })) as CalTravel).model).toBeNull();
    await box.screenshot({ path: "test-results/t8-manual-desktop.png" });

    // leaving the tab: opening it again asks again
    await box.getByRole("tab", { name: "Guidée" }).click();
    await box.getByRole("tab", { name: "Manuelle" }).click();
    await expect(box.getByRole("group", { name: "La lyre va bouger en direct" })).toBeVisible();
    // confirmed while aiming is off (a height that is not a number): the section's title takes the focus, not lost
    await box.getByLabel("Hauteur z (m)").fill("haut");
    await box.getByRole("button", { name: "Faire bouger la lyre" }).click();
    await expect(box.getByRole("heading", { name: "Viser et corriger au pad" })).toBeFocused();
    await box.getByLabel("Hauteur z (m)").fill("0");
  } finally {
    await api(page, "venue.fixture.delete", { id: "spot-b" }).catch(() => undefined);
    await calRestore(page, spot);
  }
  expect(errors).toEqual([]);
});

test("manual calibration: on standby nothing goes out, nothing is asked", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const spot = await calSetup(page);
  try {
    await asDesk(page, "output.standby", { on: true });
    const box = await calOpenManual(page, { confirm: false, aim: false });
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
    await expect(box.getByRole("group", { name: "La lyre va bouger en direct" })).toHaveCount(0);
    await expect(box.getByRole("button", { name: "Viser le repère" })).toBeVisible();
    // back live while on the tab: the tab stays open (asked on opening only), the state said
    await asDesk(page, "output.standby", { on: false });
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en direct");
  } finally {
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  expect(errors).toEqual([]);
});

test("manual calibration: a late answer of the output state does not undo the standby the topic announced meanwhile", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const spot = await calSetup(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const pending = new Set<Request>();
  let held = 0;
  try {
    await asDesk(page, "output.standby", { on: false });
    await expect(page.locator("header.top .dot.ok")).toBeVisible(); // the panel reads over HTTP only with the control link up
    // Calibration mounts inside the closed details on entering Lieu. Hold its read and the venue's own read.
    await page.route("**/api/plugins/light/state", async (route) => {
      pending.add(route.request());
      const answer = await route.fetch();
      const body = (await answer.json()) as Record<string, unknown>;
      held++;
      await gate;
      await route.fulfill({ response: answer, json: { ...body, standby: false } });
    });
    page.on("requestfinished", (request) => pending.delete(request));
    const box = await calOpenManual(page, { confirm: false, aim: false });
    await expect.poll(() => held).toBeGreaterThanOrEqual(1);
    await expect.poll(() => pending.size - held).toBe(0); // every intercepted read has its live answer
    await asDesk(page, "output.standby", { on: true }); // the event comes first
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
    release(); // the stale « live » answers arrive after it
    await expect.poll(() => pending.size).toBe(0); // the browser has finished receiving those same answers
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))); // rendered
    // read once, without waiting: a later event could put the right text back and hide the stale write
    expect(await box.getByTestId("cal-output").innerText()).toContain("Sortie en veille");
  } finally {
    release();
    await page.unroute("**/api/plugins/light/state").catch(() => undefined);
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  expect(errors).toEqual([]);
});

test("manual calibration: a standby remembered across a lost link is not kept when the read that follows fails", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  let down = false;
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    if (down) {
      void ws.close();
      return;
    }
    sockets.push(ws);
    ws.connectToServer();
  });
  await login(page);
  const spot = await calSetup(page);
  try {
    await asDesk(page, "output.standby", { on: true });
    const box = await calOpenManual(page, { confirm: false, aim: false });
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
    // the link is lost, the output goes live meanwhile (nothing announces it), and the read when the link is back fails
    down = true;
    for (const ws of sockets) void ws.close();
    await asDesk(page, "output.standby", { on: false });
    await page.route("**/api/plugins/light/state", (route) => route.abort()); // the read fails
    down = false;
    // what was remembered is not said any more: the output is unknown, aiming asks for the confirmation again
    await expect(box.getByTestId("cal-output")).not.toContainText("Sortie en veille");
    await expect(box.getByTestId("cal-output")).toContainText("Réessayer");
    await expect(box.getByRole("group", { name: "La lyre va bouger en direct" })).toBeVisible();
    // « Réessayer » reads again: the answer is read, live
    await page.unroute("**/api/plugins/light/state");
    await box.getByRole("button", { name: "Réessayer" }).click();
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en direct");
  } finally {
    await page.unroute("**/api/plugins/light/state").catch(() => undefined);
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  // the only errors are the reads the test makes fail
  expect(errors.filter((e) => !/net::ERR_FAILED \(.*\/api\/plugins\/light\/state\)/.test(e))).toEqual([]);
});

test("manual calibration: while the link is cut, a remembered standby is not kept and aiming asks for the confirmation", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  let down = false;
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    if (down) {
      void ws.close();
      return;
    }
    sockets.push(ws);
    ws.connectToServer();
  });
  await login(page);
  const spot = await calSetup(page);
  try {
    await asDesk(page, "output.standby", { on: true });
    const box = await calOpenManual(page, { confirm: false, aim: false });
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
    await expect(box.getByRole("button", { name: "Viser le repère" })).toBeVisible();
    // the link is cut and stays cut: another console may go live meanwhile, nothing says it
    down = true;
    for (const ws of sockets) void ws.close();
    await expect(box.getByTestId("cal-output")).not.toContainText("Sortie en veille");
    await expect(box.getByRole("button", { name: "Viser le repère" })).toHaveCount(0);
    await expect(box.getByRole("group", { name: "La lyre va bouger en direct" })).toBeVisible();
  } finally {
    down = false;
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  expect(errors).toEqual([]);
});

test("manual calibration: aiming on a standby that went live unheard is refused by the server, moves nothing and asks for the confirmation", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  // the socket stays up, but the topic's state messages are held back: the panel is not told that the output went live
  let hold = false;
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (hold && typeof message === "string" && message.includes("light:state")) return;
      ws.send(message);
    });
  });
  const aims: { requireStandby?: boolean }[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/commands/position.aim")) aims.push(r.postDataJSON() as { requireStandby?: boolean });
  });
  await login(page);
  const spot = await calSetup(page);
  const manual = async () => ((await api(page, "position.list")) as { id: string; manual: unknown }[]).find((h) => h.id === "spot")?.manual;
  try {
    await asDesk(page, "output.standby", { on: true });
    const box = await calOpenManual(page, { confirm: false, aim: false });
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
    await box.getByLabel("Repère").selectOption("marque");
    hold = true;
    await asDesk(page, "output.standby", { on: false }); // live, and nothing says it to the panel
    await page.waitForTimeout(700); // several ticks of the server: the panel still believes the standby
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
    await box.getByRole("button", { name: "Viser le repère" }).click();
    // the server checked when it applied the move: refused, the head stayed, the panel says « live » and asks
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en direct");
    await expect(box.getByRole("group", { name: "La lyre va bouger en direct" })).toBeVisible();
    await expect(box.getByRole("button", { name: "Viser le repère" })).toHaveCount(0);
    expect(aims).toEqual([expect.objectContaining({ requireStandby: true })]);
    expect(await manual()).toBeNull();
  } finally {
    hold = false;
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  // the only errors are the refusal of the aim
  expect(errors.filter((e) => !/Failed to load resource.*position\.aim/.test(e))).toEqual([]);
});

test("manual calibration: applying on a standby that went live unheard is refused by the server, writes nothing and asks for the confirmation", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  // the socket stays up, but the topic's state messages are held back: the panel is not told that the output went live
  let hold = false;
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (hold && typeof message === "string" && message.includes("light:state")) return;
      ws.send(message);
    });
  });
  const corrections: { apply?: boolean; requireStandby?: boolean }[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/commands/calibration.correct")) corrections.push(r.postDataJSON() as { apply?: boolean; requireStandby?: boolean });
  });
  await login(page);
  const spot = await calSetup(page);
  try {
    await asDesk(page, "output.standby", { on: true });
    const box = await calOpenManual(page, { confirm: false, aim: false });
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
    await box.getByLabel("Repère").selectOption("marque");
    await box.getByRole("button", { name: "Viser le repère" }).click();
    const pad = box.locator(".calibration-pad .xy .pad");
    await expect.poll(() => calManual(page)).not.toBeNull();
    const center = (await calManual(page))!;
    // the panel reads the aim after the server has it: an arrow pressed before would step from where the head was
    await expect(pad).toHaveAttribute("aria-valuetext", /^pan [+−]?0,00°, tilt [+−]?0,00°$/);
    await pad.focus();
    for (let i = 0; i < 3; i++) await pad.press("ArrowRight");
    await expect.poll(async () => Math.round(((await calManual(page))!.pan - center.pan) * 540 * 10) / 10).toBe(0.6);
    await box.getByRole("button", { name: "Mesurer l'écart" }).click();
    await expect(box.getByTestId("manual-gap")).toContainText("avant");
    // measuring on a standby moves nothing, so it asks for no check
    expect(corrections).toEqual([expect.objectContaining({ apply: false })]);
    expect(corrections[0]).not.toHaveProperty("requireStandby");
    const before = (await calHead(page)).orientation;
    hold = true;
    await asDesk(page, "output.standby", { on: false }); // live, and nothing says it to the panel
    await page.waitForTimeout(700);
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
    await box.getByRole("button", { name: "Appliquer" }).click();
    // refused when the server applied it: nothing written, the panel says « live » and asks
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en direct");
    await expect(box.getByRole("group", { name: "La lyre va bouger en direct" })).toBeVisible();
    expect(corrections).toHaveLength(2);
    expect(corrections[1]).toMatchObject({ apply: true, requireStandby: true });
    expect((await calHead(page)).orientation).toEqual(before);
  } finally {
    hold = false;
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  // the only errors are the refusal of the correction
  expect(errors.filter((e) => !/Failed to load resource.*calibration\.correct/.test(e))).toEqual([]);
});

test("manual calibration: a pad drag refused mid-gesture sends one refused write, then nothing, and asks for the confirmation", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  let hold = false;
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (hold && typeof message === "string" && message.includes("light:state")) return;
      ws.send(message);
    });
  });
  await login(page);
  const spot = await calSetup(page);
  const writes: { requireStandby?: boolean }[] = [];
  let release!: () => void;
  const firstWrite = new Promise<void>((resolve) => { release = resolve; });
  try {
    await asDesk(page, "output.standby", { on: true });
    const box = await calOpenManual(page, { confirm: false, aim: false });
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
    await box.getByLabel("Repère").selectOption("marque");
    await box.getByRole("button", { name: "Viser le repère" }).click();
    const pad = box.locator(".calibration-pad .xy .pad");
    await expect(pad).toBeVisible();
    await pad.scrollIntoViewIfNeeded();
    const before = await calManual(page);
    // the first write of the drag is held on the wire: the refusal comes while the finger is still moving
    await page.route("**/api/plugins/light/commands/position.set", async (route) => {
      writes.push(route.request().postDataJSON() as { requireStandby?: boolean });
      if (writes.length === 1) await firstWrite;
      await route.continue();
    });
    hold = true;
    await asDesk(page, "output.standby", { on: false }); // live, and nothing says it to the panel
    const r = (await pad.boundingBox())!;
    const y = r.y + r.height / 2;
    await pad.evaluate((el) => el.addEventListener("pointerdown", (e) => { (window as unknown as { calPointerId: number }).calPointerId = (e as PointerEvent).pointerId; }, { once: true }));
    await page.mouse.move(r.x + r.width * 0.3, y);
    await page.mouse.down();
    await expect.poll(() => writes.length).toBe(1);
    const pointerId = await page.evaluate(() => (window as unknown as { calPointerId: number }).calPointerId); // the real pointer's id
    for (let i = 4; i <= 8; i++) await page.mouse.move(r.x + r.width * (i / 10), y); // pending behind the held write
    release(); // refused now, mid-drag
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en direct");
    await expect(box.getByRole("group", { name: "La lyre va bouger en direct" })).toBeVisible();
    await page.mouse.move(r.x + r.width * 0.9, y); // the finger goes on: nothing more is sent
    // the pad is still mounted (hidden under the confirmation): moves it receives anyway start nothing
    await pad.evaluate((el, id) => {
      const b = el.getBoundingClientRect();
      for (const f of [0.92, 0.95, 0.98]) el.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: id, clientX: b.x + b.width * f, clientY: b.y + b.height / 2, buttons: 1 }));
    }, pointerId);
    await page.mouse.up();
    await page.waitForTimeout(500);
    expect(writes).toEqual([expect.objectContaining({ requireStandby: true })]);
    expect(await calManual(page)).toEqual(before); // the head stayed
  } finally {
    release();
    hold = false;
    await page.unroute("**/api/plugins/light/commands/position.set").catch(() => undefined);
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  // the only errors are the refusal of the one write
  expect(errors.filter((e) => !/Failed to load resource.*position\.set/.test(e))).toEqual([]);
});

/**
 * The output goes live without the panel hearing: the socket stays up but the topic's state messages are held back.
 * Records each call of `commands` with its body, and says whether the panel was left believing in a standby.
 */
async function calUnheardLive(page: Page, commands: string[]): Promise<{ hold: (on: boolean) => void; calls: Record<string, Record<string, unknown>[]> }> {
  let held = false;
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (held && typeof message === "string" && message.includes("light:state")) return;
      ws.send(message);
    });
  });
  const calls: Record<string, Record<string, unknown>[]> = Object.fromEntries(commands.map((c) => [c, []]));
  page.on("request", (r) => {
    const name = commands.find((c) => r.method() === "POST" && r.url().endsWith(`/commands/${c}`));
    if (name) calls[name]!.push(r.postDataJSON() as Record<string, unknown>);
  });
  return { hold: (on) => { held = on; }, calls };
}
/** Opens the manual tab on a standby, aims, then puts the output live behind the panel's back: it still says « en veille ». */
async function calLiveBehindBack(page: Page, live: { hold: (on: boolean) => void }): Promise<Locator> {
  await asDesk(page, "output.standby", { on: true });
  const box = await calOpenManual(page, { confirm: false, aim: false });
  await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
  await box.getByLabel("Repère").selectOption("marque");
  await box.getByRole("button", { name: "Viser le repère" }).click();
  await expect(box.locator(".calibration-pad .xy")).toBeVisible();
  await expect.poll(() => calManual(page)).not.toBeNull();
  live.hold(true);
  await asDesk(page, "output.standby", { on: false });
  await page.waitForTimeout(700);
  await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
  return box;
}
const calAsksAgain = async (box: Locator): Promise<void> => {
  await expect(box.getByTestId("cal-output")).toContainText("Sortie en direct");
  await expect(box.getByRole("group", { name: "La lyre va bouger en direct" })).toBeVisible();
};

for (const [button, command] of [["Rendre la main", "position.releaseTop"], ["Retour au repos", "position.home"]] as const) {
  test(`manual calibration: « ${button} » of the pad is refused when the output went live unheard, and the head stays`, async ({ page }) => {
    const errors = watchErrors(page);
    await page.setViewportSize({ width: 1400, height: 900 });
    const live = await calUnheardLive(page, [command]);
    await login(page);
    const spot = await calSetup(page);
    try {
      const box = await calLiveBehindBack(page, live);
      const before = await calManual(page);
      await box.locator(".calibration-pad").getByRole("button", { name: button, exact: true }).click();
      await calAsksAgain(box);
      expect(live.calls[command]).toEqual([expect.objectContaining({ requireStandby: true })]);
      expect(await calManual(page)).toEqual(before); // still held where it was: nothing was released
    } finally {
      await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
      await calRestore(page, spot);
    }
    expect(errors.filter((e) => !new RegExp(`Failed to load resource.*${command.replace(".", "\\.")}`).test(e))).toEqual([]);
  });
}

test("manual calibration: « Dégeler » of the pad is refused when the output went live unheard, and the head stays frozen", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await calUnheardLive(page, ["motion.unfreeze"]);
  await login(page);
  const spot = await calSetup(page);
  const lock = async () => ((await api(page, "position.list", { fixtures: ["spot"] })) as { id: string; lock?: unknown; locked?: unknown }[])[0];
  try {
    const box = await calLiveBehindBack(page, live);
    await api(page, "motion.freeze", { fixtures: ["spot"], level: "hard" });
    const frozen = JSON.stringify(await lock());
    const unfreeze = box.locator(".calibration-pad").getByTestId("xy-unfreeze");
    await unfreeze.click();
    await expect(unfreeze).toHaveClass(/armed/);
    await page.waitForTimeout(700); // a second press too close to the first is a double press, not a confirmation
    await unfreeze.click(); // armed by the first press, fired by the second
    await calAsksAgain(box);
    expect(live.calls["motion.unfreeze"]).toEqual([expect.objectContaining({ requireStandby: true })]);
    expect(JSON.stringify(await lock())).toBe(frozen);
  } finally {
    await api(page, "motion.unfreeze", { fixtures: ["spot"] }).catch(() => undefined);
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  expect(errors.filter((e) => !/Failed to load resource.*motion\.unfreeze/.test(e))).toEqual([]);
});

test("manual calibration: an inversion is refused when the output went live unheard, and the patch is not written", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await calUnheardLive(page, ["venue.fixture.orient"]);
  await login(page);
  const spot = await calSetup(page);
  try {
    const box = await calLiveBehindBack(page, live);
    const before = (await calHead(page)).orientation;
    const written = live.calls["venue.fixture.orient"]!.length;
    await box.getByRole("button", { name: "Inverser X (pan)", exact: true }).click();
    await calAsksAgain(box);
    expect(live.calls["venue.fixture.orient"]!.slice(written)).toEqual([expect.objectContaining({ requireStandby: true, invertPan: true })]);
    expect((await calHead(page)).orientation).toEqual(before);
  } finally {
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  expect(errors.filter((e) => !/Failed to load resource.*venue\.fixture\.orient/.test(e))).toEqual([]);
});

test("manual calibration: a travel correction is refused when the output went live unheard, and nothing is written", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await calUnheardLive(page, ["venue.fixture.travel.set"]);
  await login(page);
  const spot = await calSetup(page);
  try {
    const box = await calLiveBehindBack(page, live);
    await box.getByLabel("Course pan (°)").fill("500");
    await box.getByRole("button", { name: "Corriger pour ce modèle" }).click();
    await calAsksAgain(box);
    expect(live.calls["venue.fixture.travel.set"]).toEqual([expect.objectContaining({ requireStandby: true, panMax: 500 })]);
    expect(((await api(page, "venue.fixture.travel", { fixture: "spot" })) as CalTravel).model).toBeNull();
  } finally {
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  expect(errors.filter((e) => !/Failed to load resource.*venue\.fixture\.travel\.set/.test(e))).toEqual([]);
});

test("manual calibration: a DMX mode change is refused when the output went live unheard, and the mode stays", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await calUnheardLive(page, ["venue.fixture.mode"]);
  await login(page);
  const spot = await calSetup(page);
  try {
    await api(page, "venue.fixture.put", { fixture: { ...(await calHead(page)), mode: "Basic" } });
    const box = await calLiveBehindBack(page, live);
    const finer = box.getByTestId("manual-finer");
    await finer.getByText("Changer de mode DMX").click();
    await finer.getByRole("button", { name: /Standard/ }).first().click();
    await finer.getByRole("region", { name: /Passer en « Standard »/ }).getByRole("button", { name: "Appliquer" }).click();
    await calAsksAgain(box);
    expect(live.calls["venue.fixture.mode"]!.filter((b) => !b.dryRun)).toEqual([expect.objectContaining({ requireStandby: true, mode: "Standard" })]);
    expect((await calHead(page)).mode).toBe("Basic");
  } finally {
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  expect(errors.filter((e) => !/Failed to load resource.*venue\.fixture\.mode/.test(e))).toEqual([]);
});

test("manual calibration: a pad arrow refused when the output went live unheard sends one refused write and asks for the confirmation", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await calUnheardLive(page, ["position.set"]);
  await login(page);
  const spot = await calSetup(page);
  try {
    const box = await calLiveBehindBack(page, live);
    const before = await calManual(page);
    const pad = box.locator(".calibration-pad .xy .pad");
    await pad.focus();
    await pad.press("ArrowRight");
    await calAsksAgain(box);
    await page.waitForTimeout(400);
    expect(live.calls["position.set"]).toEqual([expect.objectContaining({ requireStandby: true })]);
    expect(await calManual(page)).toEqual(before);
  } finally {
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  expect(errors.filter((e) => !/Failed to load resource.*position\.set/.test(e))).toEqual([]);
});

const calUndoSpotXml = (): string => readFileSync(new URL("../fixtures/spot.qxf", import.meta.url)).toString().replace("<Model>Spot 7</Model>", "<Model>Spot Undo</Model>").replace(" <Physical>\n  <Bulb", ' <Mode Name="Basic 2">\n  <Physical>\n   <Focus Type="Head" PanMax="360" TiltMax="180"/>\n  </Physical>\n  <Channel Number="0">Pan</Channel>\n  <Channel Number="1">Tilt</Channel>\n  <Channel Number="2">Dimmer</Channel>\n </Mode>\n <Physical>\n  <Bulb');

test("manual calibration: « Défaire » a mode change is not offered on a standby read earlier, and is once the move is confirmed", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const spot = await calSetup(page);
  // a definition with two 8-bit modes besides the 16-bit one: after a change between them the panel still offers to change mode
  await api(page, "fixture.definition.add", { name: "test-undo-spot.qxf", xml: calUndoSpotXml(), replace: true });
  try {
    await api(page, "venue.fixture.put", { fixture: { ...(await calHead(page)), model: "Spot Undo", mode: "Basic" } });
    await asDesk(page, "output.standby", { on: true });
    const box = await calOpenManual(page, { confirm: false, aim: false });
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
    const finer = box.getByTestId("manual-finer");
    await finer.getByText("Changer de mode DMX").click();
    await finer.getByRole("button", { name: /Basic 2/ }).first().click();
    await finer.getByRole("region", { name: /Passer en « Basic 2 »/ }).getByRole("button", { name: "Appliquer" }).click();
    await expect(finer.getByText(/Mode changé : « Basic 2 »/)).toBeVisible();
    // undoing writes the patch back: not offered while the panel acts on the strength of a standby it read
    await expect(finer.getByRole("button", { name: /Défaire/ })).toHaveCount(0);
    await asDesk(page, "output.standby", { on: false });
    await box.getByRole("group", { name: "La lyre va bouger en direct" }).getByRole("button", { name: "Faire bouger la lyre" }).click();
    await expect(finer.getByRole("button", { name: /Défaire/ })).toBeVisible();
  } finally {
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
    await api(page, "library.delete", { id: "shared/test-undo-spot.qxf", force: true }).catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("manual calibration: a mode change refused once the show kept its own copy of the venue says it stays on that copy", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const spot = await calSetup(page);
  try {
    await api(page, "venue.fixture.put", { fixture: { ...(await calHead(page)), mode: "Basic" } });
    await asDesk(page, "output.standby", { on: true });
    const box = await calOpenManual(page, { confirm: false, aim: false });
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
    // what the server answers when the output went live after it detached the venue (the shared-venue case, cut in mocha)
    await page.route("**/api/plugins/light/commands/venue.fixture.mode", async (route) => {
      if ((route.request().postDataJSON() as { dryRun?: boolean }).dryRun) return route.continue();
      return route.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ error: "la sortie est en direct", detail: { reason: "output-live", detached: true } }) });
    });
    const finer = box.getByTestId("manual-finer");
    await finer.getByText("Changer de mode DMX").click();
    await finer.getByRole("button", { name: /Standard/ }).first().click();
    await finer.getByRole("region", { name: /Passer en « Standard »/ }).getByRole("button", { name: "Appliquer" }).click();
    await calAsksAgain(box);
    await expect(box.getByTestId("cal-copy")).toContainText("reste rattaché à sa copie du lieu");
  } finally {
    await page.unroute("**/api/plugins/light/commands/venue.fixture.mode").catch(() => undefined);
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  expect(errors.filter((e) => !/Failed to load resource.*venue\.fixture\.mode/.test(e))).toEqual([]);
});

test("manual calibration: the correction by hand survives a refusal, and is still there once the move is confirmed", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  const live = await calUnheardLive(page, ["calibration.correct"]);
  await login(page);
  const spot = await calSetup(page);
  try {
    const box = await calLiveBehindBack(page, live);
    const center = (await calManual(page))!;
    await box.getByRole("button", { name: "Mesurer l'écart" }).click(); // measuring moves nothing: not refused
    await expect(box.getByTestId("manual-gap")).toContainText("avant");
    await box.getByRole("button", { name: "Appliquer" }).click();
    await calAsksAgain(box);
    live.hold(false);
    await page.getByRole("group", { name: "La lyre va bouger en direct" }).getByRole("button", { name: "Faire bouger la lyre" }).click();
    // the panel was not torn down: its measure and its pad are there, no new aim was needed
    await expect(box.getByTestId("manual-gap")).toContainText("avant");
    await expect(box.locator(".calibration-pad .xy")).toBeVisible();
    expect(await calManual(page)).toEqual(center);
  } finally {
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  expect(errors.filter((e) => !/Failed to load resource.*(calibration\.correct|position\.set)/.test(e))).toEqual([]);
});

test("manual calibration: a live output said by a refused aim is not kept when the link is then cut", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  let hold = false;
  let down = false;
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    if (down) {
      void ws.close();
      return;
    }
    sockets.push(ws);
    const server = ws.connectToServer();
    ws.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (hold && typeof message === "string" && message.includes("light:state")) return;
      ws.send(message);
    });
  });
  await login(page);
  const spot = await calSetup(page);
  try {
    await asDesk(page, "output.standby", { on: true });
    const box = await calOpenManual(page, { confirm: false, aim: false });
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
    await box.getByLabel("Repère").selectOption("marque");
    hold = true;
    await asDesk(page, "output.standby", { on: false }); // live, unheard
    await box.getByRole("button", { name: "Viser le repère" }).click();
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en direct"); // said by the refusal
    // then the link is cut and stays cut: that « live » is no more known than a standby would be
    down = true;
    for (const ws of sockets) void ws.close();
    await expect(box.getByTestId("cal-output")).not.toContainText("Sortie en direct");
    await expect(box.getByTestId("cal-output")).toContainText("Réessayer");
    await expect(box.getByRole("group", { name: "La lyre va bouger en direct" })).toBeVisible();
  } finally {
    down = false;
    hold = false;
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  expect(errors.filter((e) => !/Failed to load resource.*position\.aim/.test(e))).toEqual([]);
});

test("manual calibration: with the link cut, « Réessayer » reads nothing that could be taken for a standby", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  let down = false;
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    if (down) {
      void ws.close();
      return;
    }
    sockets.push(ws);
    ws.connectToServer();
  });
  let reads = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/api/plugins/light/state")) reads++;
  });
  await login(page);
  const spot = await calSetup(page);
  try {
    await asDesk(page, "output.standby", { on: true });
    const box = await calOpenManual(page, { confirm: false, aim: false });
    await expect(box.getByTestId("cal-output")).toContainText("Sortie en veille");
    down = true;
    for (const ws of sockets) void ws.close();
    await expect(box.getByRole("button", { name: "Réessayer" })).toBeVisible();
    reads = 0;
    // HTTP still answers (standby), but no event could say that the output goes live afterwards: not taken
    await box.getByRole("button", { name: "Réessayer" }).click();
    await page.waitForTimeout(700);
    expect(await box.getByTestId("cal-output").innerText()).not.toContain("Sortie en veille");
    await expect(box.getByRole("button", { name: "Réessayer" })).toBeVisible();
    await expect(box.getByRole("group", { name: "La lyre va bouger en direct" })).toBeVisible();
    expect(reads).toBe(0);
  } finally {
    down = false;
    await asDesk(page, "output.standby", { on: false }).catch(() => undefined);
    await calRestore(page, spot);
  }
  expect(errors).toEqual([]);
});

test("manual calibration: the correction pad moves the head around the aim, then the gap is corrected on the mark", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const spot = await calSetup(page);
  const canvas = ((await api(page, "look.get", { id: "checker" })) as { canvas: string }).canvas;
  const applies = calCalls(page, "calibration.correct", (body) => body.includes('"apply":true'));
  try {
    const box = await calOpenManual(page);
    await expect.poll(() => calManual(page)).not.toBeNull();
    const center = (await calManual(page))!;
    // a 16-bit head: ± 10° by default, the real step said
    await expect(box.getByRole("radio", { name: "± 10°" })).toHaveAttribute("aria-checked", "true");
    await expect(box.getByTestId("manual-step")).toContainText("canal fin");
    await expect(box.getByTestId("manual-finer")).toHaveCount(0);
    // the pad by its arrows (deterministic): a hundredth of ± 10° a press, around the computed aim
    const pad = box.locator(".calibration-pad .xy .pad");
    await pad.focus();
    for (let i = 0; i < 5; i++) await pad.press("ArrowRight");
    for (let i = 0; i < 3; i++) await pad.press("ArrowUp");
    await expect.poll(async () => Math.round(((await calManual(page))!.pan - center.pan) * 540 * 10) / 10).toBe(1);
    await expect.poll(async () => Math.round(((await calManual(page))!.tilt - center.tilt) * 270 * 10) / 10).toBe(0.6);
    // measured: the gap before and after, nothing written yet
    await box.getByRole("button", { name: "Mesurer l'écart" }).click();
    await expect(box.getByTestId("manual-gap")).toContainText("avant");
    await expect(box.locator(".manual-cal-report")).toContainText("Décalage pan");
    expect((await calHead(page)).orientation?.panOffset ?? 0).toBe(0);
    await box.screenshot({ path: "test-results/t8-manual-correct.png" });
    // the head moved since the measure: the gap is greyed, « Appliquer » gone until measured again
    await pad.focus();
    await pad.press("ArrowLeft");
    await expect(box.getByTestId("manual-stale")).toContainText("mesurer de nouveau");
    await expect(box.getByRole("button", { name: "Appliquer" })).toHaveCount(0);
    await box.screenshot({ path: "test-results/t8-manual-stale.png" });
    await box.getByRole("button", { name: "Mesurer l'écart" }).click();
    await expect(box.getByTestId("manual-stale")).toHaveCount(0);
    // a slow link: the measure is answered while the panel's own read of the position is still on its way. Nothing
    // moved since, so it is not announced; « Appliquer » only waits for that read
    let open = () => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    await page.route("**/commands/position.list", async (route) => {
      await gate;
      await route.continue().catch(() => undefined);
    });
    try {
      const sent = page.waitForResponse((r) => r.url().endsWith("/commands/position.set"));
      await pad.focus();
      await pad.press("ArrowRight");
      await sent;
      // a press while the pad's write is still on its way is ignored: wait for it
      await expect(box.getByRole("button", { name: "Mesurer l'écart" })).not.toHaveAttribute("aria-disabled", "true");
      await box.getByRole("button", { name: "Mesurer l'écart" }).click();
      await expect(box.getByRole("button", { name: "Mesurer l'écart" })).not.toHaveAttribute("aria-busy", "true");
      await expect(box.getByTestId("manual-gap")).toContainText("avant");
      await expect(box.getByTestId("manual-stale")).toHaveCount(0);
      await expect(box.getByRole("button", { name: "Appliquer" })).toHaveCount(0);
    } finally {
      open();
    }
    await expect(box.getByRole("button", { name: "Appliquer" })).toBeVisible();
    await expect(box.getByTestId("manual-stale")).toHaveCount(0);
    await page.unroute("**/commands/position.list");
    // applied (a double press writes once): the offsets written, the head keeps its aim, the fields show them
    await box.getByRole("button", { name: "Appliquer" }).dblclick();
    await expect(box.locator(".manual-cal-report")).toContainText("Correction appliquée");
    expect(applies()).toBe(1);
    const o = (await calHead(page)).orientation!;
    expect(Math.abs(o.panOffset ?? 0) + Math.abs(o.tiltOffset ?? 0)).toBeGreaterThan(0);
    await expect(box.getByLabel("Décalage pan (°)", { exact: true })).toHaveValue(calFr(o.panOffset ?? 0));
    await expect(box.getByLabel("Décalage tilt (°)", { exact: true })).toHaveValue(calFr(o.tiltOffset ?? 0));
    // measured again on the corrected head: no gap left, « Appliquer » is no longer the primary action
    await box.getByRole("button", { name: "Mesurer l'écart" }).click();
    await expect(box.getByRole("button", { name: "Appliquer" })).not.toHaveClass(/primary/);

    // a narrower pad: ± 2°
    await box.getByRole("radio", { name: "± 2°" }).click();
    await expect(box.getByRole("radio", { name: "± 2°" })).toHaveAttribute("aria-checked", "true");

    // a stop just around where the head is: the pad pushed past it is said, and the server's note too
    const held = (await calManual(page))!;
    const at = (held.pan - 0.5) * 540;
    await api(page, "venue.fixture.orient", { id: "spot", limits: { pan: [Math.round((at - 0.3) * 10) / 10, Math.round((at + 0.3) * 10) / 10] } });
    await pad.focus();
    await pad.press("Shift+ArrowRight");
    await expect(box.getByText(/Le pad demande au-delà de la butée \(pan\)/)).toBeVisible();
    await box.getByRole("button", { name: "Mesurer l'écart" }).click();
    await expect(box.locator(".manual-cal-report")).toContainText("au-delà de la butée");
    await api(page, "venue.fixture.orient", { id: "spot", limits: null });

    // a look moving the head: the server's refusal stays where the operator works
    await api(page, "look.put", { look: { id: "manual-motion", name: "Calibration manuelle mouvement", canvas, technique: { kind: "aucune" }, channels: { targets: [{ fixture: "spot", offset: 0 }], steps: [[40]] } } });
    await api(page, "position.release", { fixtures: ["spot"] });
    await api(page, "look.go", { id: "manual-motion" });
    await box.getByRole("button", { name: "Mesurer l'écart" }).click();
    await expect(box.locator(".manual-cal-correct").getByRole("alert")).toContainText("un look la déplace");
  } finally {
    await api(page, "look.stop", { id: "manual-motion" }).catch(() => undefined);
    await api(page, "look.delete", { id: "manual-motion", force: true }).catch(() => undefined);
    await calRestore(page, spot);
  }
  expect(errors.filter((e) => !calRefused(e, "calibration.correct"))).toEqual([]);
});

test("manual calibration: an arrow pressed right after aiming again steps from the aim, not from where the head was read before", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const spot = await calSetup(page);
  let open = () => {};
  try {
    const box = await calOpenManual(page);
    const pad = box.locator(".calibration-pad .xy .pad");
    await expect(pad).toHaveAttribute("aria-valuetext", /^pan [+−]?0,00°, tilt [+−]?0,00°$/);
    await pad.focus();
    // five degrees away from the aim, and read by the panel
    for (let i = 0; i < 5; i++) await pad.press("Shift+ArrowRight");
    await expect(pad).toHaveAttribute("aria-valuetext", /^pan \+10,00°/);
    await expect.poll(() => calManual(page)).not.toBeNull();
    // a slow link: the position is not read again before the next press
    const gate = new Promise<void>((resolve) => (open = resolve));
    await page.route("**/commands/position.list", async (route) => {
      await gate;
      await route.continue().catch(() => undefined);
    });
    const aimed = page.waitForResponse((r) => r.url().endsWith("/commands/position.aim"));
    await box.getByRole("button", { name: /^Viser/ }).click();
    const aim = ((await (await aimed).json()) as { result: { results: { pan: number }[] } }).result.results[0]!.pan;
    // the answer drawn (the pad's spoken value follows the output, which this link has not read back)
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    const sent = page.waitForRequest((r) => r.url().endsWith("/commands/position.set"));
    await pad.focus();
    await pad.press("ArrowRight");
    const { pan } = (await sent).postDataJSON() as { pan: number };
    expect(Math.abs(pan - aim) * 540).toBeLessThan(0.5);
    // what the pad says it shows: the point asked while it holds one, else the head's
    const shown = box.locator(".calibration-pad .xy-position");
    open();
    await expect(pad).toHaveAttribute("aria-valuetext", /^pan \+0,/);
    // aimed again, and another console puts the head back where this panel last read it before the panel reads again:
    // the read brings no change, and the pad must still end up showing it, not the aim
    for (let i = 0; i < 5; i++) await pad.press("Shift+ArrowRight");
    await expect(pad).toHaveAttribute("aria-valuetext", /^pan \+10,/);
    await expect.poll(async () => Math.round(((await calManual(page))!.pan - aim) * 540)).toBe(10);
    const away = (await calManual(page))!;
    // past the comparison the arrows armed themselves (1.5 s after the last write), which would hide a missing one
    await page.waitForTimeout(2500);
    const again = new Promise<void>((resolve) => (open = resolve));
    await page.unroute("**/commands/position.list");
    await page.route("**/commands/position.list", async (route) => {
      await again;
      await route.continue().catch(() => undefined);
    });
    const second = page.waitForResponse((r) => r.url().endsWith("/commands/position.aim"));
    await box.getByRole("button", { name: /^Viser/ }).click();
    await (await second).finished();
    await expect(shown).toHaveText(/^[+−]?0,00°/);
    await page.evaluate(async (at) => {
      await fetch("/api/plugins/light/commands/position.set", { method: "POST", headers: { authorization: `Bearer ${sessionStorage.getItem("token")}`, "content-type": "application/json" }, body: JSON.stringify({ fixtures: ["spot"], ...at }) });
    }, away);
    open();
    await expect(shown).toHaveText(/^\+10,/);
  } finally {
    open();
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await calRestore(page, spot);
  }
});

test("manual calibration: the assistant keeps its heads when its first read is answered after a later one", async ({ page }) => {
  await login(page);
  const spot = await calSetup(page);
  let open = () => {};
  try {
    // the patch is read after the assistant's first read has left, and that first read is answered last
    let first = () => {};
    const firstLeft = new Promise<void>((resolve) => (first = resolve));
    const gate = new Promise<void>((resolve) => (open = resolve));
    let patched = false;
    let early = 0;
    await page.route("**/commands/position.list", async (route) => {
      if (!patched) {
        early++;
        first();
        await gate;
      }
      await route.continue().catch(() => undefined);
    });
    await page.route("**/commands/venue.fixture.list", async (route) => {
      await firstLeft;
      await page.waitForTimeout(500); // every read of the page's first render has left
      patched = true;
      await route.continue().catch(() => undefined);
    });
    await openPage(page, "Lieu");
    await page.getByText("Calibrer les lyres").click();
    const tab = page.locator(".calibration").getByRole("tab", { name: "Manuelle" });
    await expect(tab).toBeVisible();
    let answered = 0;
    page.on("response", (r) => void (r.url().endsWith("/commands/position.list") && answered++));
    open();
    await expect.poll(() => answered).toBeGreaterThanOrEqual(early);
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    await expect(tab).toBeVisible();
  } finally {
    open();
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await calRestore(page, spot);
  }
});

test("manual calibration: an 8-bit head moves by whole steps, opens wider and is offered its 16-bit mode", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const spot = await calSetup(page);
  try {
    await api(page, "venue.fixture.put", { fixture: { ...(await calHead(page)), mode: "Basic" } });
    const box = await calOpenManual(page);
    // 360° / 255 = 1.4° a step: ± 45° by default, whole steps, the 16-bit mode named with a way to change
    await expect(box.getByRole("radio", { name: "± 45°" })).toHaveAttribute("aria-checked", "true");
    await expect(box.getByTestId("manual-step")).toContainText("sans canal fin");
    await expect(box.getByTestId("manual-step")).toContainText("pan 1,41°");
    await expect(box.getByTestId("manual-finer")).toContainText("« Standard »");
    await box.getByTestId("manual-finer").getByText("Changer de mode DMX").click();
    await expect(box.getByTestId("manual-finer").locator("fieldset")).toBeVisible();
    await box.screenshot({ path: "test-results/t8-manual-8bit.png" });
    // measured, then the pad's arrow: it lands on the 8-bit grid, and one whole step is a move (the gap greyed, nothing to apply)
    const pad = box.locator(".calibration-pad .xy .pad");
    await expect.poll(() => calManual(page)).not.toBeNull();
    const before = (await calManual(page))!;
    await box.getByRole("button", { name: "Mesurer l'écart" }).click();
    await expect(box.getByTestId("manual-gap")).toContainText("avant");
    await expect(box.getByTestId("manual-stale")).toHaveCount(0);
    await pad.focus();
    await pad.press("ArrowRight");
    await expect.poll(async () => (await calManual(page))!.pan).not.toBe(before.pan);
    const pan = (await calManual(page))!.pan;
    expect(Math.abs(pan * 255 - Math.round(pan * 255))).toBeLessThan(1e-6);
    await expect(box.getByTestId("manual-stale")).toBeVisible();
    await expect(box.getByTestId("manual-preview")).toHaveClass(/manual-cal-stale/);
    await expect(box.getByRole("button", { name: "Appliquer" })).toHaveCount(0);
    // back in the 16-bit mode: ± 10°, no mode to offer
    await api(page, "venue.fixture.put", { fixture: { ...(await calHead(page)), mode: "Standard" } });
    await expect(box.getByTestId("manual-finer")).toHaveCount(0);
    await expect(box.getByTestId("manual-step")).not.toContainText("sans canal fin");
  } finally {
    await calRestore(page, spot);
  }
  expect(errors).toEqual([]);
});

test("manual calibration: opened from the fixture's panel, frozen hard, touch and phone sizes", async ({ browser }) => {
  const ctx = await browser.newContext({ hasTouch: true, viewport: { width: 1180, height: 820 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
  const page = await ctx.newPage();
  const errors = watchErrors(page);
  await login(page);
  const spot = await calSetup(page);
  try {
    await openPage(page, "Lieu");
    await page.evaluate('document.querySelector(".stage-plan")?.scrollIntoView({ block: "center" })');
    const body = page.locator('.stage-plan g.fixture[data-fixture="spot"]').first();
    await openFixturePanel(page, body);
    await page.locator(".fixture-panel").getByRole("button", { name: "Calibration manuelle" }).click();
    // the assistant opens on its manual tab, on this head
    const assistant = page.locator("details.calibration-box").filter({ has: page.locator("summary", { hasText: "Calibrer les lyres" }) });
    await expect(assistant).toHaveAttribute("open", "");
    const box = page.locator(".calibration");
    await expect(box.getByRole("tab", { name: "Manuelle" })).toHaveAttribute("aria-selected", "true");
    await expect(box.getByLabel("Lyres")).toHaveValue("spot");
    await box.getByRole("button", { name: "Faire bouger la lyre" }).click();
    await box.getByLabel("Repère").selectOption("marque");
    await box.getByRole("button", { name: "Viser le repère" }).click();
    await expect(box.locator(".calibration-pad .xy")).toBeVisible();
    await box.scrollIntoViewIfNeeded();
    await box.screenshot({ path: "test-results/t8-manual-tablet.png" });

    // frozen hard: aiming and correcting are off with the reason, a switch is refused by the server and said
    await asDesk(page, "motion.freeze", { fixtures: ["spot"], level: "hard" });
    await expect(box.getByText(/^Lyre figée en dur/)).toBeVisible();
    await expect(box.getByRole("button", { name: "Viser de nouveau" })).toBeDisabled();
    await expect(box.getByRole("button", { name: "Mesurer l'écart" })).toBeDisabled();
    await box.getByRole("button", { name: "Échanger pan et tilt", exact: true }).click();
    await expect(box.locator(".manual-cal-orient").getByRole("alert")).toBeVisible();
    expect((await calHead(page)).orientation?.swapPanTilt ?? false).toBe(false);
    // offsets and stops stay editable: written, the head not aimed again, no refusal said beside the pad
    const yaw = box.getByLabel("Cap (°)", { exact: true });
    await yaw.fill("4");
    await yaw.press("Enter");
    await expect.poll(async () => (await calHead(page)).orientation?.yaw).toBe(4);
    // a stop around where the head is held: nothing to say; one away from it: it stays beyond until unfrozen, said
    const tiltAt = Math.round(((await calManual(page))!.tilt - 0.5) * 270);
    const around: [number, number] = [tiltAt - 5, tiltAt + 5];
    const away: [number, number] = tiltAt > 0 ? [tiltAt - 30, tiltAt - 20] : [tiltAt + 20, tiltAt + 30];
    await box.getByLabel("Butée tilt · de").fill(String(around[0]));
    await box.getByLabel("Butée tilt · à").fill(String(around[1]));
    await box.getByLabel("Butée tilt · à").press("Enter");
    await expect.poll(async () => (await calHead(page)).orientation?.limits?.tilt).toEqual(around);
    await expect(box.getByTestId("manual-stop-frozen")).toHaveCount(0);
    await box.getByLabel("Butée tilt · de").fill(String(away[0]));
    await box.getByLabel("Butée tilt · à").fill(String(away[1]));
    await box.getByLabel("Butée tilt · à").press("Enter");
    await expect.poll(async () => (await calHead(page)).orientation?.limits?.tilt).toEqual(away);
    await expect(box.getByTestId("manual-stop-frozen")).toContainText("jusqu'à ce qu'elle soit défigée");
    await expect(box.locator(".manual-cal-aim").getByRole("alert")).toHaveCount(0);
    await box.screenshot({ path: "test-results/t8-manual-frozen.png" });
    await asDesk(page, "motion.unfreeze", { fixtures: ["spot"] });
    await expect(box.getByRole("button", { name: "Viser de nouveau" })).toBeEnabled();
    // unfrozen: the refusals said while frozen are gone
    await expect(box.locator(".manual-cal-orient").getByRole("alert")).toHaveCount(0);
    await expect(box.getByTestId("manual-stop-frozen")).toHaveCount(0);

    // a phone, an 8-bit head (its mode section shown): nothing wider than the screen, every control a finger's size
    await api(page, "venue.fixture.put", { fixture: { ...(await calHead(page)), mode: "Basic" } });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(box.getByTestId("manual-finer")).toBeVisible();
    await box.getByRole("button", { name: "Viser de nouveau" }).scrollIntoViewIfNeeded();
    expect(await page.evaluate<number>("document.documentElement.scrollWidth")).toBeLessThanOrEqual(390);
    const small = await box.locator(".cal-tabs button, .calibration > [role=tabpanel] > .fields select, .calibration > [role=tabpanel] > .fields input, .manual-cal button, .manual-cal input, .manual-finer summary").evaluateAll((items) =>
      items
        .filter((i) => i.getClientRects().length > 0)
        .filter((i) => {
          const r = i.getBoundingClientRect();
          return r.height < 44 || r.width < 44;
        })
        .map((i) => `${i.tagName} ${i.getAttribute("aria-label") ?? i.textContent} ${Math.round(i.getBoundingClientRect().width)}×${Math.round(i.getBoundingClientRect().height)}`),
    );
    expect(small).toEqual([]);
    await box.screenshot({ path: "test-results/t8-manual-phone.png" });
  } finally {
    await asDesk(page, "motion.unfreeze", { fixtures: ["spot"] }).catch(() => undefined);
    await calRestore(page, spot);
    await ctx.close();
  }
  expect(errors.filter((e) => !calRefused(e, "venue.fixture.orient"))).toEqual([]);
});

test("manual calibration in English: field values read back without a thousands separator, the stops capitalised", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const spot = await calSetup(page);
  try {
    await page.evaluate(() => localStorage.setItem("lang", "en"));
    await page.reload();
    await api(page, "venue.fixture.travel.set", { fixture: "spot", scope: "model", panMax: 1080 });
    const box = await calOpenManual(page, { confirm: false, aim: false, venue: "Venue", assistant: "Calibrate the moving heads", tab: "Manual" });
    await box.getByRole("group", { name: "The head will move live" }).getByRole("button", { name: "Move the head" }).click();
    await expect(box.getByLabel("Pan travel (°)")).toHaveValue("1080");
    // written back unchanged: nothing to correct, the button stays off
    await expect(box.getByRole("button", { name: "Correct for this model" })).toBeDisabled();
    await expect(box.getByRole("group", { name: "Pan stop" })).toBeVisible();
    await expect(box.getByLabel("Tilt stop · from")).toBeVisible();
    await box.getByLabel("Heading (°)", { exact: true }).fill("-12.5");
    await box.getByLabel("Heading (°)", { exact: true }).press("Enter");
    await expect.poll(async () => (await calHead(page)).orientation?.yaw).toBe(-12.5);
    await expect(box.getByLabel("Heading (°)", { exact: true })).toHaveValue("−12.5");
    await box.screenshot({ path: "test-results/t8-manual-en.png" });
  } finally {
    await page.evaluate(() => localStorage.removeItem("lang"));
    await calRestore(page, spot);
  }
  expect(errors).toEqual([]);
});

test("group editor: nested DCAs multiply", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Show");
  // a DCA on one bar
  await page.getByRole("button", { name: "+ Nouveau groupe" }).click();
  let editor = page.locator(".group-editor");
  await editor.getByLabel("Nom", { exact: true }).fill("LED bar public");
  await editor.locator("fieldset.checklist", { hasText: "Projecteurs" }).getByLabel("Bar 0").check();
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  // a parent DCA holding it
  await page.getByRole("button", { name: "+ Nouveau groupe" }).click();
  editor = page.locator(".group-editor");
  await editor.getByLabel("Nom", { exact: true }).fill("Ambiance");
  await editor.locator("fieldset.checklist", { hasText: "Sous-groupes" }).getByLabel("LED bar public").check();
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await api(page, "group.level", { id: "ambiance", level: 0.5 });
  await api(page, "group.level", { id: "led-bar-public", level: 0.5 });
  const list = (await api(page, "group.list")) as { id: string; effectiveLevel: number }[];
  expect(list.find((g) => g.id === "led-bar-public")!.effectiveLevel).toBe(0.25); // 50 % × 50 %
  await page.screenshot({ path: "test-results/groups.png", fullPage: true });
  // a sub-group still in use: the question says where, and « no » keeps it
  await page.getByRole("button", { name: "Modifier LED bar public" }).click();
  await page.locator(".group-editor").getByRole("button", { name: "Supprimer" }).click();
  expect(await dismissQuestion(page)).toContain("groupe « Ambiance » (sous-groupe)");
  expect(((await api(page, "group.list")) as { id: string }[]).some((g) => g.id === "led-bar-public")).toBe(true);
  await page.locator(".group-editor").getByRole("button", { name: "Fermer", exact: true }).click();
  // edit then delete
  await page.getByRole("button", { name: "Modifier Ambiance" }).click();
  onceDialog(page, (d) => void d.accept());
  await page.locator(".group-editor").getByRole("button", { name: "Supprimer" }).click();
  await expect.poll(async () => ((await api(page, "group.list")) as { id: string }[]).some((g) => g.id === "ambiance")).toBe(false);
  await api(page, "group.delete", { id: "led-bar-public", force: true });
  expect(errors).toEqual([]);
});

test("rules: a type limit, relaxed by the show, seen on the output and explained", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  await api(page, "look.go", { id: "masks" });
  await openPage(page, "Lieu");
  const panel = page.locator(".rules-panel");
  const form = panel.locator(".rule-form");
  // the engine's Reset protection reads as words, without a conflict badge nor its name twice
  const builtin = panel.locator("table.rules tr", { hasText: "Protection du canal Reset" });
  await expect(builtin).toContainText("canaux à plage Reset");
  await expect(builtin).toContainText("tenus au repos");
  await expect(builtin).not.toContainText("{");
  await expect(builtin).not.toContainText("(intégrée)");
  await expect(builtin.locator(".badge.conflict")).toHaveCount(0);
  await expect(builtin.locator(".rule-notes")).toContainText("Règle du moteur, ni supprimable ni modifiable"); // its notes written, not only hovered
  // type level: Bar 4 dimmer max 50 %
  await form.getByLabel("Niveau").selectOption("type");
  await form.getByLabel("Portée").first().selectOption("model");
  await form.locator("select[aria-label='Portée']").selectOption("Bar 4");
  await form.getByLabel("max %").fill("50");
  await form.getByRole("button", { name: "+ Ajouter la règle" }).click();
  await expect(panel.locator("table.rules tr", { hasText: "Gradateur max 50 %" })).toBeVisible();
  await expect.poll(async () => (await dmx(page))[0]).toBe(128);
  // show level: everything max 80 % — more specific level, relaxes the type's limit
  await form.getByLabel("Niveau").selectOption("show");
  await form.getByLabel("Portée").first().selectOption("all");
  await form.getByLabel("max %").fill("80");
  await form.getByRole("button", { name: "+ Ajouter la règle" }).click();
  await expect.poll(async () => (await dmx(page))[0]).toBe(204);
  await panel.getByLabel("Règles en vigueur pour un projecteur").selectOption("bar-0");
  await expect(panel.locator("table.effective")).toContainText("max ← Gradateur max 80 %");
  await page.screenshot({ path: "test-results/rules.png", fullPage: true });
  for (const name of ["Gradateur max 80 %", "Gradateur max 50 %"]) await panel.getByRole("button", { name: `Supprimer ${name}` }).click();
  await expect.poll(async () => (await dmx(page))[0]).toBe(255);
  // a bounded duration: at full for a second at most, then held just under 90 %
  await form.getByLabel("au-dessus de (%)").fill("90");
  await form.getByLabel("pendant (s) au plus").fill("1");
  await form.getByRole("button", { name: "+ Ajouter la règle" }).click();
  await expect(panel.locator("table.rules tr", { hasText: "Gradateur ≥ 90 % 1 s max" })).toBeVisible();
  await expect.poll(async () => (await dmx(page))[0], { timeout: 5000 }).toBe(229);
  await panel.getByRole("button", { name: "Supprimer Gradateur ≥ 90 % 1 s max" }).click();
  await expect.poll(async () => (await dmx(page))[0]).toBe(255);
  // for some callers only: it checks their launches and leaves the output alone
  await form.getByLabel("max %").fill("50");
  await form.locator("fieldset", { hasText: "seulement pour" }).getByLabel("IA (MCP)").check();
  await form.locator("fieldset", { hasText: "seulement pour" }).getByLabel("Bénévole").check();
  await form.getByRole("button", { name: "+ Ajouter la règle" }).click();
  const scoped = panel.locator("table.rules tr", { hasText: "Gradateur max 50 % (IA (MCP), Bénévole)" });
  await expect(scoped).toContainText("seulement pour : IA (MCP), Bénévole");
  await expect.poll(async () => (await dmx(page))[0]).toBe(255); // the output is not bounded by it
  const saved = ((await api(page, "rule.list")) as { show: { id: string; appliesTo?: { origins?: string[]; roles?: string[] } }[] }).show.find((r) => r.appliesTo);
  expect(saved!.appliesTo).toEqual({ origins: ["mcp"], roles: ["benevole"] });
  await panel.getByRole("button", { name: "Supprimer Gradateur max 50 % (IA (MCP), Bénévole)" }).click();
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("MIDI mapping: learn a note, assign a look, the note starts it", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  await openPage(page, "MIDI");
  await page.getByRole("button", { name: "+ Nouveau mapping" }).click();
  const editor = page.locator(".mapping-editor");
  await editor.getByRole("button", { name: "Apprendre" }).click();
  await expect(editor.getByRole("button", { name: "Arrêter l'écoute" })).toBeVisible();
  await api(page, "midi.in", { port: "Web MIDI · test", bytes: [0x90, 50, 100] }); // the note played on a controller
  await expect(editor.getByLabel("Note / CC")).toHaveValue("50");
  await editor.getByLabel("Cible").selectOption("hole");
  await expect(editor).toContainText("n'éteint jamais"); // the chosen mode explains itself
  await page.screenshot({ path: "test-results/midi-mapping-editor.png" });
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.locator(".midi table tr", { hasText: "hole" })).toBeVisible();
  // reverse search: play the note, the list keeps only what it plays
  const rows = page.locator(".midi table tr");
  await page.getByRole("button", { name: /Écouter une entrée/ }).click();
  await expect(page.getByRole("button", { name: /J'écoute/ })).toBeVisible();
  await api(page, "midi.in", { port: "Web MIDI · test", bytes: [0x90, 50, 100] });
  await expect(page.locator(".heard")).toContainText("note 50 · ch1");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("hole");
  await page.screenshot({ path: "test-results/midi-reverse-search.png" });
  // an unmapped note says so, and offers to map it
  await page.getByRole("button", { name: /Écouter une entrée/ }).click();
  await expect(page.getByRole("button", { name: /J'écoute/ })).toBeVisible();
  await api(page, "midi.in", { port: "Web MIDI · test", bytes: [0x90, 51, 100] });
  await expect(page.locator(".heard")).toContainText("rien n'est mappé");
  await page.getByRole("button", { name: "+ La mapper" }).click();
  await expect(page.locator(".mapping-editor").getByLabel("Note / CC")).toHaveValue("51");
  await page.locator(".mapping-editor").getByRole("button", { name: "Fermer" }).click();
  await page.getByRole("button", { name: "Revoir tous les mappings" }).click();
  await expect(rows.filter({ hasText: "hole" })).toBeVisible();
  await expect.poll(() => rows.count()).toBeGreaterThan(1);
  await api(page, "midi.in", { port: "Web MIDI · test", bytes: [0x90, 50, 100] });
  await expect.poll(async () => ((await api(page, "look.list")) as { id: string; active: boolean }[]).find((l) => l.id === "hole")?.active).toBe(true);
  await page.screenshot({ path: "test-results/midi-mapping.png", fullPage: true });
  await page.getByRole("button", { name: "Modifier hole" }).click();
  onceDialog(page, (dialog) => dialog.accept());
  await page.locator(".mapping-editor").getByRole("button", { name: "Supprimer" }).click();
  await expect(page.locator(".midi table tr", { hasText: "hole" })).toHaveCount(0);
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("MIDI mapping: a pitch bend written by an AI client opens as one and saves as one", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  // its feedback goes to note 5: the number it carries, never seen as an input number
  await api(page, "midi.mapping.put", { mapping: { id: "ui-bend", label: "Molette", input: { type: "pitchbend", channel: 3, number: 5 }, threshold: 64, feedback: "note", on: { command: "look.go", args: { id: "hole" } } } });
  try {
    await openPage(page, "MIDI");
    await expect(page.locator(".midi table tr", { hasText: "Molette" })).toContainText("pitch bend ch3"); // no number shown
    await page.getByRole("button", { name: "Modifier Molette" }).click();
    const editor = page.locator(".mapping-editor");
    const type = editor.getByRole("combobox", { name: "Type", exact: true });
    await expect(type).toHaveValue("pitchbend");
    await expect(type.locator("option:checked")).toHaveText("pitch bend");
    await expect(type).toHaveAccessibleDescription(/au repos la molette vaut 64/);
    await expect(editor.getByLabel("Note / CC")).toHaveCount(0); // the wheel has no number
    await expect(editor.getByLabel("Canal")).toHaveValue("3");
    await expect(editor.getByLabel("N° du retour")).toHaveValue("5"); // where its feedback goes, shown
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    const saved = ((await api(page, "midi.mapping.list")) as { id: string; input: { type: string; channel: number; number: number }; threshold: number; feedback: string }[]).find((m) => m.id === "ui-bend");
    expect(saved).toMatchObject({ input: { type: "pitchbend", channel: 3, number: 5 }, threshold: 64, feedback: "note" });
  } finally {
    await api(page, "midi.mapping.delete", { id: "ui-bend" });
  }
  expect(errors).toEqual([]);
});

test("MIDI mapping: choosing pitch bend offers the wheel's rest as threshold, no feedback, and gives the note's number back", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "MIDI");
  await page.getByRole("button", { name: "+ Nouveau mapping" }).click();
  const editor = page.locator(".mapping-editor");
  const type = editor.getByRole("combobox", { name: "Type", exact: true });
  await expect(editor.getByLabel("Note / CC")).toHaveValue("36");
  await type.selectOption("pitchbend");
  await expect(editor.getByLabel("Note / CC")).toHaveCount(0);
  await expect(editor.getByLabel("Seuil")).toHaveValue("64");
  await expect(editor.getByRole("combobox", { name: "Retour" })).toHaveValue("none");
  await expect(editor.getByLabel("N° du retour")).toHaveCount(0);
  await expect(editor.getByRole("combobox", { name: "Mode" }).locator("option", { hasText: "Basculer" })).toHaveCount(1); // once per push
  await expect(editor.getByRole("combobox", { name: "Course de la molette" })).toHaveCount(0); // a button: no travel to choose
  // a level action follows the wheel: from 0, its upper half by default; a button again: above the rest
  await editor.getByRole("combobox", { name: "Action" }).selectOption("dca");
  await expect(editor.getByLabel("Seuil")).toHaveValue("0");
  await expect(editor.getByRole("combobox", { name: "Course de la molette" })).toHaveValue("upper");
  await editor.getByRole("combobox", { name: "Action" }).selectOption("look");
  await expect(editor.getByLabel("Seuil")).toHaveValue("64");
  // a button's own threshold survives a trip through a level action
  await editor.getByLabel("Seuil").fill("100");
  await editor.getByRole("combobox", { name: "Action" }).selectOption("dca");
  await expect(editor.getByLabel("Seuil")).toHaveValue("0");
  await editor.getByRole("combobox", { name: "Action" }).selectOption("look");
  await expect(editor.getByLabel("Seuil")).toHaveValue("100");
  await editor.getByRole("combobox", { name: "Retour" }).selectOption("cc"); // a feedback chosen anyway: its number shows
  await expect(editor.getByLabel("N° du retour")).toHaveValue("0");
  await editor.getByRole("combobox", { name: "Retour" }).selectOption("none");
  await type.selectOption("note");
  // what the wheel took comes back: the number, the threshold, the feedback
  await expect(editor.getByLabel("Note / CC")).toHaveValue("36");
  await expect(editor.getByLabel("Seuil")).toHaveValue("0");
  await expect(editor.getByRole("combobox", { name: "Retour" })).toHaveValue("note");
  // a wheel learnt, then a pad: the pad gets them back too
  await editor.getByRole("button", { name: "Apprendre" }).click();
  await expect(editor.getByRole("button", { name: "Arrêter l'écoute" })).toBeVisible();
  await api(page, "midi.in", { port: "Web MIDI · test", bytes: [0xe0, 0x00, 0x7f] });
  await expect(type).toHaveValue("pitchbend");
  await expect(editor.getByLabel("Seuil")).toHaveValue("64");
  await editor.getByRole("button", { name: "Apprendre" }).click();
  await expect(editor.getByRole("button", { name: "Arrêter l'écoute" })).toBeVisible();
  await api(page, "midi.in", { port: "Web MIDI · test", bytes: [0x90, 40, 30] });
  await expect(editor.getByLabel("Note / CC")).toHaveValue("40");
  await expect(editor.getByLabel("Seuil")).toHaveValue("0");
  await expect(editor.getByRole("combobox", { name: "Retour" })).toHaveValue("note");
  await editor.getByRole("button", { name: "Fermer" }).click();
  expect(errors).toEqual([]);
});

test("MIDI mapping: « ignore repeats », offered for a CC in toggle or trigger only, unticked by default, saved and read back", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "MIDI");
  await page.getByRole("button", { name: "+ Nouveau mapping" }).click();
  const editor = page.locator(".mapping-editor");
  const repeats = editor.getByRole("checkbox", { name: /Ignorer les répétitions/ });
  await expect(repeats).toHaveCount(0); // a note: not offered
  await editor.getByRole("combobox", { name: "Type", exact: true }).selectOption("cc");
  await editor.getByLabel("Note / CC").fill("33");
  const mode = editor.getByRole("combobox", { name: "Mode" });
  await mode.selectOption("toggle");
  await expect(repeats).not.toBeChecked(); // unticked by default
  await expect(repeats).toHaveAccessibleName("Ignorer les répétitions"); // its label only, its help read once, as its description
  await expect(repeats).toHaveAccessibleDescription(/moins de 150 ms/);
  await page.setViewportSize({ width: 1280, height: 900 });
  const label = editor.locator("label.row", { hasText: "Ignorer les répétitions" });
  const help = editor.locator("small.hint", { hasText: "moins de 150 ms" });
  const line = await label.evaluate((el) => parseFloat((globalThis as unknown as { getComputedStyle(e: unknown): { lineHeight: string; fontSize: string } }).getComputedStyle(el).fontSize));
  expect((await label.boundingBox())!.height).toBeLessThan(line * 2.2); // the label on one line, not squeezed by its help
  await help.click(); // the help is not part of the label: a click on it ticks nothing
  await expect(repeats).not.toBeChecked();
  await mode.selectOption("latch");
  await expect(repeats).toHaveCount(0); // a latch: not offered
  await mode.selectOption("trigger");
  await repeats.check();
  await editor.getByLabel("Cible").selectOption("hole");
  await editor.getByLabel("Libellé").fill("Pad répété");
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  const saved = async () => ((await api(page, "midi.mapping.list")) as { id: string; label: string; ignoreRepeats?: boolean }[]).find((m) => m.label === "Pad répété");
  try {
    expect(await saved()).toMatchObject({ ignoreRepeats: true });
    await page.getByRole("button", { name: "Modifier Pad répété" }).click();
    await expect(repeats).toBeChecked();
    await editor.getByRole("button", { name: "Fermer" }).click();
  } finally {
    const m = await saved();
    if (m) await api(page, "midi.mapping.delete", { id: m.id });
  }
  expect(errors).toEqual([]);
});

test("MIDI mapping: a wheel to a DCA, its upper half by default, then its whole travel, saved and read back", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "MIDI");
  await page.getByRole("button", { name: "+ Nouveau mapping" }).click();
  const editor = page.locator(".mapping-editor");
  await editor.getByRole("combobox", { name: "Type", exact: true }).selectOption("pitchbend");
  await editor.getByLabel("Canal").fill("6");
  await editor.getByRole("combobox", { name: "Action" }).selectOption("dca");
  await editor.getByLabel("Cible").selectOption({ index: 1 });
  const range = editor.getByRole("combobox", { name: "Course de la molette" });
  await expect(range).toHaveValue("upper");
  await expect(range).toHaveAccessibleDescription(/le bas de la molette ne fait rien/);
  // no threshold for a level: shown at 0, not to be typed, and said why
  await expect(editor.getByLabel("Seuil")).toHaveValue("0");
  await expect(editor.getByLabel("Seuil")).toHaveAttribute("readonly", "");
  await expect(editor.getByLabel("Seuil")).toHaveAccessibleDescription(/n'a pas de seuil/);
  await editor.getByLabel("Libellé").fill("Molette DCA");
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  type Saved = { id: string; label: string; input: { type: string }; threshold: number; scale: { inMin: number }; levelArg?: string };
  const saved = async () => ((await api(page, "midi.mapping.list")) as Saved[]).find((m) => m.label === "Molette DCA");
  try {
    expect(await saved()).toMatchObject({ input: { type: "pitchbend" }, threshold: 0, scale: { inMin: 64 }, levelArg: "level" }); // centre = 0 %
    await page.getByRole("button", { name: "Modifier Molette DCA" }).click();
    await expect(range).toHaveValue("upper");
    await range.selectOption("full");
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect.poll(async () => (await saved())?.scale.inMin).toBe(0); // bottom = 0 %, centre = 50 %
    await page.getByRole("button", { name: "Modifier Molette DCA" }).click();
    await expect(range).toHaveValue("full");
    await editor.getByRole("button", { name: "Fermer" }).click();
  } finally {
    const m = await saved();
    if (m) await api(page, "midi.mapping.delete", { id: m.id });
  }
  expect(errors).toEqual([]);
});

test("MIDI mapping: an older wheel to a level, its scale written by hand, keeps it and loses its jump at the centre", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const group = ((await api(page, "group.list")) as { id: string }[])[0]!.id;
  await api(page, "midi.mapping.put", { mapping: { id: "ui-old-bend", label: "Vieille molette", input: { type: "pitchbend", channel: 7, number: 0 }, threshold: 64, scale: { inMin: 32 }, on: { command: "group.level", args: { id: group } }, levelArg: "level", feedback: "none" } });
  try {
    await openPage(page, "MIDI");
    await page.getByRole("button", { name: "Modifier Vieille molette" }).click();
    const editor = page.locator(".mapping-editor");
    const range = editor.getByRole("combobox", { name: "Course de la molette" });
    await expect(range).toHaveValue("custom");
    await expect(range.locator("option:checked")).toHaveText("Personnalisée (départ 32)");
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    const saved = ((await api(page, "midi.mapping.list")) as { id: string; threshold: number; scale: { inMin: number } }[]).find((m) => m.id === "ui-old-bend");
    expect(saved).toMatchObject({ threshold: 0, scale: { inMin: 32 } });
  } finally {
    await api(page, "midi.mapping.delete", { id: "ui-old-bend" });
  }
  expect(errors).toEqual([]);
});

/** A device with one input the test plays (the test browser has no MIDI); every status text the page ever shows, kept. */
async function fakeWebMidi(page: Page): Promise<(bytes: number[]) => Promise<void>> {
  await page.addInitScript(() => {
    const pad = { id: "pad", name: "Pad", state: "connected", onmidimessage: null as null | ((e: { data: Uint8Array }) => void) };
    const g = globalThis as unknown as { fakePad: typeof pad; statusSeen: string[] };
    g.fakePad = pad;
    g.statusSeen = [];
    const access = { inputs: new Map([["pad", pad]]), outputs: new Map(), onstatechange: null as null | (() => void) };
    (globalThis as unknown as { fakeAccess: typeof access }).fakeAccess = access;
    (navigator as unknown as { requestMIDIAccess: () => Promise<unknown> }).requestMIDIAccess = async () => access;
    const dom = globalThis as unknown as { document: { querySelectorAll(s: string): Iterable<{ textContent: string | null }> }; MutationObserver: new (cb: () => void) => { observe(target: unknown, o: object): void } };
    new dom.MutationObserver(() => {
      for (const el of dom.document.querySelectorAll("[role=status]")) g.statusSeen.push(el.textContent ?? "");
    }).observe(dom.document, { subtree: true, childList: true, characterData: true });
  });
  return (bytes) => playWebMidi(page, [bytes]);
}

/** Deliver a group of synthetic MIDI messages in the same browser turn. */
async function playWebMidi(page: Page, messages: number[][]): Promise<void> {
  await page.evaluate((group) => {
    const { fakePad } = globalThis as unknown as { fakePad: { onmidimessage: (event: { data: Uint8Array }) => void } };
    for (const bytes of group) fakePad.onmidimessage({ data: new Uint8Array(bytes) });
  }, messages);
}

test("Web MIDI: show edits keep the port and absolute releases while encoder detents stay in the active session", async ({ page }) => {
  const play = await fakeWebMidi(page);
  const port = "Web MIDI · Pad";
  const heldMapping = "relative-trial-flash";
  const encoderMapping = "relative-trial-encoder";
  let sendRelease: (() => void) | undefined;
  let closed = 0;
  const generations: string[] = [];
  await page.routeWebSocket(/\/api\/ws/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((wire) => {
      const request = JSON.parse(String(wire)) as { t: string; path?: string; body?: { messages?: { bytes: number[]; showSession?: string }[] } };
      if (request.t === "req" && request.path?.endsWith("/midi.web.closed")) closed++;
      if (request.t === "req" && request.path?.endsWith("/midi.in")) {
        for (const event of request.body?.messages ?? []) {
          if (event.bytes[1] === 17 && event.showSession) generations.push(event.showSession);
          if (event.bytes[1] === 15 && event.bytes[2] === 0) {
            sendRelease = () => server.send(wire);
            return;
          }
        }
      }
      server.send(wire);
    });
  });
  await login(page);
  await openPage(page, "MIDI", true);
  const relay = page.getByRole("checkbox", { name: /MIDI de ce navigateur/ });
  const state = async () => {
    const response = await page.request.get("/api/plugins/light/state", { headers: { authorization: "Bearer ui-test-token" } });
    return (await response.json()) as { blackout: boolean; showGeneration: string; midiShowSession: string };
  };
  await api(page, "midi.mapping.put", { mapping: {
    id: heldMapping, input: { type: "cc", channel: 3, number: 15, port },
    mode: "momentary", on: { command: "blackout", args: { on: true } }, off: { command: "blackout", args: { on: false } }, feedback: "none",
  } });
  try {
    await relay.check();
    await expect(page.locator(".midi .bar span[role=status]").first()).toHaveText("Pad");
    await play([0xb2, 15, 127]);
    await expect.poll(async () => (await state()).blackout).toBe(true);
    await play([0xb2, 15, 0]);
    await expect.poll(() => Boolean(sendRelease)).toBe(true);
    const armed = await state();
    await api(page, "fader.put", { fader: { id: heldMapping, name: "T9 test fader", channels: [{ fixture: "bar-0", offset: 0 }], level: 0 } });
    const next = await state();
    expect(next.showGeneration).not.toBe(armed.showGeneration);
    expect(next.midiShowSession).toBe(armed.midiShowSession);
    expect(next.blackout).toBe(true);
    expect(closed).toBe(0);
    sendRelease?.();
    await expect.poll(async () => (await state()).blackout).toBe(false);

    // The relay was already open when this mapping was created.
    await api(page, "midi.mapping.put", { mapping: {
      id: encoderMapping, input: { type: "cc", channel: 3, number: 17, port, exactPort: true, encoding: "relative-offset" },
      on: { command: "position.nudge", args: { fixtures: ["spot"] } }, levelArg: "pan", scale: { step: 0.02 }, feedback: "none",
    } });
    await expect(async () => {
      await play([0xb2, 17, 64]);
      await expect.poll(() => generations.at(-1), { timeout: 300 }).toBe(next.midiShowSession);
    }).toPass();
    await api(page, "position.set", { fixtures: ["spot"], pan: 0.3 });
    await playWebMidi(page, [[0xb2, 17, 65], [0xb2, 17, 65], [0xb2, 17, 65]]);
    await expect.poll(async () =>
      ((await api(page, "position.list", { fixtures: ["spot"] })) as { manual: { pan: number } }[])[0]?.manual.pan,
    ).toBeCloseTo(0.36);
    expect(closed).toBe(0);
  } finally {
    await relay.uncheck();
    await api(page, "blackout", { on: false });
    await api(page, "position.release", { fixtures: ["spot"] });
    await api(page, "midi.mapping.delete", { id: encoderMapping });
    await api(page, "midi.mapping.delete", { id: heldMapping });
    await api(page, "fader.delete", { id: heldMapping, force: true });
  }
});

test("Web MIDI: the first connection never says « paused », even while it is on its way", async ({ page }) => {
  await fakeWebMidi(page);
  await login(page);
  await openPage(page, "MIDI");
  await page.getByRole("checkbox", { name: /MIDI de ce navigateur/ }).check(); // kept: on again at the reload
  await page.reload(); // the MIDI page opens with Web MIDI on, while the live connection is still on its way
  const status = page.locator(".midi .bar span[role=status]").first();
  await expect(status).toHaveText("Pad");
  const seen = await page.evaluate(() => (globalThis as unknown as { statusSeen: string[] }).statusSeen);
  expect(seen.filter((s) => s.includes("Relais en pause"))).toEqual([]);
  await page.getByRole("checkbox", { name: /MIDI de ce navigateur/ }).uncheck();
});

test("Web MIDI: a right missing (403) stops the relay, says how to resume, and lists no input as relayed", async ({ page }) => {
  const play = await fakeWebMidi(page);
  let reached = 0;
  // as the real server answers an account without midi:input: 403 on midi.in and on midi.web.closed alike. The first two
  // messages' answers come late, after the 403 of the third (one accepted, one refused), and the « closed » of the stopped
  // relay's input later still, once Web MIDI is switched off: none of them may change what is said
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const msg = JSON.parse(String(message)) as { t: string; id?: number; path?: string };
      const answer = (code: number, body: unknown) => ws.send(JSON.stringify({ t: "res", id: msg.id, status: code, body }));
      if (msg.t === "req" && msg.path?.endsWith("/midi.in")) {
        reached++;
        if (reached === 1) setTimeout(() => answer(200, { ok: true }), 400);
        else if (reached === 2) setTimeout(() => answer(500, { error: "refusé pour le test" }), 400);
        else answer(403, { error: "droit requis : midi:input" });
      } else if (msg.t === "req" && msg.path?.endsWith("/midi.web.closed")) setTimeout(() => answer(403, { error: "droit requis : midi:input" }), 1000);
      else server.send(message);
    });
  });
  await login(page);
  await openPage(page, "MIDI");
  const relay = page.getByRole("checkbox", { name: /MIDI de ce navigateur/ });
  await relay.check();
  const status = page.locator(".midi .bar span[role=status]").first();
  const alert = page.locator(".midi .bar [role=alert]");
  await expect(status).toHaveText("Pad");
  await play([0x90, 40, 100]); // accepted, but late
  await play([0x80, 40, 0]); // refused, but late
  await play([0x90, 41, 100]); // refused at once for the right: the relay stops
  const stopped = "Relais Web MIDI arrêté : ce compte n'a pas le droit d'envoyer du MIDI (midi:input). Une fois le droit donné, décocher puis recocher Web MIDI.";
  await expect(alert).toHaveText(stopped);
  await expect(status).toHaveText("arrêté");
  await page.waitForTimeout(600); // the late « accepted » and the late refusal came: nothing said changes
  await expect(alert).toHaveText(stopped);
  await expect(status).toHaveText("arrêté");
  expect(reached).toBe(3);
  await play([0x90, 42, 100]).catch(() => undefined); // its relay is gone: nothing more sent
  await page.waitForTimeout(100);
  expect(reached).toBe(3);
  await relay.uncheck();
  await expect(alert).toHaveCount(0);
  // the stopped relay's « closed » goes once its last requests are answered (~400 ms), refused (403) a second later: it
  // comes now, Web MIDI off, and must not stop the next relay
  await page.waitForTimeout(1300);
  await relay.check(); // on again, as the alert says: tried again, nothing said before
  await expect(status).toHaveText("Pad");
  await expect(alert).toHaveCount(0);
  await relay.uncheck();
});

test("Web MIDI: an administrator saves the relay policy and an open browser applies it", async ({ page, browser }) => {
  const admin = await browser.newPage();
  const play = await fakeWebMidi(page);
  let received = 0;
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const request = JSON.parse(String(message)) as { t: string; id?: number; path?: string };
      if (request.t === "req" && request.path?.endsWith("/midi.in")) {
        received++;
        const reply = (code: number) => ws.send(JSON.stringify({ t: "res", id: request.id, status: code, body: {} }));
        if (received === 1) setTimeout(() => reply(429), 150);
        else reply(received === 2 ? 403 : 200);
      } else server.send(message);
    });
  });
  await login(page);
  const settingsLink = page.getByRole("button", { name: "Réglages" });
  await settingsLink.click();
  await expect(page.getByRole("heading", { name: "Relais Web MIDI" })).toHaveCount(0);
  await openPage(page, "MIDI");
  const relay = page.getByRole("checkbox", { name: /MIDI de ce navigateur/ });
  const status = page.locator(".midi .bar span[role=status]").first();
  const alert = page.locator(".midi .bar [role=alert]");
  await relay.check();
  await expect(status).toHaveText("Pad");

  await login(admin, "9999");
  try {
    await openPage(admin, "Réglages");
    await admin.getByRole("link", { name: "Relais Web MIDI" }).click();
    const panel = admin.locator("#settings-web-midi");
    const window = panel.getByLabel("Fenêtre de regroupement (ms)");
    const rate = panel.getByLabel("Débit (lots/s)");
    const burst = panel.getByLabel("Réserve (lots)");
    const stop = panel.getByRole("checkbox", { name: /Arrêter le relais/ });
    await expect(window).toHaveValue("15");
    await expect(rate).toHaveValue("400");
    await expect(burst).toHaveValue("800");
    await expect(stop).toBeChecked();
    const uncapped = panel.getByRole("checkbox", { name: /Lever le plafond/ });
    await expect(uncapped).not.toBeChecked();
    await uncapped.check();
    await panel.screenshot({ path: "test-results/web-midi-admin-desktop.png" });
    await admin.setViewportSize({ width: 390, height: 844 });
    await expect(panel).toBeVisible();
    await panel.screenshot({ path: "test-results/web-midi-admin-phone.png" });
    await window.fill("40");
    await rate.fill("501");
    await burst.fill("901");
    await stop.uncheck();
    const read = page.waitForResponse(async (response) => {
      if (!response.url().endsWith("/midi.web.policy") || !response.ok()) return false;
      const answer = await response.json() as { result: { stopOnForbidden: boolean } };
      return !answer.result.stopOnForbidden;
    });
    await panel.getByRole("button", { name: "Enregistrer" }).click();
    await expect(panel.getByRole("status")).toHaveText("Réglage enregistré");
    await read;
    expect(await api(admin, "midi.status")).toMatchObject({
      webMidiRelay: { batchWindowMs: 40, ratePerSecond: 501, burst: 901, stopOnForbidden: false, uncappedFlood: true },
    });
    await playWebMidi(page, [[0x90, 40, 100], [0x90, 41, 100], [0xb0, 7, 100]]);
    await expect(alert).toContainText("Le relais reprend après une courte pause.");
    await expect(status).toHaveText("Pad");
    await play([0x80, 40, 0]);
    await page.waitForTimeout(220);
    expect(received).toBe(2); // queued CC, new note and late 429 retry were all dropped
    await page.waitForTimeout(850);
    expect(received).toBe(2); // 403 was never retried
    await play([0x90, 42, 100]);
    await expect.poll(() => received).toBe(3);
    await expect(alert).toHaveCount(0);
    await relay.uncheck();
  } finally {
    await api(admin, "midi.web.configure", { batchWindowMs: 15, ratePerSecond: 400, burst: 800, stopOnForbidden: true, uncappedFlood: false });
    await admin.close();
  }
});

test("Web MIDI: custom roles can administer or relay without dashboard access", async ({ page, browser }) => {
  const request = page.request;
  const headers = { authorization: "Bearer ui-test-token" };
  const settingsPeer = await browser.newPage();
  const adminRole = await request.post("/api/auth/roles", { headers, data: { name: "Test administration MIDI", rights: ["auth:admin"] } });
  expect(adminRole.status()).toBe(201);
  const { id: adminRoleId } = await adminRole.json() as { id: string };
  const midiRole = await request.post("/api/auth/roles", { headers, data: { name: "Test relais MIDI", rights: ["midi:configure", "midi:input"] } });
  expect(midiRole.status()).toBe(201);
  const { id: midiRoleId } = await midiRole.json() as { id: string };
  const addUser = async (name: string, role: string, pin: string): Promise<string> => {
    const response = await request.post("/api/auth/users", { headers, data: { name, role, pin } });
    expect(response.status()).toBe(201);
    return (await response.json() as { id: string }).id;
  };
  const adminId = await addUser("Test administration MIDI", adminRoleId, "4664");
  const midiId = await addUser("Test relais MIDI", midiRoleId, "7447");

  try {
    await login(settingsPeer, "9999");
    await login(page, "4664", adminId);
    await openPage(page, "Réglages");
    await expect(page.locator("#settings-output, #settings-activity")).toHaveCount(0);
    const panel = page.locator("#settings-web-midi");
    const rate = panel.getByLabel("Débit (lots/s)");
    const save = panel.getByRole("button", { name: "Enregistrer" });
    await expect(rate).toHaveValue("400");
    await rate.fill("410");
    await rate.fill("400");
    await expect(save).toBeDisabled();
    await api(settingsPeer, "midi.web.configure", { ratePerSecond: 625 });
    await expect(rate).toHaveValue("625");
    await panel.getByLabel("Fenêtre de regroupement (ms)").fill("27");
    await save.click();
    await expect(panel.getByRole("status")).toHaveText("Réglage enregistré");
    expect(await api(settingsPeer, "midi.web.policy")).toMatchObject({ batchWindowMs: 27, ratePerSecond: 625 });

    const operator = await browser.newPage();
    try {
      const play = await fakeWebMidi(operator);
      let sent = 0;
      await operator.routeWebSocket(/\/api\/ws/, (ws) => {
        const server = ws.connectToServer();
        ws.onMessage((message) => {
          const command = JSON.parse(String(message)) as { t: string; id?: number; path?: string };
          if (command.t === "req" && command.path?.endsWith("/midi.in")) {
            sent++;
            ws.send(JSON.stringify({ t: "res", id: command.id, status: 200, body: { ok: true } }));
          } else server.send(message);
        });
      });
      await login(operator, "7447", midiId);
      await expect(operator.getByRole("button", { name: "Réglages" })).toHaveCount(0);
      await openPage(operator, "MIDI");
      const checkbox = operator.getByRole("checkbox", { name: /MIDI de ce navigateur/ });
      await checkbox.check();
      await expect(operator.locator(".midi .bar span[role=status]").first()).toHaveText("Pad");
      await play([0x90, 40, 100]);
      await expect.poll(() => sent).toBe(1);
      await checkbox.uncheck();
    } finally {
      await operator.close();
    }
  } finally {
    await api(settingsPeer, "midi.web.configure", { batchWindowMs: 15, ratePerSecond: 400 });
    await settingsPeer.close();
    await request.delete(`/api/auth/users/${adminId}`, { headers });
    await request.delete(`/api/auth/users/${midiId}`, { headers });
    await request.delete(`/api/auth/roles/${adminRoleId}`, { headers });
    await request.delete(`/api/auth/roles/${midiRoleId}`, { headers });
  }
});

test("Web MIDI: a batch dropped by the server (429) goes again at the next window, once taken never again", async ({ page }) => {
  const play = await fakeWebMidi(page);
  const bodies: { messages?: { bytes: number[] }[] }[] = [];
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const msg = JSON.parse(String(message)) as { t: string; id?: number; path?: string; body?: { messages?: { bytes: number[] }[] } };
      if (msg.t === "req" && msg.path?.endsWith("/midi.in")) {
        bodies.push(msg.body ?? {});
        if (bodies.length === 1) return ws.send(JSON.stringify({ t: "res", id: msg.id, status: 429, body: { error: "dropped" } }));
      }
      server.send(message);
    });
  });
  await login(page);
  await openPage(page, "MIDI");
  await page.getByRole("checkbox", { name: /MIDI de ce navigateur/ }).check();
  await expect(page.locator(".midi .bar span[role=status]").first()).toHaveText("Pad");
  await play([0x90, 42, 100]);
  await expect.poll(() => bodies.length).toBe(2);
  expect(bodies[1]).toEqual({ messages: [{ port: "Web MIDI · Pad", bytes: [0x90, 42, 100] }] });
  await page.waitForTimeout(200);
  expect(bodies).toHaveLength(2); // once
  await page.getByRole("checkbox", { name: /MIDI de ce navigateur/ }).uncheck();
});

test("Web MIDI: a push dropped late as Web MIDI is switched off goes again before its « closed », never after", async ({ page }) => {
  const play = await fakeWebMidi(page);
  const order: string[] = [];
  let n = 0;
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const msg = JSON.parse(String(message)) as { t: string; id?: number; path?: string; body?: { messages?: { bytes: number[] }[] } };
      if (msg.t === "req" && msg.path?.endsWith("/midi.in")) {
        n++;
        for (const m of msg.body?.messages ?? []) order.push(`in ${m.bytes.join(",")}`);
        // the first one dropped, its 429 coming once Web MIDI is off
        if (n === 1) return void setTimeout(() => ws.send(JSON.stringify({ t: "res", id: msg.id, status: 429, body: { error: "dropped" } })), 150);
      }
      if (msg.t === "req" && msg.path?.endsWith("/midi.web.closed")) order.push("closed");
      server.send(message);
    });
  });
  await login(page);
  await openPage(page, "MIDI");
  const relay = page.getByRole("checkbox", { name: /MIDI de ce navigateur/ });
  await relay.check();
  await expect(page.locator(".midi .bar span[role=status]").first()).toHaveText("Pad");
  await play([0xe0, 0, 127]);
  await relay.uncheck();
  await page.waitForTimeout(800);
  // the relay's last flush is let go again once dropped (what « keep » would leave as it is), then « closed », then nothing
  expect(order).toEqual(["in 224,0,127", "in 224,0,127", "closed"]);
});

test("Web MIDI: an input unplugged while its push is dropped: never sent again after its « closed »", async ({ page }) => {
  const play = await fakeWebMidi(page);
  const order: string[] = [];
  let n = 0;
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const msg = JSON.parse(String(message)) as { t: string; id?: number; path?: string; body?: { messages?: { bytes: number[] }[] } };
      if (msg.t === "req" && msg.path?.endsWith("/midi.in")) {
        n++;
        for (const m of msg.body?.messages ?? []) order.push(`in ${m.bytes.join(",")}`);
        if (n === 1) return void setTimeout(() => ws.send(JSON.stringify({ t: "res", id: msg.id, status: 429, body: { error: "dropped" } })), 150);
      }
      if (msg.t === "req" && msg.path?.endsWith("/midi.web.closed")) order.push("closed");
      server.send(message);
    });
  });
  await login(page);
  await openPage(page, "MIDI");
  const relay = page.getByRole("checkbox", { name: /MIDI de ce navigateur/ });
  await relay.check();
  await expect(page.locator(".midi .bar span[role=status]").first()).toHaveText("Pad");
  await play([0xe0, 0, 127]);
  await page.evaluate(() => {
    // the device unplugged: the browser says its inputs changed
    const access = (globalThis as unknown as { fakeAccess: { inputs: Map<string, unknown>; onstatechange: null | (() => void) } }).fakeAccess;
    access.inputs.delete("pad");
    access.onstatechange?.();
  });
  await page.waitForTimeout(800); // its 429 came meanwhile
  expect(order).toEqual(["in 224,0,127", "closed"]);
  await relay.uncheck();
});

test("Web MIDI: switched off then on while a request is on its way: the old relay's « closed » comes before the new one's messages", async ({ page }) => {
  const play = await fakeWebMidi(page);
  const order: string[] = [];
  let n = 0;
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const msg = JSON.parse(String(message)) as { t: string; id?: number; path?: string; body?: { messages?: { bytes: number[] }[] } };
      if (msg.t === "req" && msg.path?.endsWith("/midi.in")) {
        n++;
        for (const m of msg.body?.messages ?? []) order.push(`in ${m.bytes.join(",")}`);
        if (n === 1) return void setTimeout(() => server.send(message), 400); // a slow link: its answer 400 ms later
      }
      if (msg.t === "req" && msg.path?.endsWith("/midi.web.closed")) order.push("closed");
      server.send(message);
    });
  });
  await login(page);
  await openPage(page, "MIDI");
  const relay = page.getByRole("checkbox", { name: /MIDI de ce navigateur/ });
  await relay.check();
  await expect(page.locator(".midi .bar span[role=status]").first()).toHaveText("Pad");
  await play([0xe0, 0, 100]);
  await relay.uncheck();
  await relay.check(); // on again before the old relay's request is answered
  await page.waitForFunction(() => typeof (globalThis as unknown as { fakePad: { onmidimessage: unknown } }).fakePad.onmidimessage === "function");
  await play([0xe0, 0, 127]); // the new relay: the wheel pushed
  await expect.poll(() => order.length).toBe(3);
  expect(order).toEqual(["in 224,0,100", "closed", "in 224,0,127"]);
  await relay.uncheck();
});

test("Web MIDI: the MIDI page left while the server drops everything: no request after its « closed »", async ({ page }) => {
  const play = await fakeWebMidi(page);
  const at: number[] = [];
  let closedAt = 0;
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const msg = JSON.parse(String(message)) as { t: string; id?: number; path?: string };
      if (msg.t === "req" && msg.path?.endsWith("/midi.in")) {
        at.push(Date.now());
        return void ws.send(JSON.stringify({ t: "res", id: msg.id, status: 429, body: { error: "dropped" } }));
      }
      if (msg.t === "req" && msg.path?.endsWith("/midi.web.closed")) closedAt = Date.now();
      server.send(message);
    });
  });
  await login(page);
  await openPage(page, "MIDI");
  const relay = page.getByRole("checkbox", { name: /MIDI de ce navigateur/ });
  await relay.check();
  await expect(page.locator(".midi .bar span[role=status]").first()).toHaveText("Pad");
  await play([0xe0, 0, 127]);
  await expect.poll(() => at.length).toBeGreaterThan(5); // sent again, one window at a time, while the server drops
  await openPage(page, "Live"); // the MIDI page left
  await page.waitForTimeout(1500);
  expect(closedAt).toBeGreaterThan(0);
  expect(at.filter((t) => t > closedAt)).toEqual([]);
  await openPage(page, "MIDI");
  await relay.uncheck();
});

test("Web MIDI: an input switched off mid-gesture sends its last value first: a rest is never lost", async ({ page }) => {
  const play = await fakeWebMidi(page);
  const values: number[][] = [];
  const order: string[] = [];
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const msg = JSON.parse(String(message)) as { t: string; path?: string; body?: { messages?: { bytes: number[] }[] } };
      if (msg.t === "req" && msg.path?.endsWith("/midi.in"))
        for (const m of msg.body?.messages ?? []) {
          values.push(m.bytes);
          order.push(`in ${m.bytes.join(",")}`);
        }
      if (msg.t === "req" && msg.path?.endsWith("/midi.web.closed")) order.push("closed");
      server.send(message);
    });
  });
  await login(page);
  await openPage(page, "MIDI");
  const relay = page.getByRole("checkbox", { name: /MIDI de ce navigateur/ });
  await relay.check();
  await expect(page.locator(".midi .bar span[role=status]").first()).toHaveText("Pad");
  await page.evaluate(() => {
    const pad = (globalThis as unknown as { fakePad: { onmidimessage: (e: { data: Uint8Array }) => void } }).fakePad;
    pad.onmidimessage({ data: new Uint8Array([0xe5, 0, 127]) }); // pushed: at once
    pad.onmidimessage({ data: new Uint8Array([0xe5, 0, 64]) }); // back at rest, inside the window
    // switched off at once, before the window ends (a click in the test's own steps would come after it)
    const dom = globalThis as unknown as { document: { querySelectorAll(s: string): Iterable<{ textContent: string | null; querySelector(s: string): { click(): void } | null }> } };
    for (const label of dom.document.querySelectorAll(".midi .bar label")) if (label.textContent?.includes("MIDI de ce navigateur")) label.querySelector("input")!.click();
  });
  await expect(relay).not.toBeChecked();
  await expect.poll(() => values.at(-1)).toEqual([0xe5, 0, 64]);
  expect(values.filter((b) => b[0] === 0xe5)).toEqual([[0xe5, 0, 127], [0xe5, 0, 64]]); // the push at once, the rest after it
  await expect.poll(() => order).toEqual(["in 229,0,127", "in 229,0,64", "closed"]); // the rest before the input is said gone
  await play([0x90, 1, 1]).catch(() => undefined); // switched off: nothing relayed any more
});

test("Web MIDI: a refusal said beside the inputs, cleared once a message passes; « paused » while reconnecting only", async ({ page }) => {
  const errors = watchErrors(page);
  // a device with one input the test plays (the test browser has no MIDI)
  await page.addInitScript(() => {
    const pad = { id: "pad", name: "Pad", state: "connected", onmidimessage: null as null | ((e: { data: Uint8Array }) => void) };
    (globalThis as unknown as { fakePad: typeof pad }).fakePad = pad;
    (navigator as unknown as { requestMIDIAccess: () => Promise<unknown> }).requestMIDIAccess = async () => ({ inputs: new Map([["pad", pad]]), outputs: new Map(), onstatechange: null });
  });
  // the live connection, through the test: it can refuse the next Web MIDI message, or hold a reconnection back
  let refuseNext = false;
  let holdBack = false;
  const pages: { close: () => Promise<void> }[] = [];
  await page.routeWebSocket(/\/api\/ws/, (ws) => {
    pages.push(ws);
    if (holdBack) return; // reconnecting, and no hub answers yet
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const msg = JSON.parse(String(message)) as { t: string; id?: number; path?: string };
      if (refuseNext && msg.t === "req" && msg.path?.endsWith("/midi.in")) {
        refuseNext = false;
        ws.send(JSON.stringify({ t: "res", id: msg.id, status: 500, body: { error: "refusé pour le test" } }));
      } else server.send(message);
    });
  });
  const play = (bytes: number[]) => page.evaluate((b) => (globalThis as unknown as { fakePad: { onmidimessage: (e: { data: Uint8Array }) => void } }).fakePad.onmidimessage({ data: new Uint8Array(b) }), bytes);
  await login(page);
  await openPage(page, "MIDI");
  const relay = page.getByRole("checkbox", { name: /MIDI de ce navigateur/ });
  await relay.check();
  const status = page.locator(".midi .bar span[role=status]").first();
  await expect(status).toHaveText("Pad"); // online at once: never « paused » on the first connection
  const alert = page.locator(".midi .bar [role=alert]");
  refuseNext = true;
  await play([0x90, 40, 100]);
  await expect(alert).toContainText("Message Web MIDI refusé : refusé pour le test");
  await expect(status).toHaveText("Pad"); // the inputs still shown beside it
  await play([0x80, 40, 0]);
  await expect(alert).toHaveCount(0); // accepted again: the refusal is over
  // the connection lost, and its reconnection held back: « paused », said as a status
  holdBack = true;
  for (const ws of pages.splice(0)) await ws.close();
  await expect(status).toContainText("Relais en pause, reconnexion…");
  holdBack = false;
  for (const ws of pages.splice(0)) await ws.close();
  await expect(status).toHaveText("Pad");
  await relay.uncheck();
  expect(errors.filter((e) => !/WebSocket/.test(e))).toEqual([]);
});

test("Web MIDI: two tabs of one browser, only one relays; the other waits, then takes over", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
  // no MIDI device in the test browser: a Web MIDI access with no input, granted at once
  await ctx.addInitScript(() => {
    (navigator as unknown as { requestMIDIAccess: () => Promise<unknown> }).requestMIDIAccess = async () => ({ inputs: new Map(), outputs: new Map(), onstatechange: null });
  });
  const [first, second] = [await ctx.newPage(), await ctx.newPage()];
  const status = (p: Page) => p.locator(".midi .bar [role=status]").filter({ hasText: /./ }).first();
  try {
    for (const p of [first, second]) {
      await login(p);
      await openPage(p, "MIDI");
    }
    await first.getByRole("checkbox", { name: /MIDI de ce navigateur/ }).check();
    await expect(status(first)).not.toContainText("En attente");
    await second.getByRole("checkbox", { name: /MIDI de ce navigateur/ }).check();
    await expect(status(second)).toContainText("En attente : un autre onglet de ce navigateur relaie déjà");
    await first.getByRole("checkbox", { name: /MIDI de ce navigateur/ }).uncheck(); // the first stops: the second takes over
    await expect(status(second)).not.toContainText("En attente");
  } finally {
    await ctx.close();
  }
});

test("Web MIDI: a browser's connection closed lets go of what its wheel held, or keeps it, as the « web » setting says", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  await api(page, "midi.mapping.put", { mapping: { id: "ui-ws-bend", label: "Molette WS", input: { type: "pitchbend", channel: 11, number: 0 }, mode: "momentary", threshold: 64, feedback: "none", on: { command: "look.go", args: { id: "hole" } }, off: { command: "look.stop", args: { id: "hole" } } } });
  const holeOn = async () => ((await api(page, "look.list")) as { id: string; active: boolean }[]).find((l) => l.id === "hole")?.active;
  /** A connection of its own, as a tab's: its id from « hello », and a push relayed for it. */
  const push = () =>
    page.evaluate(async (host) => {
      const token = sessionStorage.getItem("token");
      const { ticket } = (await (await fetch("/api/auth/ws-ticket", { method: "POST", headers: { authorization: `Bearer ${token}` } })).json()) as { ticket: string };
      const ws = new WebSocket(`ws://${host}/api/ws?ticket=${encodeURIComponent(ticket)}`, "light.control.v1.json");
      const id = await new Promise<string>((ok) => (ws.onmessage = (ev) => ok((JSON.parse(String(ev.data)) as { connection: string }).connection)));
      (globalThis as unknown as { relay: WebSocket }).relay = ws;
      // over the connection itself (REST over the WebSocket), as the page relays: the server knows the connection from the socket
      await new Promise<void>((ok) => {
        ws.onmessage = (ev) => (JSON.parse(String(ev.data)) as { t: string; id?: number }).t === "res" && ok();
        ws.send(JSON.stringify({ t: "req", id: 1, method: "POST", path: "/api/plugins/light/commands/midi.in", body: { port: "Web MIDI · Pad", bytes: [0xea, 0, 127] } }));
      });
      return id;
    }, new URL(page.url()).host);
  const closeTab = () => page.evaluate(() => (globalThis as unknown as { relay: WebSocket }).relay.close());
  try {
    await push();
    await expect.poll(holeOn).toBe(true);
    await closeTab();
    await expect.poll(holeOn).toBe(false); // the tab's connection closed: released
    await api(page, "midi.portloss.set", { web: "keep" });
    await push();
    await expect.poll(holeOn).toBe(true);
    await closeTab();
    await page.waitForTimeout(500);
    expect(await holeOn()).toBe(true); // kept
  } finally {
    await api(page, "midi.portloss.set", { web: "release" });
    await api(page, "midi.mapping.delete", { id: "ui-ws-bend" });
    await api(page, "look.stopall");
  }
  expect(errors).toEqual([]);
});

test("MIDI page: a wheel's action when its input goes, released or kept by kind of input", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "MIDI");
  const web = page.getByRole("combobox", { name: "Web MIDI du navigateur" });
  try {
    await expect(web).toHaveValue("release"); // by default
    // Web MIDI's choice is kept for this browser: the MIDI page left and opened again, still on
    const relay = page.getByRole("checkbox", { name: /MIDI de ce navigateur/ });
    await relay.check();
    await openPage(page, "Live");
    await openPage(page, "MIDI");
    await expect(relay).toBeChecked();
    await relay.uncheck();
    await expect(page.getByRole("group", { name: /Entrée perdue/ })).toHaveAccessibleDescription(/seules entrées qu.il ferme/);
    await web.selectOption("keep");
    await expect.poll(async () => ((await api(page, "midi.status")) as { portLoss: { web: string; local: string } }).portLoss).toEqual({ local: "release", rtp: "release", web: "keep" });
  } finally {
    await api(page, "midi.portloss.set", { web: "release" });
  }
  expect(errors).toEqual([]);
});

test("MIDI mapping: a pitch bend learnt fills the editor as one, and the reverse search finds its mapping", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "MIDI");
  await page.getByRole("button", { name: "+ Nouveau mapping" }).click();
  const editor = page.locator(".mapping-editor");
  await editor.getByRole("button", { name: "Apprendre" }).click();
  await expect(editor.getByRole("button", { name: "Arrêter l'écoute" })).toBeVisible();
  await api(page, "midi.in", { port: "Web MIDI · test", bytes: [0xe3, 0x00, 0x7f] }); // the wheel moved on channel 4
  await expect(editor.getByRole("combobox", { name: "Type", exact: true })).toHaveValue("pitchbend");
  await expect(editor.getByLabel("Canal")).toHaveValue("4");
  await expect(editor.getByLabel("Note / CC")).toHaveCount(0);
  await expect(editor.getByRole("combobox", { name: "Retour" })).toHaveValue("none"); // no LED on a wheel
  await expect(editor.getByLabel("Seuil")).toHaveValue("64"); // above the wheel's rest
  await editor.getByLabel("Cible").selectOption("hole");
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  try {
    const rows = page.locator(".midi table tr");
    await page.getByRole("button", { name: /Écouter une entrée/ }).click();
    await expect(page.getByRole("button", { name: /J'écoute/ })).toBeVisible();
    await api(page, "midi.in", { port: "Web MIDI · test", bytes: [0xe3, 0x10, 0x20] }); // another value: the same wheel
    await expect(page.locator(".heard")).toContainText("pitch bend · ch4");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("hole");
  } finally {
    const mine = ((await api(page, "midi.mapping.list")) as { id: string; input: { type: string; channel: number } }[]).filter((m) => m.input.type === "pitchbend" && m.input.channel === 4);
    for (const m of mine) await api(page, "midi.mapping.delete", { id: m.id });
  }
  expect(errors).toEqual([]);
});

test("channel fader: on a dashboard, it drives its channels", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  await api(page, "fader.put", { fader: { id: "blanc", name: "Blanc", channels: [{ fixture: "bar-0", offset: 2 }], level: 0 } });
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  await page.locator(".palette").getByRole("button", { name: "Fader de canaux", exact: true }).click();
  await page.locator(".dashboards .editor select").first().selectOption("blanc");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  const fader = page.getByLabel("Fader de canaux Blanc");
  await expect(fader).toBeVisible();
  await fader.fill("1000");
  await expect.poll(async () => (await dmx(page))[2]).toBe(255);
  await openPage(page, "Show");
  await expect(page.locator("section", { hasText: "Faders de canaux" }).locator("tr", { hasText: "Blanc" })).toContainText("100 %");
  await api(page, "fader.delete", { id: "blanc", force: true }); // still on the dashboard
  await expect.poll(async () => (await dmx(page))[2]).toBe(0);
  expect(errors).toEqual([]);
});

test("channel fader editor: one fader on the same channel of several fixtures", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Show");
  await page.getByRole("button", { name: "+ Nouveau fader de canaux" }).click();
  const editor = page.locator(".fader-editor");
  await editor.getByLabel("Nom", { exact: true }).fill("Strobes");
  // the same channel on every bar: the bars shown by a search, then « Strobe » ticked everywhere
  await editor.getByLabel("Chercher (nom ou adresse)").fill("bar");
  await editor.getByLabel("Même canal partout").selectOption("Strobe");
  await editor.getByRole("button", { name: "Cocher partout" }).click();
  await expect(editor.getByText("2 canal(aux) pilotés")).toBeVisible();
  await editor.getByLabel("Dosé par le DCA").selectOption("master");
  await editor.getByLabel("Borne supérieure").fill("200"); // as QLC+'s value range
  // smoothed: the output glides to the fader, 10 ms per step (a full travel in 2.55 s), eased
  await editor.getByLabel("Lissage").selectOption("10");
  await expect(editor.getByText("0 → 100 % en 2,6 s")).toBeVisible();
  await editor.getByLabel("Courbe").selectOption("ease");
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  const saved = ((await api(page, "fader.list")) as { id: string; channels: unknown[]; dca?: string; range?: unknown; smoothing?: unknown }[]).find((f) => f.id === "strobes")!;
  expect(saved.dca).toBe("master");
  expect(saved.range).toEqual({ min: 0, max: 200 });
  expect(saved.smoothing).toEqual({ curve: "ease", msPerStep: 10 });
  expect(saved.channels).toEqual([
    { fixture: "bar-0", offset: 1 },
    { fixture: "bar-1", offset: 1 },
  ]);
  await page.getByRole("button", { name: "Modifier Strobes" }).click();
  await expect(page.locator(".fader-editor").getByLabel("Bar 0 · 002:Strobe")).toBeChecked(); // opened on what it drives
  onceDialog(page, (d) => void d.accept());
  await page.locator(".fader-editor").getByRole("button", { name: "Supprimer" }).click();
  await expect(page.locator("tr", { hasText: "Strobes" })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("channel fader editor: a function picked by name narrows the fader to it (T12)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Show");
  await page.getByRole("button", { name: "+ Nouveau fader de canaux" }).click();
  const editor = page.locator(".fader-editor");
  const picker = editor.locator(".function-picker");
  await editor.getByLabel("Nom", { exact: true }).fill("Roue lyre");
  await expect(picker).toHaveCount(0); // no channel ticked yet: nothing to pick from
  await editor.getByLabel("Chercher (nom ou adresse)").fill("Lyre");
  await editor.getByLabel("Même canal partout").selectOption("Color Wheel");
  await editor.getByRole("button", { name: "Cocher partout" }).click();
  // the wheel's functions as buttons, found by a search that ignores case and dash kind
  await expect(picker.getByRole("status")).toHaveText("toute la course (0–255)");
  await picker.getByRole("searchbox", { name: "Chercher une fonction (gobo, macro…)" }).fill("red (16-31)");
  await expect(picker.locator(".function-list button")).toHaveCount(2); // the whole travel, and Red
  await picker.getByRole("button", { name: "Red (16–31)" }).click();
  await expect(editor.getByLabel("Borne inférieure")).toHaveValue("16");
  await expect(editor.getByLabel("Borne supérieure")).toHaveValue("31");
  await expect(picker.getByRole("status")).toHaveText("Red (16–31) — le fader parcourt cette fonction seulement");
  await expect(picker.getByRole("button", { name: "Red (16–31)" })).toHaveAttribute("aria-pressed", "true");
  // a limit typed by hand: an emptied field stays empty while typing, « 20 » is not « 020 », and it applies
  // when the field is left — the range becomes custom; « 300 » is brought to 255, not cut to its « 30 »
  const low = editor.getByLabel("Borne inférieure");
  await low.fill("");
  await expect(low).toHaveValue("");
  await low.fill("20");
  await expect(low).toHaveValue("20");
  await low.blur();
  await expect(picker.getByRole("status")).toHaveText("intervalle sur mesure");
  const high = editor.getByLabel("Borne supérieure");
  await high.fill("300");
  await high.blur();
  await expect(high).toHaveValue("255");
  await picker.getByRole("button", { name: "Red (16–31)" }).click();
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  const saved = ((await api(page, "fader.list")) as { id: string; range?: unknown }[]).find((f) => f.id === "roue-lyre")!;
  expect(saved.range).toEqual({ min: 16, max: 31 });
  // reopened it names the function; « the whole travel » takes it back off
  await page.getByRole("button", { name: "Modifier Roue lyre" }).click();
  const again = page.locator(".fader-editor .function-picker");
  await expect(again.getByRole("status")).toHaveText("Red (16–31) — le fader parcourt cette fonction seulement");
  await again.getByRole("button", { name: "Toute la course (0–255)" }).click();
  await expect(page.locator(".fader-editor").getByLabel("Borne supérieure")).toHaveValue("255");
  // a second channel without that function: the single range would bound it too, and it is named
  await again.getByRole("button", { name: "Red (16–31)" }).click();
  await page.locator(".fader-editor").getByLabel("Chercher (nom ou adresse)").fill("bar");
  await page.locator(".fader-editor").getByLabel("Même canal partout").selectOption("Strobe");
  await page.locator(".fader-editor").getByRole("button", { name: "Cocher partout" }).click();
  await expect(page.locator(".fader-editor .function-picker").getByRole("alert")).toContainText("Bar 0 · Strobe");
  onceDialog(page, (d) => void d.accept());
  await page.locator(".fader-editor").getByRole("button", { name: "Supprimer" }).click();
  await expect(page.locator("tr", { hasText: "Roue lyre" })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("venue plan: the selected fixture's pad keeps sending after its first gesture", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "9999");
  type Fx = { id: string; position?: { x: number; y: number; z: number } };
  const spot = ((await api(page, "venue.fixture.list")) as Fx[]).find((f) => f.id === "spot")!;
  await api(page, "venue.fixture.put", { fixture: { ...spot, position: { x: 0, y: 1, z: 4 } } });
  const manual = async () => ((await api(page, "position.list")) as { id: string; manual: { pan: number; tilt: number } | null }[]).find((h) => h.id === "spot")?.manual;
  try {
    await openPage(page, "Lieu");
    await page.evaluate('document.querySelector(".stage-plan")?.scrollIntoView({ block: "center" })');
    const body = page.locator('.stage-plan g.fixture[data-fixture="spot"] > g').first();
    await openFixturePanel(page, body, OFF_CENTRE);
    const pad = page.locator(".fixture-panel .xy .pad");
    await pad.scrollIntoViewIfNeeded();
    const p = (await pad.boundingBox())!;
    expect(p.height).toBeGreaterThan(p.width * 0.8); // square: tilt as fine as pan
    // three gestures in a row: each one reaches the head (only the first did, the send loop got stuck)
    for (const [x, y] of [[0.2, 0.8], [0.8, 0.2], [0.5, 0.5]]) {
      await page.mouse.click(p.x + p.width * x!, p.y + p.height * y!);
      await expect.poll(async () => Math.round(((await manual())?.pan ?? -1) * 10)).toBe(Math.round(x! * 10));
    }
  } finally {
    await api(page, "position.release", { fixtures: ["spot"] });
    await api(page, "venue.fixture.put", { fixture: spot });
  }
  expect(errors).toEqual([]);
});

test("show page: the Panic fallback goes from a snapshot back to a look, then to none", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const snap = (await api(page, "snapshot.save", { name: "Secours essai" })) as { id: string };
  type S = { safeSnapshot?: string; safeLook?: string };
  const settings = async () => (await api(page, "show.settings")) as S;
  try {
    await openPage(page, "Show");
    const fallback = page.locator("select").filter({ has: page.locator(`option[value="snapshot:${snap.id}"]`) }).first();
    await fallback.selectOption(`snapshot:${snap.id}`);
    await expect.poll(async () => (await settings()).safeSnapshot).toBe(snap.id);
    await fallback.selectOption("look:checker");
    await expect.poll(async () => { const s = await settings(); return [s.safeSnapshot ?? null, s.safeLook ?? null]; }).toEqual([null, "checker"]);
    await fallback.selectOption("");
    await expect.poll(async () => { const s = await settings(); return [s.safeSnapshot ?? null, s.safeLook ?? null]; }).toEqual([null, null]);
    await expect(fallback).toHaveValue("");
  } finally {
    await api(page, "show.settings.set", { safeSnapshot: null, safeLook: null });
    await api(page, "snapshot.delete", { id: snap.id, force: true });
  }
  expect(errors).toEqual([]);
});

test("show page: the startup snapshot is chosen, badged in the table, then cleared", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const snap = (await api(page, "snapshot.save", { name: "Demarrage essai" })) as { id: string };
  const settings = async () => (await api(page, "show.settings")) as { startupSnapshot?: string };
  try {
    await openPage(page, "Show");
    const select = page.getByTestId("startup-snapshot");
    await select.selectOption(snap.id);
    await expect.poll(async () => (await settings()).startupSnapshot).toBe(snap.id);
    await expect(page.locator(".snapshots tr", { hasText: "Demarrage essai" })).toContainText("démarrage");
    await select.selectOption("");
    await expect.poll(async () => (await settings()).startupSnapshot).toBeUndefined();
    await expect(page.locator(".snapshots tr", { hasText: "Demarrage essai" })).not.toContainText("démarrage");
  } finally {
    await api(page, "show.settings.set", { startupSnapshot: null });
    await api(page, "snapshot.delete", { id: snap.id });
  }
  expect(errors).toEqual([]);
});

test("faders on chosen fixtures and channels (found by address), dosing the dimmer, under one DCA", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  // whatever happens, the next tests find the bars lit: no fader left dosing their dimmers
  try {
    await api(page, "look.stopall");
    await openPage(page, "Show");
    // « Bords »: the first bar's dimmer
    await page.getByRole("button", { name: "+ Nouveau fader de canaux" }).click();
    let editor = page.locator(".fader-editor");
    await expect(editor.locator(".fixture-row", { hasText: "Bar 0" })).toContainText("U1 · 001"); // where it is patched
    await editor.getByLabel("Nom", { exact: true }).fill("Bords");
    await editor.getByRole("button", { name: "Déplier Bar 0" }).click();
    await expect(editor.locator(".channel-row", { hasText: "001:Dimmer" })).toContainText("DMX 1");
    await editor.getByLabel("Bar 0 · 001:Dimmer").check();
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect.poll(async () => (await dmx(page))[0]).toBe(0); // at 0 the bar is dark: the fader doses its dimmer
    // « Centre rouge »: the second bar's dimmer and its first red
    await page.getByRole("button", { name: "+ Nouveau fader de canaux" }).click();
    editor = page.locator(".fader-editor");
    await editor.getByLabel("Nom", { exact: true }).fill("Centre rouge");
    await editor.getByLabel("Chercher (nom ou adresse)").fill("016"); // found by its start address
    await expect(editor.locator(".fixture-row")).toHaveCount(1);
    await editor.getByRole("button", { name: "Déplier Bar 1" }).click();
    await editor.getByLabel("Bar 1 · 001:Dimmer").check();
    await editor.getByLabel("Bar 1 · 004:R1").check();
    await expect(editor.getByText("2 canal(aux) pilotés")).toBeVisible();
    await editor.screenshot({ path: "test-results/fader-tree.png" });
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    // one DCA over both faders, chosen from the DCA
    await page.getByRole("button", { name: "+ Nouveau groupe" }).click();
    const group = page.locator(".group-editor");
    await group.getByLabel("Nom", { exact: true }).fill("Barres");
    await group.getByLabel("Bords").check();
    await group.getByLabel("Centre rouge").check();
    await group.screenshot({ path: "test-results/dca-faders.png" });
    await group.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(group).toHaveCount(0);
    const faders = (await api(page, "fader.list")) as { id: string; dca?: string }[];
    expect(faders.filter((f) => f.dca === "barres").map((f) => f.id).sort()).toEqual(["bords", "centre-rouge"]);
    await api(page, "fader.level", { id: "bords", level: 1 });
    await api(page, "fader.level", { id: "centre-rouge", level: 1 });
    await api(page, "group.level", { id: "barres", level: 0.5 });
    await expect.poll(async () => { const d = await dmx(page); return [d[0], d[15], d[18]].map((v) => Math.round(v! / 10)); }).toEqual([13, 13, 26]); // both dimmers at ½; the second bar's red at its fader's full, its dimmer carrying the DCA once (T35)
    // unticked from the DCA: the fader no longer follows it
    await page.getByRole("button", { name: "Modifier Barres" }).click();
    await page.locator(".group-editor").getByLabel("Centre rouge").uncheck();
    await page.locator(".group-editor").getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect.poll(async () => ((await api(page, "fader.list")) as { id: string; dca?: string }[]).find((f) => f.id === "centre-rouge")!.dca).toBeUndefined();
  } finally {
    for (const id of ["bords", "centre-rouge"]) await api(page, "fader.delete", { id, force: true }).catch(() => undefined);
    await api(page, "group.delete", { id: "barres", force: true }).catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("rule program: created, holds a rule, activated by hand and by a Program Change", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  await api(page, "look.go", { id: "masks" });
  await openPage(page, "Lieu");
  const panel = page.locator(".rules-panel");
  await panel.getByLabel("Nom du programme").fill("Prière");
  await panel.getByLabel("Program Change (#, comme dans Live)").fill("100");
  await panel.getByRole("button", { name: "+ Ajouter le programme" }).click();
  await expect(panel.locator("table.programs tr", { hasText: "Prière" })).toContainText("PC #100");
  const form = panel.locator(".rule-form");
  await form.getByLabel("max %").fill("40");
  await form.getByLabel("Programme", { exact: true }).selectOption("priere");
  await form.getByRole("button", { name: "+ Ajouter la règle" }).click();
  await expect(panel.locator("table.rules tr", { hasText: "max 40 %" })).toContainText("Prière");
  await expect.poll(async () => (await dmx(page))[0]).toBe(255); // not active yet
  await panel.locator("table.programs tr", { hasText: "Prière" }).getByRole("button", { name: "Activer" }).click();
  await expect.poll(async () => (await dmx(page))[0]).toBe(102);
  await expect(page.locator("header .badge", { hasText: "Programme" })).toBeVisible();
  await panel.locator("table.programs tr", { hasText: "Prière" }).getByRole("button", { name: "Désactiver" }).click();
  await expect.poll(async () => (await dmx(page))[0]).toBe(255);
  await api(page, "midi.in", { port: "Web MIDI · test", bytes: [0xc0, 99] }); // a « Prière #100 » clip launched in Live
  await expect.poll(async () => (await dmx(page))[0]).toBe(102);
  await page.screenshot({ path: "test-results/programs.png", fullPage: true });
  await api(page, "program.select", { id: null });
  await api(page, "rule.delete", { where: "show", id: "gradateur-max-40" });
  await api(page, "program.delete", { id: "priere" });
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("rule program triggered by a MIDI note mapping", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "program.put", { program: { id: "annonces", name: "Annonces" } });
  await openPage(page, "MIDI");
  await page.getByRole("button", { name: "+ Nouveau mapping" }).click();
  const editor = page.locator(".mapping-editor");
  await editor.getByLabel("Note / CC").fill("51");
  await editor.getByLabel("Action").selectOption("program");
  await editor.getByLabel("Cible").selectOption("annonces");
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await api(page, "midi.in", { port: "Web MIDI · test", bytes: [0x90, 51, 100] }); // a note in a Live clip, where a PC would be ignored
  await expect.poll(async () => ((await api(page, "program.list")) as { active: string | null }).active).toBe("annonces");
  await page.getByRole("button", { name: "Modifier Annonces" }).click();
  await page.locator(".mapping-editor").getByRole("button", { name: "Supprimer" }).click();
  await api(page, "program.select", { id: null });
  await api(page, "program.delete", { id: "annonces" });
  expect(errors).toEqual([]);
});

test("song MIDI file downloaded from the songs page", async ({ page }) => {
  test.slow(); // a download cancelled by the test's own timeout under load is no download bug
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Chants");
  // the event gives the name, the finished download (bounded in time) the bytes. Awaited together with the click: an expired wait nobody awaits would be an unhandled rejection
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 10_000 }), page.getByRole("button", { name: "MIDI Chant test" }).click({ timeout: 5_000 })]);
  expect(download.suggestedFilename()).toBe("Chant test.mid");
  expect((await downloadedBytes(download)).subarray(0, 4).toString()).toBe("MThd");
  expect(errors).toEqual([]);
});

test("show archive downloaded from the files page, served by the server under the show's name (T57)", async ({ page }) => {
  test.slow(); // a download cancelled by the test's own timeout under load is no download bug
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Fichiers");
  const show = (await api(page, "show.list") as { id: string; active?: boolean }[]).find((row) => row.active)!.id;
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 10_000 }), page.getByRole("button", { name: "⤓ Sauvegarde .lightshow", exact: true }).click({ timeout: 5_000 })]);
  expect(download.suggestedFilename()).toBe(`${show}.lightshow`);
  expect((await downloadedBytes(download)).subarray(0, 2).toString()).toBe("PK");
  expect(errors).toEqual([]);
});

test("dashboard buttons: on while held (momentary), or on/off (latch)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  const active = async () => ((await api(page, "look.list")) as { id: string; active: boolean }[]).find((l) => l.id === "masks")!.active;
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  const masksCell = page.locator(".dgrid .cell", { has: page.locator("button.look", { hasText: "masks" }) });
  await masksCell.click(); // selects the widget in edit mode (its button does not take clicks there)
  await expect.poll(active).toBe(false); // editing never fires
  await page.getByLabel("Mode").selectOption("momentary");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  const button = page.locator(".dgrid button.look", { hasText: "masks" });
  await button.hover();
  await page.mouse.down();
  await expect.poll(active).toBe(true);
  await page.mouse.up();
  await expect.poll(active).toBe(false);
  // latch (the default) toggles
  const hole = page.locator(".dgrid button.look", { hasText: "hole" });
  await hole.click();
  await expect(hole).toHaveClass(/on/);
  await hole.click();
  await expect(hole).not.toHaveClass(/on/);
  // back to latch for the other tests
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  await masksCell.click();
  await page.getByLabel("Mode").selectOption("latch");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  expect(errors).toEqual([]);
});

test("dashboard editor: add a label widget and save", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  await page.locator(".palette").getByRole("button", { name: "Titre", exact: true }).click();
  await page.locator(".editor").getByLabel("Libellé", { exact: true }).fill("Mon repère");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await expect(page.locator(".w-label", { hasText: "Mon repère" })).toBeVisible();
  await page.reload();
  await expect(page.locator(".w-label", { hasText: "Mon repère" })).toBeVisible(); // saved on the server
  expect(errors).toEqual([]);
});

test("output standby: visible everywhere, then take over", async ({ page }) => {
  const errors = watchErrors(page);
  onDialog(page, (d) => void d.accept());
  await login(page, "9999");
  await openPage(page, "Réglages");
  await page.getByRole("button", { name: "⏸ Mettre en veille" }).click();
  await expect(page.locator("header .badge.standby")).toContainText("Veille");
  await openPage(page, "Live");
  await expect(page.locator("header .badge.standby")).toBeVisible(); // on every page
  await page.screenshot({ path: "test-results/standby.png" });
  await openPage(page, "Réglages");
  await page.getByRole("button", { name: "▶ Reprendre la main" }).click();
  await expect(page.locator("header .badge.standby")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("self-test with the real-time cadence of every look", async ({ page }) => {
  test.setTimeout(60_000);
  const errors = watchErrors(page);
  await login(page);
  // its own tempo, whatever the tests before left (a MIDI clock keeps its last tempo)
  const before = (await api(page, "tempo.get")) as { source: string };
  await api(page, "tempo.set", { bpm: 120, source: "manual" });
  await openPage(page, "Import");
  await page.getByLabel("Mesurer aussi la cadence").check();
  await page.getByRole("button", { name: "Lancer l'auto-test" }).click();
  const table = page.locator("table.cadence");
  await expect(table).toBeVisible({ timeout: 40_000 });
  await expect(table.locator("caption")).toContainText("120 BPM");
  expect(await table.locator("tr").count()).toBeGreaterThanOrEqual(4);
  await expect(table.locator("tr.error")).toHaveCount(0);
  await page.screenshot({ path: "test-results/selftest-cadence.png", fullPage: true });
  await api(page, "tempo.set", { source: before.source });
  expect(errors).toEqual([]);
});

test("orient a fixture on the live stage: towards a wall, the ceiling, turned by 15° or by dragging", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Lieu");
  const facing = async () => ((await api(page, "venue.fixture.list")) as { id: string; facing?: string; orientation?: { yaw: number; pitch?: number } }[]).find((f) => f.id === "bar-0")!;
  const placed = await facing();
  if (!("position" in placed)) await api(page, "venue.fixture.put", { fixture: { ...placed, position: { x: -2, y: 4.5, z: 0.2 } } }); // a beam needs a place
  await page.reload();
  await page.getByLabel("Orienter").check();
  await expect(page.locator(".orient-panel")).toContainText("Cliquer un projecteur");
  const bar = page.locator('.stage-plan g.fixture[data-fixture="bar-0"]');
  await bar.locator("rect").first().click();
  const panel = page.locator(".orient-panel");
  await panel.getByRole("button", { name: "Mur jardin (gauche)" }).click();
  await expect.poll(async () => (await facing()).facing).toBe("houseLeft");
  await expect(panel.getByRole("button", { name: "Mur jardin (gauche)" })).toHaveAttribute("aria-pressed", "true");
  await expect(bar.locator(".beam line")).toHaveCount(1); // the beam, towards jardin: to the left of the plan
  const line = bar.locator(".beam line");
  expect(Number(await line.getAttribute("x2"))).toBeLessThan(Number(await line.getAttribute("x1")));
  await expect(bar.locator("g[transform^='rotate(90']")).toHaveCount(1); // the body turns with it
  // lit, it casts its light that way: a cone of its colour, towards jardin
  await api(page, "look.go", { id: "masks" });
  const cone = page.locator('.stage-plan .light-cone[data-beam="bar-0"] polygon');
  await expect(cone).toHaveCount(1);
  const xs = ((await cone.getAttribute("points")) ?? "").split(" ").map((pt) => Number(pt.split(",")[0]));
  expect(Math.min(...xs.slice(1))).toBeLessThan(xs[0]!);
  await page.screenshot({ path: "test-results/orient-jardin.png", fullPage: true });
  await panel.getByRole("button", { name: "Plafond" }).click();
  await expect.poll(async () => (await facing()).orientation).toEqual(expect.objectContaining({ yaw: -90, pitch: 90 }));
  await expect(bar.locator(".beam .dot")).toHaveCount(1); // ⊙: towards whoever looks from above
  await panel.getByRole("button", { name: "Public" }).click();
  await panel.getByRole("button", { name: /15° \(sens des aiguilles/ }).click();
  await expect.poll(async () => (await facing()).orientation?.yaw).toBe(-15);
  await page.keyboard.press("ArrowLeft"); // the keyboard turns it back
  await expect.poll(async () => (await facing()).facing).toBe("audience");
  // drag around it: pointing at the right of the plan is cour
  await bar.locator("g").first().scrollIntoViewIfNeeded();
  const box = (await bar.locator("g").first().boundingBox())!; // the body: its centre is the fixture's
  const [cx, cy] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 150, cy, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await facing()).facing).toBe("houseRight");
  await panel.getByRole("button", { name: "Public" }).click();
  await expect.poll(async () => (await facing()).facing).toBe("audience");
  // a bar stood up, facing the audience: it stands in the face view, its four heads one above the other
  await panel.getByRole("button", { name: "┃ verticale" }).click();
  await expect.poll(async () => ((await facing()).orientation as { roll?: number } | undefined)?.roll).toBe(90);
  await expect(panel.getByRole("button", { name: "┃ verticale" })).toHaveAttribute("aria-pressed", "true");
  const cells = bar.locator("g rect:not(.selection):not(.strobe-outline):not(.bar-outline)");
  await expect(cells).toHaveCount(1); // from above, only its top
  await page.getByRole("button", { name: "Face", exact: true }).click();
  await expect(cells).toHaveCount(4);
  await expect(bar.locator("g[transform^='rotate(-90']")).toHaveCount(1);
  const [first, last] = [(await cells.first().boundingBox())!, (await cells.last().boundingBox())!];
  expect(first.y).toBeGreaterThan(last.y); // its first head at the bottom
  await page.screenshot({ path: "test-results/orient-standing-bar.png", fullPage: true });
  await panel.getByRole("button", { name: "━ horizontale" }).click();
  await expect.poll(async () => ((await facing()).orientation as { roll?: number } | undefined)?.roll).toBe(0);
  await page.getByRole("button", { name: "Dessus", exact: true }).click();
  await page.getByLabel("Orienter").uncheck();
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("place the checked fixtures along the front of a zone, turned towards the audience", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const zones = (await api(page, "stage.zone.list")) as { id: string }[];
  if (!zones.some((z) => z.id === "scene")) await api(page, "stage.zone.put", { zone: { id: "scene", name: "Scène", type: "stage", polygon: [[-4, 0], [4, 0], [4, 5], [-4, 5]] } });
  await openPage(page, "Lieu");
  const row = (name: string) => page.locator("#venue-patch tr", { hasText: name }).getByRole("checkbox", { name: /canevas/ });
  await row("Bar 1").check(); // checked first: placed first, on the jardin side
  await row("Bar 0").check();
  const form = page.locator(".editor.arrange");
  await form.getByLabel("Zones").selectOption({ label: "Scène" });
  await form.getByLabel("Bord de la zone").selectOption("front");
  await form.getByLabel("Vers").selectOption("audience");
  await form.getByRole("button", { name: "Placer (2)" }).click();
  const at = async (id: string) => ((await api(page, "venue.fixture.list")) as { id: string; position?: { x: number; y: number }; facing?: string }[]).find((f) => f.id === id)!;
  await expect.poll(async () => (await at("bar-1")).position).toEqual(expect.objectContaining({ x: -2, y: 0.3 }));
  expect((await at("bar-0")).position).toEqual(expect.objectContaining({ x: 2, y: 0.3 }));
  expect((await at("bar-0")).facing).toBe("audience");
  await page.screenshot({ path: "test-results/arrange.png" });
  await row("Bar 1").uncheck();
  await row("Bar 0").uncheck();
  expect(errors).toEqual([]);
});

test("live stage in 3D: zones, fixtures and beams drawn, loaded on demand", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.go", { id: "masks" });
  await openPage(page, "Lieu");
  await page.locator(".stage-plan").getByRole("button", { name: "3D", exact: true }).click();
  const view = page.getByRole("img", { name: "Scène en 3D" });
  await expect(view).toBeVisible({ timeout: 10_000 });
  await expect(page.locator(".stage-plan svg[aria-label='Scène en direct']")).toBeHidden(); // the plan steps aside
  // something drawn: the canvas is not one flat colour
  await expect
    .poll(async () => (await page.evaluate(`(() => {
      const c = document.querySelector(".stage-3d canvas");
      const g = document.createElement("canvas");
      g.width = 64; g.height = 64;
      const ctx = g.getContext("2d");
      ctx.drawImage(c, 0, 0, 64, 64);
      const d = ctx.getImageData(0, 0, 64, 64).data;
      const seen = new Set();
      for (let i = 0; i < d.length; i += 4) seen.add(d[i] + "," + d[i + 1] + "," + d[i + 2]);
      return seen.size;
    })()`)) as number)
    .toBeGreaterThan(10);
  await view.scrollIntoViewIfNeeded();
  await page.screenshot({ path: "test-results/stage-3d.png" });
  await page.locator(".stage-plan").getByRole("button", { name: "Dessus" }).click();
  await expect(page.locator(".stage-plan svg[aria-label='Scène en direct']")).toBeVisible();
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("venue plan: the selected fixture's panel creates a channel fader at the first touch and sends the last value", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "9999");
  type Fx = { id: string; position?: { x: number; y: number; z: number } };
  type Fader = { id: string; name: string; channels: { fixture: string; offset: number }[]; level: number };
  const spot = ((await api(page, "venue.fixture.list")) as Fx[]).find((f) => f.id === "spot")!;
  await api(page, "venue.fixture.put", { fixture: { ...spot, position: { x: 0, y: 1, z: 4 } } }); // mid-stage: clear of the sticky header once scrolled to
  const ours = async () => ((await api(page, "fader.list")) as Fader[]).filter((f) => f.id.startsWith("panel-spot-"));
  try {
    await openPage(page, "Lieu");
    const body = page.locator('.stage-plan g.fixture[data-fixture="spot"] > g').first();
    await body.scrollIntoViewIfNeeded();
    // inside the body but off its centre: the beam arrow an earlier test's orientation left starts there
    await openFixturePanel(page, body, OFF_CENTRE);
    const panel = page.locator(".fixture-panel");
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("slider", { name: "Fader de canaux Pan", exact: true })).toHaveCount(0); // pan and tilt move by the pad
    const dimmer = panel.getByRole("slider", { name: "Fader de canaux Dimmer", exact: true });
    await dimmer.fill("500");
    await dimmer.press("ArrowUp");
    await dimmer.press("ArrowUp");
    // one fader of exactly this channel, at the last value of the gesture
    await expect.poll(async () => (await ours()).map((f) => [f.channels.length, f.name, f.level])).toEqual([[1, "Panneau Lyre · Dimmer", 0.502]]);
    await dimmer.press("ArrowDown");
    await expect.poll(async () => (await ours()).map((f) => f.level)).toEqual([0.501]); // the same fader follows
    await panel.getByRole("button", { name: /Ranger le panneau/ }).click();
    await expect(panel).toBeHidden();
  } finally {
    for (const f of await ours()) await api(page, "fader.delete", { id: f.id, force: true });
    await api(page, "venue.fixture.put", { fixture: spot });
  }
  expect(errors).toEqual([]);
});

test("venue patch: a moving head's pan and tilt are inverted from its menu, and the patch shows it", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "9999");
  type Fx = { id: string; orientation?: { invertPan?: boolean; invertTilt?: boolean } };
  const spot = ((await api(page, "venue.fixture.list")) as Fx[]).find((f) => f.id === "spot")!;
  const inverted = async () => {
    const o = ((await api(page, "venue.fixture.list")) as Fx[]).find((f) => f.id === "spot")!.orientation;
    return [Boolean(o?.invertPan), Boolean(o?.invertTilt)];
  };
  try {
    await openPage(page, "Lieu");
    const row = page.locator("tr", { hasText: "Lyre" }).filter({ has: page.locator("td") }).first();
    await row.click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil", exact: true });
    const pan = menu.getByRole("button", { name: "Inverser X (pan)", exact: true });
    await expect(pan).toHaveAttribute("aria-pressed", "false");
    await pan.click();
    await expect.poll(inverted).toEqual([true, false]);
    await expect(pan).toHaveAttribute("aria-pressed", "true");
    await menu.getByRole("button", { name: "Inverser Y (tilt)", exact: true }).click();
    await expect.poll(inverted).toEqual([true, true]);
    await expect(row.locator(".badge.invert")).toHaveText("⇄ X·Y");
    await pan.click();
    await expect.poll(inverted).toEqual([false, true]); // one axis at a time: the other one kept
    await expect(row.locator(".badge.invert")).toHaveText("⇄ Y");
  } finally {
    await api(page, "venue.fixture.put", { fixture: spot });
  }
  expect(errors).toEqual([]);
});

test("venue patch: a lamp's colour wheel is corrected from its menu, for the model then for this fixture", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "9999");
  type Settings = { slots?: Record<string, { color?: string; answers?: string[]; off?: boolean }> } | null;
  type Wheel = { applies: string; model: Settings; own: Settings };
  const wheel = async () => (await api(page, "venue.wheel.get", { id: "spot" })) as Wheel;
  try {
    await openPage(page, "Lieu");
    await page.locator("tr", { hasText: "Lyre" }).filter({ has: page.locator("td") }).first().click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil", exact: true });
    await menu.getByRole("button", { name: "Roue de couleurs…" }).click();
    const editor = menu.getByRole("group", { name: "Roue de couleurs…" });
    // every range of the wheel channel: white, red, green, blue, amber, and the rainbow, which has no colour yet
    await expect(editor.locator(".wheel-slots li")).toHaveCount(6);
    await expect(editor.locator(".wheel-slots li").last()).toContainText("sans couleur dans la définition");
    await expect(editor.locator(".wheel-head")).toHaveText("CaseCouleur réelleRépond aussi àExclue"); // the columns are named, not left to tooltips
    // the same scope names as « Têtes et halo… », and the help in clear
    const scopes = editor.getByRole("radiogroup", { name: "S'applique à" });
    await expect(scopes.getByRole("radio", { name: "Ce modèle" })).toHaveAttribute("aria-checked", "true");
    await expect(editor).toContainText("ceux d'un appareil remplacent en bloc ceux du modèle");
    // dragging in the colour picker saves nothing: only the colour chosen in the end is saved, once
    const add = editor.getByLabel("Ajouter une couleur à laquelle cette case répond · Amber");
    await page.evaluate(`(() => {
      const el = document.querySelector('input[aria-label="Ajouter une couleur à laquelle cette case répond · Amber"]');
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      for (let i = 0; i < 20; i++) {
        set.call(el, "#ff00" + i.toString(16).padStart(2, "0"));
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    })()`);
    await page.waitForTimeout(300);
    expect((await wheel()).model).toBe(null);
    await add.fill("#ff0000"); // the picker closes: `change`
    await expect.poll(async () => (await wheel()).model?.slots?.["64"]?.answers).toEqual(["#ff0000"]);
    await expect(editor).toContainText("S'applique : les réglages du modèle");
    // an answer just removed can be added again (the picker went back to its start colour)
    await editor.getByRole("button", { name: "Retirer #ff0000 · Amber" }).click();
    await expect.poll(async () => (await wheel()).model?.slots?.["64"]?.answers).toBe(undefined);
    await add.fill("#ff0000");
    await expect.poll(async () => (await wheel()).model?.slots?.["64"]?.answers).toEqual(["#ff0000"]);
    // a slot's real colour: marked as modified, and ↺ brings back the definition's
    await editor.getByLabel("Couleur réelle de la case · Red").fill("#ee1111");
    await expect.poll(async () => (await wheel()).model?.slots?.["16"]?.color).toBe("#ee1111");
    const red = editor.locator(".wheel-slots li", { hasText: "Red" });
    await expect(red).toContainText("modifiée");
    await red.getByRole("button", { name: "Revenir à la couleur de la définition · Red" }).click();
    await expect.poll(async () => (await wheel()).model?.slots?.["16"]).toBe(undefined);
    await expect(red).not.toContainText("modifiée");
    // the rainbow given its real colour becomes a slot
    // a range without colour can be given white (its picker starts on a neutral grey)
    await editor.getByLabel("Couleur réelle de la case · Rainbow").fill("#ffffff");
    await expect.poll(async () => (await wheel()).model?.slots?.["80"]?.color).toBe("#ffffff");
    await editor.getByRole("button", { name: "Revenir à la couleur de la définition · Rainbow" }).click();
    await expect.poll(async () => (await wheel()).model?.slots?.["80"]).toBe(undefined);
    await editor.getByLabel("Couleur réelle de la case · Rainbow").fill("#8000ff");
    await expect.poll(async () => (await wheel()).model?.slots?.["80"]?.color).toBe("#8000ff");
    await editor.getByRole("button", { name: "Revenir à la couleur de la définition · Rainbow" }).click();
    await expect.poll(async () => (await wheel()).model?.slots?.["80"]).toBe(undefined);
    // the scope radios move with the arrow keys (roving tabindex)
    await expect(scopes.getByRole("radio", { name: "Cet appareil seul" })).toHaveAttribute("tabindex", "-1");
    await scopes.getByRole("radio", { name: "Ce modèle" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(scopes.getByRole("radio", { name: "Cet appareil seul" })).toBeFocused();
    await expect(scopes.getByRole("radio", { name: "Cet appareil seul" })).toHaveAttribute("aria-checked", "true");
    // this fixture only: said to start from the model's settings, and its own replace them
    await expect(editor).toContainText("cet appareil ne suivra plus le modèle");
    const off = editor.getByRole("button", { name: "Jamais choisie depuis une couleur peinte · White" });
    await expect(off).toContainText("Exclue"); // a visible label, not a bare glyph
    await off.click();
    await expect.poll(async () => (await wheel()).own?.slots).toEqual({ "0": { off: true }, "64": { answers: ["#ff0000"] } });
    await expect(editor).toContainText("S'applique : les réglages de cet appareil");
    await expect(editor).not.toContainText("cet appareil ne suivra plus le modèle");
    await page.screenshot({ path: "test-results/venue-wheel-editor.png" });
    // clearing asks in the menu itself, and gives the focus back to the scope
    let dialogs = 0;
    onDialog(page, (d) => (dialogs++, void d.dismiss()));
    await editor.getByRole("button", { name: "Effacer ces réglages" }).click();
    const ask = editor.getByRole("group", { name: "Effacer ces réglages" });
    await expect(ask).toContainText("Effacer les réglages de cet appareil ?");
    await expect(ask.getByRole("button", { name: "Annuler" })).toBeFocused(); // the safe answer holds the focus
    await ask.getByRole("button", { name: "Annuler" }).click();
    await expect(scopes.getByRole("radio", { name: "Cet appareil seul" })).toBeFocused();
    expect((await wheel()).applies).toBe("fixture");
    await editor.getByRole("button", { name: "Effacer ces réglages" }).click();
    await ask.getByRole("button", { name: "Effacer", exact: true }).click();
    await expect.poll(async () => (await wheel()).applies).toBe("model");
    await expect(scopes.getByRole("radio", { name: "Cet appareil seul" })).toBeFocused();
    await expect(editor.getByRole("button", { name: "Effacer ces réglages" })).toHaveCount(0); // nothing of its own left to clear
    expect(dialogs).toBe(0);
  } finally {
    await api(page, "venue.wheel.clear", { id: "spot", scope: "fixture" });
    await api(page, "venue.wheel.clear", { id: "spot", scope: "model" });
  }
  expect(errors).toEqual([]);
});

test("venue patch: fadeable tracks are enabled on a fixture and ticked for its model, then for it alone (T5)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "9999");
  type Tracks = { enabled: boolean; applies: string; own: string[] | null; model: { fade: string[] | null } };
  const tracks = async () => (await api(page, "venue.tracks.get", { fixture: "spot" })) as Tracks;
  try {
    await openPage(page, "Lieu");
    const row = page.locator("tr", { hasText: "Lyre" }).filter({ has: page.locator("td") }).first();
    await row.click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil", exact: true });
    await menu.getByRole("button", { name: "Transitions…" }).click();
    const editor = menu.getByRole("group", { name: "Transitions…" });
    // nothing ticked at first, the tracks off: the usual engine, said in clear
    await expect(editor.getByRole("status")).toContainText("Rien de coché : tous les canaux sautent");
    await expect(editor).toContainText("comportement habituel du moteur");
    await expect(editor.getByRole("checkbox", { name: "Dimmer" })).not.toBeChecked();
    // pan and tilt can be ticked, and say what the box does (the motion layer reads it); the wheel has no box
    await expect(editor.getByRole("group", { name: "Position" })).toContainText("coché, l'axe glisse");
    await expect(editor.getByRole("checkbox", { name: "Pan", exact: true })).toBeVisible();
    await expect(editor.getByRole("checkbox", { name: "Color Wheel" })).toHaveCount(0);
    await expect(editor).toContainText("la roue change de case à mi-fondu, ou au noir");
    // enabled on the fixture: saved, and the patch shows it
    await editor.getByRole("button", { name: "Pistes activées sur cet appareil" }).click();
    await expect.poll(async () => (await tracks()).enabled).toBe(true);
    await expect(editor.getByRole("button", { name: "Pistes activées sur cet appareil" })).toHaveAttribute("aria-pressed", "true");
    await expect(row.locator(".badge.tracks")).toBeVisible();
    // for the model (the default scope): the shortcut ticks the intensity
    await expect(editor.getByRole("radio", { name: "Ce modèle" })).toHaveAttribute("aria-checked", "true");
    await editor.getByRole("button", { name: "Cocher l'intensité" }).click();
    await expect.poll(async () => (await tracks()).model.fade).toEqual(["Dimmer"]);
    await expect(editor.getByRole("checkbox", { name: "Dimmer" })).toBeChecked();
    await expect(editor.getByRole("button", { name: "Décocher l'intensité" })).toBeVisible(); // the shortcut now unticks
    await expect(editor).toContainText("S'applique : la liste du modèle");
    await expect(editor.getByRole("status")).toContainText("Les canaux cochés suivent les fondus");
    // for this fixture only: it starts from the model's list, then keeps its own
    await editor.getByRole("radio", { name: "Cet appareil seul" }).click();
    await expect(editor).toContainText("copie la liste du modèle");
    await editor.getByRole("checkbox", { name: "Shutter" }).check();
    await expect.poll(async () => (await tracks()).own).toEqual(["Dimmer", "Shutter"]);
    await expect(editor).toContainText("S'applique : la liste de cet appareil");
    await page.screenshot({ path: "test-results/venue-tracks-editor.png" });
    // back to the model: its own list goes, the tracks stay enabled
    await editor.getByRole("button", { name: "Revenir au modèle" }).click();
    await expect.poll(async () => [(await tracks()).own, (await tracks()).applies, (await tracks()).enabled]).toEqual([null, "model", true]);
    await expect(editor.getByRole("checkbox", { name: "Shutter" })).not.toBeChecked();
    await expect(editor.getByRole("radio", { name: "Cet appareil seul" })).toBeFocused(); // the keyboard is not lost
    // switched off: the list stays, and can still be ticked
    await editor.getByRole("button", { name: "Pistes activées sur cet appareil" }).click();
    await expect.poll(async () => (await tracks()).enabled).toBe(false);
    await expect(row.locator(".badge.tracks")).toHaveCount(0);
    await expect(editor.getByRole("checkbox", { name: "Dimmer" })).toBeChecked();
    // two quick clicks switch on then off: the second one flips what the first asked, not what the page still shows
    const asked: unknown[] = [];
    page.on("request", (r) => void (r.url().endsWith("/commands/venue.tracks.put") && asked.push((r.postDataJSON() as { enabled?: boolean }).enabled)));
    await editor.getByRole("button", { name: "Pistes activées sur cet appareil" }).dblclick();
    await expect.poll(() => asked).toEqual([true, false]);
    await expect.poll(async () => (await tracks()).enabled).toBe(false);
    await expect(editor.getByRole("button", { name: "Pistes activées sur cet appareil" })).toHaveAttribute("aria-pressed", "false");
  } finally {
    await api(page, "venue.tracks.put", { fixtures: ["spot"], enabled: false, fade: null });
    await api(page, "venue.tracks.clear", { fixture: "spot", scope: "model" });
  }
  expect(errors).toEqual([]);
});

test("venue patch: the tracks editor warns of a colour a channel fader holds, and its switches follow what was asked (T5)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "9999");
  const ids = ["tracks-par-a", "tracks-par-b"];
  type Tracks = { enabled: boolean; model: { enabled: string[] } };
  const tracks = async (fixture: string) => (await api(page, "venue.tracks.get", { fixture })) as Tracks;
  for (const [i, id] of ids.entries()) await api(page, "venue.fixture.put", { fixture: modePar({ id, name: i ? "Par pistes B" : "Par pistes A", address: 300 + 10 * i }) });
  // a channel fader on the red of the first one
  await api(page, "fader.put", { fader: { id: "tracks-red", name: "Rouge", channels: [{ fixture: ids[0], offset: 1 }], level: 0 } });
  try {
    await openPage(page, "Lieu");
    const row = page.locator("tr", { hasText: "Par pistes A" }).filter({ has: page.locator("td") }).first();
    await row.click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil", exact: true });
    await menu.getByRole("button", { name: "Transitions…" }).click();
    const editor = menu.getByRole("group", { name: "Transitions…" });
    const own = editor.getByRole("button", { name: "Pistes activées sur cet appareil" });
    // off, the boxes are not dimmed: they still work
    await expect(editor.locator(".tracks-groups.off")).toHaveCSS("opacity", "1");
    // the dimmer fades and the colours jump: the fader's red would go dark as a look comes in — said, with its channel
    await expect(editor.getByRole("note")).toHaveCount(0);
    await editor.getByRole("button", { name: "Cocher l'intensité" }).click();
    await expect(editor.getByRole("note")).toContainText("Un fader de canal tient Red");
    await expect(editor.getByRole("note")).toContainText("Cocher toutes les couleurs l'évite");
    await page.screenshot({ path: "test-results/venue-tracks-fader-warning.png" });
    await editor.getByRole("button", { name: "Cocher la couleur" }).click();
    await expect(editor.getByRole("note")).toHaveCount(0);
    // the warning reads the list the fixture follows, not the one being edited: with a list of its own where a colour
    // is unticked, it stays while the model's list (every colour ticked) is the one shown
    await editor.getByRole("radio", { name: "Cet appareil seul" }).click();
    await editor.getByRole("checkbox", { name: "Green" }).uncheck();
    await expect(editor.getByRole("note")).toContainText("Un fader de canal tient Red");
    await editor.getByRole("radio", { name: "Ce modèle" }).click();
    await expect(editor.getByRole("checkbox", { name: "Green" })).toBeChecked();
    await expect(editor.getByRole("note")).toContainText("Un fader de canal tient Red");
    // and the model's list changed does not bring it back once the fixture's own list is fine
    await editor.getByRole("button", { name: "Revenir au modèle" }).click();
    await expect(editor.getByRole("note")).toHaveCount(0);
    await editor.getByRole("radio", { name: "Cet appareil seul" }).click();
    await editor.getByRole("checkbox", { name: "Speed" }).check();
    await editor.getByRole("radio", { name: "Ce modèle" }).click();
    await editor.getByRole("checkbox", { name: "Green" }).uncheck();
    await expect(editor.getByRole("checkbox", { name: "Green" })).not.toBeChecked();
    await expect(editor.getByRole("note")).toHaveCount(0);
    await editor.getByRole("checkbox", { name: "Green" }).check();
    await editor.getByRole("button", { name: "Revenir au modèle" }).click();
    // the whole model switched on, then this fixture at once: it goes off (the model's switch asked it on), the other stays on
    const asked: unknown[] = [];
    page.on("request", (r) => void (r.url().endsWith("/commands/venue.tracks.put") && asked.push((r.postDataJSON() as { enabled?: boolean }).enabled)));
    await editor.getByRole("button", { name: "Activer sur les 2 appareils de ce modèle" }).click();
    await own.click();
    await expect.poll(() => asked.filter((x) => x !== undefined)).toEqual([true, false]);
    await expect.poll(async () => [(await tracks(ids[0]!)).enabled, (await tracks(ids[1]!)).enabled]).toEqual([false, true]);
    await expect(own).toHaveAttribute("aria-pressed", "false");
    await expect(editor.getByRole("button", { name: "Activer sur les 2 appareils de ce modèle" })).toBeVisible();
    // the switch shows what was asked before the answer is back
    await page.route("**/commands/venue.tracks.put", async (route) => {
      await new Promise((r) => setTimeout(r, 600));
      await route.continue();
    });
    await own.click();
    await expect(own).toHaveAttribute("aria-pressed", "true", { timeout: 400 });
    await expect.poll(async () => (await tracks(ids[0]!)).enabled).toBe(true);
    await expect(own).toHaveAttribute("aria-pressed", "true");
    await page.unroute("**/commands/venue.tracks.put");
  } finally {
    await api(page, "venue.tracks.clear", { fixture: ids[0], scope: "model" }).catch(() => undefined);
    await api(page, "fader.delete", { id: "tracks-red" }).catch(() => undefined);
    for (const id of ids) await api(page, "venue.fixture.delete", { id, force: true }).catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("DMX console: a channel of a fixture with tracks says whether it follows the fades or jumps (T5)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.tracks.put", { fixtures: ["spot"], enabled: true, fade: ["Dimmer"] });
  try {
    await openPage(page, "Console DMX");
    await page.locator("section.bar select").first().selectOption("2");
    // the spot sits at 2.1: Pan, Pan fine, Tilt, Tilt fine, Color Wheel, Dimmer (6), Shutter (7)
    await page.getByRole("button", { name: "Pourquoi ce canal 6", exact: true }).click();
    await expect(page.getByRole("region", { name: "Pourquoi ce canal 6", exact: true }).locator("li.why-track")).toHaveText("Pistes de l'appareil : suit les fondus");
    await page.getByRole("button", { name: "Pourquoi ce canal 7", exact: true }).click();
    await expect(page.getByRole("region", { name: "Pourquoi ce canal 7", exact: true }).locator("li.why-track")).toHaveText("Pistes de l'appareil : saute");
  } finally {
    await api(page, "venue.tracks.put", { fixtures: ["spot"], enabled: false, fade: null });
  }
  expect(errors).toEqual([]);
});

test("DMX console: a colour wheel channel says its slot, the colour asked and the gap between them", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.canvas.put", { canvas: { id: "wheel-why", name: "Roue", topology: "line", cells: 1, render: [{ from: 0, to: 0, targets: [{ fixture: "spot", head: -1 }] }] } });
  await api(page, "look.put", { look: { id: "wheel-why", name: "Rose", canvas: "wheel-why", technique: { kind: "plat", color: "#ff3060" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 } } });
  await api(page, "look.go", { id: "wheel-why" });
  try {
    await openPage(page, "Console DMX");
    await page.locator("section.bar select").first().selectOption("2");
    await page.getByRole("button", { name: "Pourquoi ce canal 5", exact: true }).click();
    const why = page.getByRole("region", { name: "Pourquoi ce canal 5", exact: true });
    const line = why.locator("li.why-wheel");
    await expect(line).toContainText(/Case Red \(#ff0000\) · demandé #ff3060 · écart 0,\d{3}/);
    await expect(line.locator(".swatch-dot")).toHaveCount(2);
    await expect(why).not.toContainText("Intensité"); // a wheel does not carry the level
    await page.screenshot({ path: "test-results/console-wheel-why.png" });
    await api(page, "look.stop", { id: "wheel-why" });
    await expect(line).toHaveText(/^Case Red \(#ff0000\)$/, { timeout: 5000 }); // nothing painted: the slot held, nothing asked
  } finally {
    await api(page, "look.stop", { id: "wheel-why" });
    await api(page, "look.delete", { id: "wheel-why", force: true });
    await api(page, "venue.canvas.delete", { id: "wheel-why", force: true });
  }
  expect(errors).toEqual([]);
});

test("venue: a rectangular zone made from its size, shown on the plan, then deleted", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Lieu");
  const form = page.locator(".zone-editor");
  await form.getByLabel("Nom de la zone").fill("Parvis");
  await form.getByLabel("Type de zone").selectOption("floor");
  await form.getByLabel("largeur (m)").fill("6");
  await form.getByLabel("profondeur (m)").fill("3");
  await form.getByLabel("bord avant Y (m)").fill("-4");
  await form.getByRole("button", { name: "+ Zone" }).click();
  await expect(page.locator("#venue-patch li", { hasText: "Parvis" })).toContainText("6 × 3 m");
  const zone = ((await api(page, "stage.zone.list")) as { id: string; polygon: number[][] }[]).find((z) => z.id === "parvis")!;
  expect(zone.polygon).toEqual([[-3, -4], [3, -4], [3, -1], [-3, -1]]);
  await expect(page.locator(".stage-plan g.zone", { hasText: "Parvis" })).toHaveCount(1);
  // no moving head may point into it: ticked on its line, hatched on the plan
  const line = page.locator("#venue-patch li", { hasText: "Parvis" });
  await line.getByLabel("interdite aux lyres").click(); // saved, then shown ticked
  await expect(line.getByLabel("interdite aux lyres")).toBeChecked();
  await expect(page.locator(".stage-plan g.zone", { hasText: "Parvis" }).locator("polygon.no-aim")).toHaveCount(1);
  expect(((await api(page, "stage.zone.list")) as { id: string; noAim?: boolean }[]).find((z) => z.id === "parvis")!.noAim).toBe(true);
  // except a look allowed into it
  await line.getByLabel("sauf : Parvis").selectOption({ label: "masks" });
  await expect(line.getByRole("button", { name: "Supprimer masks" })).toBeVisible();
  expect(((await api(page, "stage.zone.list")) as { id: string; allowLooks?: string[] }[]).find((z) => z.id === "parvis")!.allowLooks).toEqual(["masks"]);
  await form.scrollIntoViewIfNeeded();
  await page.screenshot({ path: "test-results/zone-editor.png" });
  onceDialog(page, (d) => void d.accept());
  await page.getByRole("button", { name: "Supprimer Parvis" }).click();
  await expect(page.locator("#venue-patch li", { hasText: "Parvis" })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("live stage widget on a dashboard", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.getByRole("button", { name: "Modifier la disposition" }).click();
  await page.locator(".palette").getByRole("button", { name: "Scène en direct", exact: true }).click();
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  const widget = page.locator(".preview-widget svg");
  await expect(widget).toBeVisible();
  await expect(widget.locator("g.fixture")).toHaveCount(3);
  await page.screenshot({ path: "test-results/preview-widget.png", fullPage: true });
  expect(errors).toEqual([]);
});

test("a volunteer cannot write the show: no DMX console offered, and the server refuses it anyway", async ({ page }) => {
  await login(page, "5678");
  await expect(page.locator("nav.pages button", { hasText: "Console DMX" })).toHaveCount(0);
  const status = await page.evaluate(async () => {
    const res = await fetch("/api/plugins/light/commands/dmx.set", { method: "POST", headers: { authorization: `Bearer ${sessionStorage.getItem("token")}`, "content-type": "application/json" }, body: JSON.stringify({ universe: 1, channel: 4, value: 90 }) });
    return res.status;
  });
  expect(status).toBe(403);
  const parked = await page.evaluate(async () => {
    const res = await fetch("/api/plugins/light/commands/dmx.get", { method: "POST", headers: { authorization: `Bearer ${sessionStorage.getItem("token")}`, "content-type": "application/json" }, body: JSON.stringify({ universe: 1 }) });
    return ((await res.json()) as { result: { parked: Record<string, number> } }).result.parked;
  });
  expect(parked["4"]).toBeUndefined();
});

test("preview before launch: « Voir avant de lancer » is pressed by default with touch, not with a mouse", async ({ page, browser }) => {
  const errors = watchErrors(page);
  await login(page);
  await expect(page.getByRole("button", { name: "Voir avant de lancer" })).toHaveAttribute("aria-pressed", "false");
  const ctx = await browser.newContext({ hasTouch: true, viewport: { width: 820, height: 1180 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
  const touchPage = await ctx.newPage();
  const touchErrors = watchErrors(touchPage);
  await login(touchPage);
  await expect(touchPage.getByRole("button", { name: "Voir avant de lancer" })).toHaveAttribute("aria-pressed", "true");
  await api(touchPage, "look.stopall");
  expect(touchErrors).toEqual([]);
  await ctx.close();
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("preview before launch: with the mode on, opening then cancelling launches nothing", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.getByRole("button", { name: "Voir avant de lancer" }).click();
  await api(page, "look.stopall");
  const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
  const active = async () => ((await api(page, "look.list", { brief: true })) as { id: string; active: boolean }[]).find((l) => l.id === "hole")!.active;
  await button.click();
  const sheet = page.getByRole("dialog", { name: "Aperçu avant lancement : hole" });
  await expect(sheet).toBeVisible();
  expect(await active()).toBe(false);
  await sheet.getByRole("button", { name: "Annuler" }).click();
  await expect(sheet).toHaveCount(0);
  expect(await active()).toBe(false);
  await button.click();
  await launchFromSheet(page, "hole");
  expect(await active()).toBe(true);
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("preview before launch: Escape closes the sheet and launches nothing", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.getByRole("button", { name: "Voir avant de lancer" }).click();
  await api(page, "look.stopall");
  const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
  const active = async () => ((await api(page, "look.list", { brief: true })) as { id: string; active: boolean }[]).find((l) => l.id === "hole")!.active;
  await button.click();
  const sheet = page.getByRole("dialog", { name: "Aperçu avant lancement : hole" });
  await expect(sheet).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  expect(await active()).toBe(false);
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("preview before launch: a double tap is blocked by the 400 ms guard and leaves the sheet open", async ({ page }) => {
  const errors = watchErrors(page);
  await page.clock.install();
  await login(page);
  await page.getByRole("button", { name: "Voir avant de lancer" }).click();
  await api(page, "look.stopall");
  await pauseClock(page);
  const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
  await button.click();
  const sheet = page.getByRole("dialog", { name: "Aperçu avant lancement : hole" });
  await expect(sheet).toBeVisible();
  await expect(sheet.locator(".look-peek")).toBeVisible();
  const box = (await sheet.getByRole("button", { name: "Lancer" }).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.clock.runFor(80);
  await page.mouse.click(x, y);
  await page.clock.runFor(100);
  const active = async () => ((await api(page, "look.list", { brief: true })) as { id: string; active: boolean }[]).find((l) => l.id === "hole")!.active;
  expect(await active()).toBe(false);
  await expect(sheet).toBeVisible();
  await page.keyboard.press("Escape");
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("preview before launch: stopping a playing look is immediate, with no sheet", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.getByRole("button", { name: "Voir avant de lancer" }).click();
  await api(page, "look.stopall");
  const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
  await api(page, "look.go", { id: "hole" });
  await expect(button).toHaveClass(/on/);
  await button.click();
  const sheet = page.getByRole("dialog", { name: "Aperçu avant lancement : hole" });
  // stopping is immediate: no sheet opens
  await expect(sheet).toHaveCount(0);
  await expect.poll(async () => ((await api(page, "look.list", { brief: true })) as { id: string; active: boolean }[]).find((l) => l.id === "hole")!.active).toBe(false);
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("preview before launch: Blackout opens no sheet", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.getByRole("button", { name: "Voir avant de lancer" }).click();
  await api(page, "look.stopall");
  const blackout = page.locator("button.blackout").first();
  await blackout.click();
  await expect(blackout).toHaveText("Blackout actif");
  await expect(page.getByRole("dialog", { name: /Aperçu avant lancement/ })).toHaveCount(0);
  await blackout.click(); // back out of blackout
  await expect(blackout).toHaveText("Blackout");
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("preview before launch: a « À confirmer » look opens the sheet on the first press and never arms", async ({ page, desk, restore }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.getByRole("button", { name: "Voir avant de lancer" }).click();
  await api(page, "look.stopall");
  const cell = page.locator(".dgrid .cell", { has: page.locator("button", { hasText: "hole" }) }).first();
  const button = cell.locator("button");
  const tab = await page.locator(".dash-top .tab.active").evaluate((el) => [...el.parentElement!.querySelectorAll(".tab")].indexOf(el));
  const original = ((await desk.call("dashboard.list")) as TestDashboard[])[tab];
  expect(original).toBeDefined();
  restore("widget confirmation restored", (d) => d.call("dashboard.put", { dashboard: original }));
  await button.click({ button: "right" });
  await page.getByRole("dialog", { name: "Réglages du widget" }).getByLabel("À confirmer (deux appuis)").check();
  await page.keyboard.press("Escape");
  await button.click();
  const sheet = page.getByRole("dialog", { name: "Aperçu avant lancement : hole" });
  await expect(sheet).toBeVisible();
  await expect(button).not.toContainText("Appuyer encore");
  await page.keyboard.press("Escape");
  await api(page, "look.stopall");
  // back to a plain button
  await button.click({ button: "right" });
  await page.getByRole("dialog", { name: "Réglages du widget" }).getByLabel("À confirmer (deux appuis)").uncheck();
  await page.keyboard.press("Escape");
  await expect.poll(async () => JSON.stringify(await api(page, "dashboard.list"))).not.toContain('"confirm"');
  expect(errors).toEqual([]);
});

test("preview before launch: a read-only role has its look button disabled and no sheet", async ({ page }) => {
  const errors = watchErrors(page);
  await page.addInitScript(() => localStorage.setItem("lookPreviewFirst", "true"));
  await login(page, "1357");
  const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
  await expect(button).toBeDisabled();
  await button.click({ force: true });
  await expect(page.getByRole("dialog", { name: /Aperçu avant lancement/ })).toHaveCount(0);
  const active = async () => ((await api(page, "look.list", { brief: true })) as { id: string; active: boolean }[]).find((l) => l.id === "hole")!.active;
  expect(await active()).toBe(false);
  // cleanup as the token holder (the lecture role cannot stop looks; no new login screen needed)
  await page.evaluate(async () => {
    await fetch("/api/plugins/light/commands/look.stopall", { method: "POST", headers: { authorization: "Bearer ui-test-token", "content-type": "application/json" }, body: "{}" });
  });
  expect(errors).toEqual([]);
});

test("preview before launch: deleting the look while the sheet is open closes it", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.getByRole("button", { name: "Voir avant de lancer" }).click();
  await api(page, "look.stopall");
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  const tempId = "preview-temp";
  await api(page, "look.put", { look: { id: tempId, name: "Temp", canvas, technique: { kind: "plat", color: "#00ff00" }, timing: { every: { beats: 1 }, attack: 0, order: "loop", entryFade: 0 } } });
  const dashboards = (await api(page, "dashboard.list")) as TestDashboard[];
  const dash = dashboards[0]!;
  const widget = dash.widgets.find((w) => w.kind === "look" && w.target === "hole")!;
  const backup = JSON.parse(JSON.stringify(dash)) as TestDashboard;
  const patched = JSON.parse(JSON.stringify(dash)) as TestDashboard;
  const pw = patched.widgets.find((x) => x.id === widget.id)!;
  pw.target = tempId;
  pw.label = "Temp";
  try {
    await api(page, "dashboard.put", { dashboard: patched });
    await page.reload();
    await expect(page.locator("header.top")).toBeVisible();
    const button = page.locator(".dgrid .cell button", { hasText: "Temp" }).first();
    await expect(button).toBeVisible();
    await button.click();
    const sheet = page.getByRole("dialog", { name: "Aperçu avant lancement : Temp" });
    await expect(sheet).toBeVisible();
    await api(page, "look.delete", { id: tempId, force: true });
    await expect(sheet).toHaveCount(0);
  } finally {
    await api(page, "dashboard.put", { dashboard: backup });
    await api(page, "look.delete", { id: tempId, force: true }).catch(() => undefined);
  }
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("preview before launch: freezing a flashing look shows the frozen note", async ({ page }) => {
  const errors = watchErrors(page);
  await page.clock.install();
  await login(page);
  await api(page, "look.stopall");
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  const hole = (await api(page, "look.get", { id: "hole" })) as { canvas: string };
  const tempId = "preview-flash";
  await api(page, "look.put", { look: { id: tempId, name: "Flash", canvas: hole.canvas ?? canvas, technique: { kind: "pas", steps: [["#ffffff"], ["-"]] }, timing: { every: { seconds: 0.1 }, attack: 0, order: "loop", entryFade: 0 } } });
  const dashboards = (await api(page, "dashboard.list")) as TestDashboard[];
  const dash = dashboards[0]!;
  const widget = dash.widgets.find((w) => w.kind === "look" && w.target === "hole")!;
  const backup = JSON.parse(JSON.stringify(dash)) as TestDashboard;
  const patched = JSON.parse(JSON.stringify(dash)) as TestDashboard;
  const pw = patched.widgets.find((x) => x.id === widget.id)!;
  pw.target = tempId;
  pw.label = "Flash";
  try {
    await api(page, "dashboard.put", { dashboard: patched });
    await page.reload();
    await expect(page.locator("header.top")).toBeVisible();
    await page.getByRole("button", { name: "Voir avant de lancer" }).click(); // mode on (mouse default off)
    const flashBtn = page.locator(".dgrid .cell button", { hasText: "Flash" }).first();
    await expect(flashBtn).toBeVisible();
    // freeze off by default: no frozen note
    await pauseClock(page);
    await flashBtn.click();
    const sheetOff = page.getByRole("dialog", { name: "Aperçu avant lancement : Flash" });
    await expect(sheetOff).toBeVisible();
    await expect(sheetOff.getByText("Aperçu figé : flashs rapides")).toHaveCount(0);
    // not frozen: the strip really flashes (several different colours in a third of a second)
    await expect(sheetOff.locator(".preview.plain .cell").first()).toBeVisible();
    await page.clock.runFor(16);
    await expect(sheetOff.locator(".preview.plain .cell:not(.free)").first()).toHaveCSS("background-color", "rgb(255, 255, 255)");
    const seen = new Set<string>();
    for (let k = 0; k < 8; k++) {
      seen.add(await strip(sheetOff));
      await page.clock.runFor(50);
    }
    expect(seen.size).toBeGreaterThan(1);
    await page.keyboard.press("Escape");
    // switch freeze on via toggle
    await page.getByRole("button", { name: "Aperçus sans flash" }).click();
    await expect(page.getByRole("button", { name: "Aperçus sans flash" })).toHaveAttribute("aria-pressed", "true");
    await flashBtn.click();
    const sheetOn = page.getByRole("dialog", { name: "Aperçu avant lancement : Flash" });
    await expect(sheetOn).toBeVisible();
    await expect(sheetOn.getByText("Aperçu figé : flashs rapides")).toBeVisible();
    // frozen: the same colours, whatever the time
    await expect(sheetOn.locator(".preview.plain .cell:not(.free)").first()).toHaveCSS("background-color", "rgb(255, 255, 255)");
    const frozen = new Set<string>();
    for (let k = 0; k < 8; k++) {
      frozen.add(await strip(sheetOn));
      await page.clock.runFor(50);
    }
    expect(frozen.size).toBe(1);
    await page.keyboard.press("Escape");
  } finally {
    await api(page, "dashboard.put", { dashboard: backup });
    await api(page, "look.delete", { id: tempId, force: true });
  }
  await api(page, "look.stopall");
  expect(errors).toEqual([]);
});

test("preview before launch: edit mode opens no sheet", async ({ page }) => {
  const errors = watchErrors(page);
  try {
    await login(page);
    await page.getByRole("button", { name: "Voir avant de lancer" }).click();
    await api(page, "look.stopall");
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
    await button.click({ force: true });
    await expect(page.getByRole("dialog", { name: /Aperçu avant lancement/ })).toHaveCount(0);
  } finally {
    const done = page.getByRole("button", { name: "Enregistrer", exact: true });
    if (await done.isVisible().catch(() => false)) await done.click().catch(() => undefined);
    await api(page, "look.stopall").catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("preview before launch: focus returns to the button after closing the sheet", async ({ page }) => {
  const errors = watchErrors(page);
  try {
    await login(page);
    await page.getByRole("button", { name: "Voir avant de lancer" }).click();
    await api(page, "look.stopall");
    const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
    const sheet = page.getByRole("dialog", { name: "Aperçu avant lancement : hole" });
    await button.click();
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(button).toBeFocused();
    await button.click();
    await expect(sheet).toBeVisible();
    await sheet.getByRole("button", { name: "Annuler" }).click();
    await expect(sheet).toHaveCount(0);
    await expect(button).toBeFocused();
  } finally {
    await page.keyboard.press("Escape").catch(() => undefined);
    await api(page, "look.stopall").catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("preview before launch: a trigger-mode button that is already playing opens no sheet", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  const dashboards = (await api(page, "dashboard.list")) as TestDashboard[];
  const dash = dashboards[0]!;
  const widget = dash.widgets.find((w) => w.kind === "look" && w.target === "hole")!;
  const backup = JSON.parse(JSON.stringify(dash)) as TestDashboard;
  const patched = JSON.parse(JSON.stringify(dash)) as TestDashboard;
  const pw = patched.widgets.find((x) => x.id === widget.id)!;
  pw.mode = "trigger";
  try {
    await api(page, "dashboard.put", { dashboard: patched });
    await page.reload();
    await expect(page.locator("header.top")).toBeVisible();
    await page.getByRole("button", { name: "Voir avant de lancer" }).click();
    await api(page, "look.stopall");
    await api(page, "look.go", { id: "hole" });
    const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
    await expect(button).toHaveClass(/on/);
    await button.click();
    await expect(page.getByRole("dialog", { name: /Aperçu avant lancement/ })).toHaveCount(0);
    await expect(button).toHaveClass(/on/);
    await api(page, "look.stopall");
    await expect.poll(async () => ((await api(page, "look.list", { brief: true })) as { id: string; active: boolean }[]).find((l) => l.id === "hole")!.active).toBe(false);
    await button.click();
    const sheet = page.getByRole("dialog", { name: "Aperçu avant lancement : hole" });
    await expect(sheet).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
  } finally {
    await api(page, "dashboard.put", { dashboard: backup }).catch(() => undefined);
    await api(page, "look.stopall").catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("preview before launch: a momentary button opens no sheet", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  const dashboards = (await api(page, "dashboard.list")) as TestDashboard[];
  const dash = dashboards[0]!;
  const widget = dash.widgets.find((w) => w.kind === "look" && w.target === "hole")!;
  const backup = JSON.parse(JSON.stringify(dash)) as TestDashboard;
  const patched = JSON.parse(JSON.stringify(dash)) as TestDashboard;
  const pw = patched.widgets.find((x) => x.id === widget.id)!;
  pw.mode = "momentary";
  try {
    await api(page, "dashboard.put", { dashboard: patched });
    await page.reload();
    await expect(page.locator("header.top")).toBeVisible();
    await page.getByRole("button", { name: "Voir avant de lancer" }).click();
    await api(page, "look.stopall");
    const button = page.locator(".dgrid .cell button", { hasText: "hole" }).first();
    const active = async () => ((await api(page, "look.list", { brief: true })) as { id: string; active: boolean }[]).find((l) => l.id === "hole")!.active;
    await button.hover();
    await page.mouse.down();
    await expect(page.getByRole("dialog", { name: /Aperçu avant lancement/ })).toHaveCount(0);
    await expect.poll(active).toBe(true);
    await page.mouse.up();
    await expect.poll(active).toBe(false);
  } finally {
    await api(page, "dashboard.put", { dashboard: backup }).catch(() => undefined);
    await api(page, "look.stopall").catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("preview before launch: a confirm rule shows its confirmation window after Lancer", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  await api(page, "rule.put", { rule: { id: "demande", name: "Rouge demandé", level: "show", target: { color: "red" }, max: 128, onViolation: "confirm" } });
  try {
    await page.getByRole("button", { name: "Voir avant de lancer" }).click();
    await api(page, "look.stopall");
    const button = page.locator(".dgrid button.look", { hasText: "hole" }).first();
    const active = async () => ((await api(page, "look.list", { brief: true })) as { id: string; active: boolean }[]).find((l) => l.id === "hole")!.active;
    let asked = "";
    onceDialog(page, (d) => ((asked = d.message()), void d.accept()));
    await button.click();
    await launchFromSheet(page, "hole");
    await expect.poll(() => asked, { timeout: 10000 }).toContain("Rouge demandé"); // the rule's question, after Lancer
    await expect.poll(active, { timeout: 10000 }).toBe(true);
  } finally {
    await api(page, "rule.delete", { where: "show", id: "demande" });
    await api(page, "look.stopall");
  }
  expect(errors.filter((e) => !e.includes("status of 422"))).toEqual([]);
});

test("preview before launch: the preview toggle is absent for a read-only role", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "1357");
  await expect(page.getByRole("button", { name: "Voir avant de lancer" })).toHaveCount(0);
  await page.evaluate(async () => {
    await fetch("/api/plugins/light/commands/look.stopall", { method: "POST", headers: { authorization: "Bearer ui-test-token", "content-type": "application/json" }, body: "{}" });
  });
  expect(errors).toEqual([]);
});

test("accessibility: icon buttons have names, empty lists and searches say so, the keyboard focus shows", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  // Live: the song navigation is named, not only drawn
  await expect(page.getByRole("button", { name: "Section précédente" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Section suivante" })).toBeVisible();
  // the keyboard focus is an accent ring
  await page.locator(".dgrid button.look").first().focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  const outline = await page.evaluate<string>("getComputedStyle(document.activeElement).outlineStyle");
  expect(outline).toBe("solid");
  // OSC: each copy button names the address it copies; a search with no result says so
  await openPage(page, "OSC");
  await expect(page.getByRole("button", { name: "Copier l'adresse /light/look/go" })).toBeVisible();
  await page.getByRole("searchbox", { name: "Rechercher" }).fill("zzz-nothing");
  await expect(page.getByText("Rien ne correspond à cette recherche.")).toBeVisible();
  // MIDI: the monitor says it has heard nothing yet
  await openPage(page, "MIDI");
  await expect(page.locator("pre.monitor")).toContainText("Aucun message reçu");
  // Lieu: a fixture's box says what it does (the empty lists of the Show page: the empty-show tour)
  await openPage(page, "Lieu");
  await expect(page.getByRole("checkbox", { name: /^Dans le nouveau canevas : / }).first()).toBeVisible();
  expect(errors).toEqual([]);
});

test("create by intention: search themes, pick two, add a free one, dry run, remove a chip (T14)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Show");
  const section = page.locator("section", { has: page.getByRole("heading", { name: "Créer un look par intention" }) });
  const picker = section.locator(".theme-picker");
  const search = picker.getByRole("searchbox", { name: "Chercher une thématique (intimité, fête…)" });
  const chips = picker.locator(".theme-chips .chip");
  await expect(picker.locator(".theme-list button").first()).toBeVisible(); // the knowledge base is listed
  await expect(section.getByRole("button", { name: "Proposition" })).toBeDisabled(); // nothing chosen yet
  // an accent-free query finds the accented label; the list shows label, swatches and family
  await search.fill("intimite");
  await expect(picker.locator(".theme-list button")).toHaveCount(1);
  const intimacy = picker.getByRole("button", { name: /^Intimité/ });
  await expect(intimacy.locator(".theme-swatches i").first()).toBeVisible();
  await expect(intimacy.locator(".theme-family")).toHaveText("froid");
  await intimacy.click();
  await expect(chips).toHaveText(["Intimité×"]);
  await expect(intimacy).toHaveAttribute("aria-pressed", "true");
  await search.fill("FETE");
  await picker.getByRole("button", { name: /^Fête/ }).click();
  await expect(chips).toHaveText(["Intimité×", "Fête×"]);
  // a word no theme matches is offered as a free one
  await search.fill("brume");
  await expect(picker.locator(".theme-list button")).toHaveCount(0);
  await picker.getByRole("button", { name: "Ajouter « brume »" }).click();
  await expect(chips).toHaveText(["Intimité×", "Fête×", "brume×"]);
  await expect(search).toHaveValue("");
  // the dry run sends the keys and reports the unknown word
  await section.getByRole("button", { name: "Proposition" }).click();
  const result = section.locator("ul.hint").last();
  await expect(result).toContainText("« Intimité »");
  await expect(result).toContainText("« Fête »");
  await expect(result.locator("li.warn")).toHaveText("? brume");
  // a chip is removed by its cross
  await picker.getByRole("button", { name: "Retirer Fête" }).click();
  await expect(chips).toHaveText(["Intimité×", "brume×"]);
  await expect(picker.getByRole("button", { name: /^Fête/ })).toHaveAttribute("aria-pressed", "false");
  expect(errors).toEqual([]);
});

test("a pad's arrow moves the head, not the fixture the plan is turning (Orienter)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "9999");
  type Fx = { id: string; position?: { x: number; y: number; z: number }; orientation?: { yaw?: number } };
  const list = async () => (await api(page, "venue.fixture.list")) as Fx[];
  const spot = (await list()).find((f) => f.id === "spot")!;
  await api(page, "venue.fixture.put", { fixture: { ...spot, position: { x: 0, y: 1, z: 4 } } });
  const yaw = async () => (await list()).find((f) => f.id === "spot")?.orientation?.yaw ?? 0;
  const manual = async () => ((await api(page, "position.list")) as { id: string; manual: { pan: number; tilt: number } | null }[]).find((h) => h.id === "spot")?.manual;
  try {
    await openPage(page, "Lieu");
    await page.getByLabel("Orienter").check();
    const body = page.locator('.stage-plan g.fixture[data-fixture="spot"] > g').first();
    await body.scrollIntoViewIfNeeded();
    await openFixturePanel(page, body, OFF_CENTRE);
    const pad = page.locator(".fixture-panel .xy .pad");
    await expect(pad).toBeVisible();
    const before = await yaw();
    await pad.focus();
    await expect(pad).toHaveAttribute("aria-valuemin", "0");
    await expect(pad).toHaveAttribute("aria-valuemax", "100");
    await expect(pad).toHaveAttribute("aria-describedby", /.+/);
    await page.keyboard.press("ArrowLeft");
    await expect.poll(async () => (await manual())?.pan).toBe(0.49); // the pad moved the head by 1 %
    await expect(pad).toHaveAttribute("aria-valuenow", "49");
    await page.waitForTimeout(300);
    expect(await yaw()).toBe(before); // the plan did not turn the fixture
  } finally {
    await api(page, "position.release", { fixtures: ["spot"] });
    await api(page, "venue.fixture.put", { fixture: spot });
  }
  expect(errors).toEqual([]);
});

test("a refused look save stays on screen while the preview keeps refreshing", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.locator(".dgrid .cell button", { hasText: "hole" }).first().click({ button: "right" });
  await page.getByRole("dialog", { name: "Réglages du widget" }).getByRole("button", { name: "✎ Avancé" }).click();
  const editor = page.getByRole("dialog", { name: "hole" });
  await expect(editor.locator(".look-editor")).toBeVisible();
  await page.route("**/api/plugins/light/commands/look.put", (route) => route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ ok: false, error: "refus du test" }) }));
  await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
  const alert = editor.getByRole("alert");
  await expect(alert).toHaveText("refus du test");
  // a change of the draft re-runs the preview (debounced, 250 ms): its success must not wipe the save error
  await editor.getByLabel("Nom", { exact: true }).fill("hole bis");
  await page.waitForTimeout(900);
  await expect(alert).toHaveText("refus du test");
  expect(errors.filter((e) => !/Failed to load resource/.test(e))).toEqual([]);
});

test("theme picker: a word inside a theme is still addable, Enter only adds, × is a touch target (T14)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Show");
  const picker = page.locator("section", { has: page.getByRole("heading", { name: "Créer un look par intention" }) }).locator(".theme-picker");
  const search = picker.getByRole("searchbox");
  const chips = picker.locator(".theme-chips .chip");
  await expect(picker.getByRole("list", { name: "Thématiques connues" })).toBeVisible();
  // « inti » is the start of a theme: Enter picks it; typed again, Enter does not remove it
  await search.fill("inti");
  await search.press("Enter");
  await expect(chips).toHaveText(["Intimité×"]);
  await search.fill("intimite");
  await search.press("Enter");
  await expect(chips).toHaveText(["Intimité×"]);
  // a word only contained in a label (« ange » in « Louange ») is offered as a free word
  await search.fill("ange");
  await expect(picker.getByRole("button", { name: "Ajouter « ange »" })).toBeVisible();
  await expect(picker.getByRole("button", { name: /^Louange/ })).toBeVisible();
  await search.press("Enter");
  await expect(chips).toHaveText(["Intimité×", "ange×"]);
  // the cross is at least 32 px square, and gives the focus back to the search field
  const cross = picker.getByRole("button", { name: "Retirer ange" });
  const b = (await cross.boundingBox())!;
  expect(Math.min(b.width, b.height)).toBeGreaterThanOrEqual(32);
  await cross.click();
  await expect(chips).toHaveText(["Intimité×"]);
  await expect(search).toBeFocused();
  await expect(picker.getByRole("status")).toContainText("Intimité");
  expect(errors).toEqual([]);
});

test("intentions: create one in the show, use it by intention, rename it, allow a duplicate label, touch up and hide a shipped one (T15, T15b)", async ({ page }) => {
  const errors = watchErrors(page);
  const asked: string[] = [];
  onDialog(page, (d) => {
    asked.push(d.message());
    void d.accept();
  });
  await login(page);
  await openPage(page, "Show");
  const section = page.locator("section.intentions");
  const list = section.getByRole("list", { name: "Intentions connues" });
  const row = (label: string) => list.locator("li", { has: page.locator("strong", { hasText: new RegExp(`^${label}$`) }) });
  const byIntent = page.locator("section", { has: page.getByRole("heading", { name: "Créer un look par intention" }) });
  const picker = byIntent.locator(".theme-picker");
  try {
    // a new one, stored in the show: two colours typed in hexadecimal, an energy, the live proposal
    await section.getByRole("button", { name: "➕ Nouvelle intention" }).click();
    const editor = page.getByRole("dialog", { name: "Nouvelle intention" });
    // a label over 80 characters is stopped as it is typed
    await editor.getByLabel("Libellé").fill("x".repeat(81));
    await expect(editor.getByText(/Libellé trop long/)).toBeVisible();
    await expect(editor.getByRole("button", { name: "Enregistrer" })).toBeDisabled();
    // the label of a shipped one: allowed, a second « Joie », said (T15b)
    await editor.getByLabel("Libellé").fill("Joie");
    await expect(editor.getByText(/Même libellé qu'une autre intention : Joie \(livrée\)/)).toBeVisible();
    await expect(editor.getByRole("button", { name: "Enregistrer" })).toBeEnabled();
    await editor.getByLabel("Libellé").fill("Lever de rideau");
    await expect(editor.getByText("Elle recevra un id à l'enregistrement : son libellé pourra changer sans rien casser.")).toBeVisible();
    await editor.getByLabel("Couleur 1, en hexadécimal").fill("#ff0000");
    await editor.getByRole("button", { name: "+ Couleur" }).click();
    await editor.getByLabel("Couleur 2, en hexadécimal").fill("0000ff");
    await editor.getByLabel("Énergie").selectOption("survolte");
    await expect(editor.locator(".intention-preview")).toContainText("« Lever de rideau »");
    await expect(editor.locator(".intention-preview")).toContainText("ΔE");
    await expect(editor.locator(".intention-preview li").first()).not.toContainText("—"); // no family: nothing said of it
    await expect(editor.getByRole("radio", { name: /ce show/ })).toBeChecked();
    await page.screenshot({ path: "test-results/intention-editor.png" });
    await editor.getByRole("button", { name: "Enregistrer" }).click();
    await expect(editor).toHaveCount(0);
    await section.screenshot({ path: "test-results/intentions.png" });
    await section.getByRole("searchbox").fill("rideau");
    await expect(row("Lever de rideau").locator(".badge")).toHaveText("ce show");
    await expect(row("Lever de rideau")).toContainText("survolté");
    // offered at once by « create a look by intention », marked as the show's
    await picker.getByRole("searchbox").fill("rideau");
    const theme = picker.getByRole("button", { name: /^Lever de rideau/ });
    await expect(theme.locator(".theme-origin")).toHaveText("ce show");
    await theme.click();
    await byIntent.getByRole("button", { name: "Proposition" }).click();
    await expect(byIntent.locator("ul.hint").last()).toContainText("« Lever de rideau »");
    await expect(byIntent.locator("ul.hint").last().locator("li").first()).not.toContainText("—");
    // its uses, one then two, said in words and listed when unfolded
    await api(page, "song.put", { song: { id: "t15-a", title: "Essai A", mood: ["lever de rideau"], sections: [] } });
    await expect(row("Lever de rideau").locator(".intention-uses summary")).toHaveText("1 usage");
    await api(page, "song.put", { song: { id: "t15-b", title: "Essai B", mood: ["Lever-de-rideau"], sections: [] } });
    await expect(row("Lever de rideau").locator(".intention-uses summary")).toHaveText("2 usages");
    await row("Lever de rideau").locator(".intention-uses summary").click();
    await expect(row("Lever de rideau").locator(".intention-uses li")).toHaveText(["chant « Essai A »", "chant « Essai B »"]);
    await api(page, "song.delete", { id: "t15-a" });
    await api(page, "song.delete", { id: "t15-b" });
    await expect(row("Lever de rideau")).toContainText("inutilisée");
    // edited: the label changes, the generated id stays (T15b)
    await row("Lever de rideau").getByRole("button", { name: "Modifier · Lever de rideau" }).click();
    const edit = page.getByRole("dialog", { name: "Lever de rideau" });
    await edit.getByLabel("Libellé").fill("Lever du rideau");
    await expect(edit.getByText(/^Id : i-[a-z0-9]+-[a-z0-9]{4} /)).toBeVisible();
    await expect(edit.getByRole("radio")).toHaveCount(0); // an edit keeps its place
    await edit.getByRole("button", { name: "Enregistrer" }).click();
    await expect(row("Lever du rideau")).toBeVisible();
    // opened again: the label it left is kept as a former one
    await row("Lever du rideau").getByRole("button", { name: "Modifier · Lever du rideau" }).click();
    const again = page.getByRole("dialog", { name: "Lever du rideau" });
    await expect(again.getByRole("list", { name: "Anciens libellés (la retrouvent encore) : Lever de rideau" })).toBeVisible();
    await expect(again.getByRole("button", { name: "Retirer l'ancien libellé « Lever de rideau »" })).toBeVisible();
    await again.getByRole("button", { name: "Annuler" }).click();
    // a new one of the same label is allowed, and said before it is sent
    await section.getByRole("button", { name: "➕ Nouvelle intention" }).click();
    const dup = page.getByRole("dialog", { name: "Nouvelle intention" });
    await dup.getByLabel("Libellé").fill("lever du rideau !");
    await expect(dup.getByText(/Même libellé qu'une autre intention : Lever du rideau \(ce show\)/)).toBeVisible();
    await expect(dup.getByRole("button", { name: "Enregistrer" })).toBeEnabled();
    await dup.getByRole("button", { name: "Annuler" }).click();
    // an editor left unchanged closes with Escape, and gives the focus back to what opened it
    const opener = section.getByRole("button", { name: "➕ Nouvelle intention" });
    await opener.click();
    await expect(page.getByRole("dialog", { name: "Nouvelle intention" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Nouvelle intention" })).toHaveCount(0);
    await expect(opener).toBeFocused();
    // a shipped one touched up for the show, then back to the original
    await section.getByRole("searchbox").fill("paix");
    await row("Paix").getByRole("button", { name: "Retoucher pour ce show · Paix" }).click();
    const touch = page.getByRole("dialog", { name: "Paix" });
    await touch.getByLabel("Couleur 1, en hexadécimal").fill("#00ff00");
    await touch.getByRole("button", { name: "Enregistrer" }).click();
    await expect(row("Paix").locator(".badge")).toHaveText("ce show");
    await expect(row("Paix")).toContainText("remplace : livrée");
    await row("Paix").getByRole("button", { name: "Revenir à l'original · Paix" }).click();
    await expect(row("Paix").locator(".badge")).toHaveText("livrée");
    // a shipped one a song uses: hidden after saying where it serves, then shown again
    await section.getByRole("searchbox").fill("joie");
    await row("Joie").getByRole("button", { name: "Masquer pour ce show · Joie" }).click();
    await expect(row("Joie")).toContainText("masquée dans ce show");
    await expect(row("Joie").locator(".badge")).toHaveText("livrée"); // a mask still says what it hides
    expect(asked.at(-1)).toContain("chant « Chant test »");
    expect(asked.at(-1)).toContain("La masquer quand même");
    expect(asked.at(-1)).not.toMatch(/supprimer/i);
    await picker.getByRole("searchbox").fill("joie");
    await expect(picker.getByRole("button", { name: /^Joie/ })).toHaveCount(0);
    await row("Joie").getByRole("button", { name: "Rétablir · Joie" }).click();
    await expect(row("Joie").locator(".badge")).toHaveText("livrée");
    await expect(picker.getByRole("button", { name: /^Joie/ })).toBeVisible();
    // deleted when nothing uses it
    await section.getByRole("searchbox").fill("rideau");
    await row("Lever du rideau").getByRole("button", { name: "Supprimer · Lever du rideau" }).click();
    await expect(list).toHaveCount(0);
    await expect(section.getByText("Rien ne correspond à cette recherche.")).toBeVisible();
  } finally {
    for (const songId of ["t15-a", "t15-b"]) await api(page, "song.delete", { id: songId });
    const kb = (await api(page, "knowledge.get")) as { moods: Record<string, { origin: string; label?: string }>; hidden: { id: string }[] };
    // the show's own made here (generated ids), and what was touched up or masked
    const made = Object.entries(kb.moods).filter(([, m]) => m.origin === "show" && /^Lever d/.test(m.label ?? "")).map(([id]) => id);
    for (const id of [...made, "paix", "joie"]) if (kb.moods[id]?.origin === "show" || kb.hidden.some((h) => h.id === id)) await api(page, "intention.delete", { id, force: true });
  }
  expect(errors).toEqual([]);
});

test("intentions travel in a backup: the restore says what happens to them, and brings them back (T15)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  // an intention made before ids were generated (T15b): its key is its id
  await api(page, "intention.put", { intention: { id: "douceur", label: "Douceur", colors: ["#ffeedd", "#ffb000"], energy: "pose", family: "chaud" } });
  try {
    const backup = await page.evaluate(async () => {
      const res = await fetch("/api/plugins/light/archive", { headers: { authorization: `Bearer ${sessionStorage.getItem("token")}` } });
      return Array.from(new Uint8Array(await res.arrayBuffer()));
    });
    await api(page, "intention.delete", { id: "douceur" });
    expect(((await api(page, "knowledge.get")) as { moods: Record<string, unknown> }).moods.douceur).toBeUndefined();
    await openPage(page, "Fichiers");
    let message = "";
    onceDialog(page, (d) => {
      message = d.message();
      void d.accept();
    });
    await page.locator('input[type=file][accept*="lightshow"]').setInputFiles({ name: "show.lightshow", mimeType: "application/zip", buffer: Buffer.from(backup) });
    await expect.poll(async () => ((await api(page, "knowledge.get")) as { moods: Record<string, { origin?: string }> }).moods.douceur?.origin).toBe("show");
    expect(message).toContain("Intentions du show : +1 / ~0 / -0");
    // and it is listed again on the Show page
    await openPage(page, "Show");
    await page.locator("section.intentions").getByRole("searchbox").fill("douceur");
    await expect(page.locator("section.intentions li", { hasText: "Douceur" }).locator(".badge")).toHaveText("ce show");
  } finally {
    await api(page, "intention.delete", { id: "douceur", force: true });
  }
  expect(errors).toEqual([]);
});

test("intentions on a phone: the list grows with the page, finger-sized controls, each radio beside its text (T15)", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await openPage(page, "Show");
  const section = page.locator("section.intentions");
  const list = section.getByRole("list", { name: "Intentions connues" });
  await expect(list).toBeVisible();
  expect(await list.evaluate((el) => el.ownerDocument.defaultView!.getComputedStyle(el).overflowY)).toBe("visible");
  const action = list.locator(".intention-actions button").first();
  expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  for (const control of [section.getByRole("searchbox"), section.getByRole("button", { name: "➕ Nouvelle intention" })]) expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  // the uses, unfolded by a finger: a 44 px target
  await api(page, "song.put", { song: { id: "t15-phone", title: "Essai téléphone", mood: ["calme"], sections: [] } });
  try {
    await section.getByRole("searchbox").fill("calme");
    const uses = list.locator("li", { hasText: "Calme" }).locator(".intention-uses summary");
    await expect(uses).toBeVisible();
    expect((await uses.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  } finally {
    await api(page, "song.delete", { id: "t15-phone" });
  }
  await section.getByRole("searchbox").fill("");
  await section.getByRole("button", { name: "➕ Nouvelle intention" }).click();
  const editor = page.getByRole("dialog", { name: "Nouvelle intention" });
  await editor.getByRole("button", { name: "+ Couleur" }).click();
  const down = editor.getByRole("button", { name: "Descendre la couleur 1" });
  const box = (await down.boundingBox())!;
  expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  // moved, the colour keeps the focus on its own button
  await editor.getByLabel("Couleur 1, en hexadécimal").fill("#123456");
  await down.click();
  await expect(editor.getByLabel("Couleur 2, en hexadécimal")).toHaveValue("#123456");
  await expect(editor.getByRole("button", { name: "Monter la couleur 2" })).toBeFocused();
  for (const name of [/ce show/, /ma bibliothèque personnelle/]) {
    const radio = (await editor.getByRole("radio", { name }).boundingBox())!;
    const text = (await editor.locator(".intention-scope label", { has: page.getByRole("radio", { name }) }).locator("span").boundingBox())!;
    expect(radio.y).toBeLessThan(text.y + 24); // on the text's first line, not alone above it
    expect(radio.x).toBeLessThan(text.x);
  }
  await page.screenshot({ path: "test-results/intention-editor-phone.png" });
  await editor.getByRole("button", { name: "Annuler" }).click();
  expect(errors).toEqual([]);
});

test("intentions: a show's one goes to the library, the library is managed from Fichiers, a song says where its intentions come from (T15)", async ({ page }) => {
  const errors = watchErrors(page);
  const asked: string[] = [];
  onDialog(page, (d) => {
    asked.push(d.message());
    void d.accept();
  });
  await login(page);
  await api(page, "intention.put", { intention: { id: "brume-du-soir", label: "Brume du soir", colors: ["#445566"], energy: "pose" } });
  try {
    // the song editor names its intentions with where each comes from
    await openPage(page, "Chants");
    await page.getByRole("button", { name: "Modifier Chant test" }).click();
    await expect(page.locator(".song-editor").getByRole("list", { name: "Intentions" })).toContainText("Joie · livrée");
    await page.locator(".song-editor").getByRole("button", { name: "Fermer" }).first().click();
    // a show's intention added to the library: the show's copy goes on the second yes, the show now uses the library's
    await openPage(page, "Show");
    const section = page.locator("section.intentions");
    await section.getByRole("searchbox").fill("brume du soir");
    const row = section.locator("li", { hasText: "Brume du soir" });
    await row.getByRole("button", { name: "Ajouter à ma bibliothèque · Brume du soir" }).click();
    await expect(row.locator(".badge")).toHaveText("personnelle");
    expect(asked).toEqual([expect.stringContaining("Ajouter « Brume du soir » à ta bibliothèque personnelle"), expect.stringContaining("Retirer la copie de ce show")]);
    // the library, whatever show is open: listed in Fichiers, deleted from there
    await openPage(page, "Fichiers");
    const library = page.locator("section.intentions", { has: page.getByRole("heading", { name: "Ma bibliothèque d'intentions" }) });
    const own = library.locator("li", { hasText: "Brume du soir" });
    await expect(own).toBeVisible();
    await expect(own.locator(".badge")).toHaveCount(0); // every row is personal there: not repeated
    // a new one from the library with a shipped label: a second « Joie », said (T15b)
    await library.getByRole("button", { name: "➕ Nouvelle intention" }).click();
    const editor = page.getByRole("dialog", { name: "Nouvelle intention" });
    await expect(editor.getByRole("radio")).toHaveCount(0); // its place is the library
    await editor.getByLabel("Libellé").fill("Joie");
    await expect(editor.getByText(/Même libellé qu'une autre intention : Joie \(livrée\)/)).toBeVisible();
    await editor.getByRole("button", { name: "Annuler" }).click();
    await own.getByRole("button", { name: "Supprimer · Brume du soir" }).click();
    await expect(own).toHaveCount(0);
    expect(asked.at(-1)).toContain("Supprimer « Brume du soir » de ta bibliothèque");
    await expect(library.getByText("Aucune intention dans ta bibliothèque.")).toBeVisible();
  } finally {
    // what a failed run left behind only: a delete of nothing would be a 404 in the console
    const kb = (await api(page, "knowledge.get")) as { moods: Record<string, { origin: string }> };
    if (kb.moods["brume-du-soir"]?.origin === "show") await api(page, "intention.delete", { id: "brume-du-soir", force: true });
    if (((await api(page, "intention.library")) as { id: string }[]).some((x) => x.id === "brume-du-soir")) await api(page, "intention.delete", { id: "brume-du-soir", scope: "personal", force: true });
  }
  expect(errors).toEqual([]);
});

test("intentions by id: renamed, the song and the look still name it, shown by its label; picked in the song editor (T15b)", async ({ page }) => {
  const errors = watchErrors(page);
  onDialog(page, (d) => void d.accept());
  await login(page);
  const made = (await api(page, "intention.put", { intention: { label: "Aurore", colors: ["#ffaa66"], energy: "pose" } })) as { intention: { id: string } };
  const id = made.intention.id;
  const CANVAS = ((await api(page, "look.get", { id: "checker" })) as { canvas: string }).canvas;
  try {
    // written by name, stored by id
    await api(page, "song.put", { song: { id: "t15b-s", title: "Essai ids", mood: ["aurore"], sections: [] } });
    await api(page, "look.put", { look: { id: "t15b-l", name: "Essai ids", canvas: CANVAS, technique: { kind: "plat", color: "#ffffff" }, tags: ["ambiance:Aurore"] } });
    expect(((await api(page, "song.list")) as { id: string; mood: string[] }[]).find((s) => s.id === "t15b-s")!.mood).toEqual([id]);
    // renamed: every place says the new label, nothing is lost
    await api(page, "intention.put", { intention: { id, label: "Aube rose", colors: ["#ffaa66"], energy: "pose" } });
    await openPage(page, "Chants");
    await expect(page.locator("section.song h2", { hasText: "Essai ids" })).toContainText("Aube rose (ce show)");
    await openPage(page, "Show");
    await expect(page.locator("tr", { hasText: "Essai ids" }).first()).toContainText("ambiance:Aube rose");
    await expect(page.locator("tr", { hasText: "Essai ids" }).first()).not.toContainText(id);
    // the song editor: its intentions as chips by label, a new one picked by name and stored by id
    await openPage(page, "Chants");
    await page.getByRole("button", { name: "Modifier Essai ids" }).click();
    const editor = page.locator(".song-editor");
    await expect(editor.locator(".theme-chips .chip")).toHaveText([/^Aube rose/]);
    const search = editor.locator(".theme-picker").getByRole("searchbox");
    await search.fill("joie");
    await search.press("Enter");
    await expect(editor.locator(".theme-chips .chip")).toHaveText([/^Aube rose/, /^Joie/]);
    await page.screenshot({ path: "test-results/t15b-song-picker.png" });
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect(((await api(page, "song.list")) as { id: string; mood: string[] }[]).find((s) => s.id === "t15b-s")!.mood).toEqual([id, "joie"]);
  } finally {
    await api(page, "song.delete", { id: "t15b-s" });
    await api(page, "look.delete", { id: "t15b-l", force: true });
    await api(page, "intention.delete", { id, force: true });
  }
  expect(errors).toEqual([]);
});

test("restore: an intention made apart on another machine is said, and this machine's can be kept (T15b)", async ({ page }) => {
  const errors = watchErrors(page);
  const asked: string[] = [];
  onDialog(page, (d) => {
    asked.push(d.message());
    void d.accept(); // the summary
  });
  await login(page);
  const first = ((await api(page, "intention.put", { intention: { label: "Crépuscule", colors: ["#552266"], energy: "pose" }, scope: "personal" })) as { intention: { id: string } }).intention.id;
  let second = "";
  try {
    await api(page, "song.put", { song: { id: "t15b-r", title: "Essai machine", mood: [first], sections: [] } });
    const backup = await page.evaluate(async () => {
      const res = await fetch("/api/plugins/light/archive", { headers: { authorization: `Bearer ${sessionStorage.getItem("token")}` } });
      return Array.from(new Uint8Array(await res.arrayBuffer()));
    });
    // « another machine »: the same intention made again, under another id
    await api(page, "intention.delete", { id: first, scope: "personal", force: true });
    second = ((await api(page, "intention.put", { intention: { label: "Crépuscule", colors: ["#552266"], energy: "pose" }, scope: "personal" })) as { intention: { id: string } }).intention.id;
    await openPage(page, "Fichiers");
    await page.locator('input[type=file][accept*="lightshow"]').setInputFiles({ name: "show.lightshow", mimeType: "application/zip", buffer: Buffer.from(backup) });
    await expect.poll(() => asked.length).toBeGreaterThanOrEqual(1);
    expect(asked[0]).toContain(`« Crépuscule » (${first}) : cette machine en a une de ce libellé (personnelle, ${second}), créée à part`);
    // one choice per intention, in a dialog: the backup's by default, this machine's picked
    const dialog = page.getByRole("dialog", { name: "Intentions créées à part sur une autre machine" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("radio", { name: new RegExp(`Celle de la sauvegarde \\(${first}\\)`) })).toBeChecked();
    await page.screenshot({ path: "test-results/t15b/restore-twins.png" });
    await dialog.getByRole("radio", { name: new RegExp(`Celle de cette machine \\(personnelle, ${second}\\)`) }).check();
    await dialog.getByRole("button", { name: "Restaurer" }).click();
    await expect(dialog).toHaveCount(0);
    // kept this machine's: the restored song names it, the backup's copy is not in the show
    await expect.poll(async () => ((await api(page, "song.list")) as { id: string; mood: string[] }[]).find((s) => s.id === "t15b-r")?.mood).toEqual([second]);
    const kb = (await api(page, "knowledge.get")) as { moods: Record<string, { origin: string }> };
    expect(kb.moods[first]).toBeUndefined();
    expect(kb.moods[second]?.origin).toBe("personal");
  } finally {
    await api(page, "song.delete", { id: "t15b-r" });
    for (const id of [first, second].filter(Boolean)) if (((await api(page, "intention.library")) as { id: string }[]).some((x) => x.id === id)) await api(page, "intention.delete", { id, scope: "personal", force: true });
  }
  expect(errors).toEqual([]);
});

test("a label shared by the show and the library: the restore keeps the show's own, the song editor pins the one picked (T15b, review)", async ({ page }) => {
  const errors = watchErrors(page);
  const asked: string[] = [];
  onDialog(page, (d) => {
    asked.push(d.message());
    void d.accept();
  });
  await login(page);
  const mine = ((await api(page, "intention.put", { intention: { label: "Brise", colors: ["#88ccee"], energy: "pose" }, scope: "personal" })) as { intention: { id: string } }).intention.id;
  const own = ((await api(page, "intention.put", { intention: { label: "Brise", colors: ["#2266aa"], energy: "pose" } })) as { intention: { id: string } }).intention.id;
  try {
    await api(page, "song.put", { song: { id: "t15b-p", title: "Essai brise", mood: [own], sections: [] } });
    const backup = await page.evaluate(async () => {
      const res = await fetch("/api/plugins/light/archive", { headers: { authorization: `Bearer ${sessionStorage.getItem("token")}` } });
      return Array.from(new Uint8Array(await res.arrayBuffer()));
    });
    await api(page, "song.delete", { id: "t15b-p" });
    // the show's own « Brise » is no twin of the library's: no question, the song still names it
    await openPage(page, "Fichiers");
    await page.locator('input[type=file][accept*="lightshow"]').setInputFiles({ name: "show.lightshow", mimeType: "application/zip", buffer: Buffer.from(backup) });
    await expect.poll(async () => ((await api(page, "song.list")) as { id: string; mood: string[] }[]).find((s) => s.id === "t15b-p")?.mood).toEqual([own]);
    expect(asked.join("\n")).not.toContain("créée à part");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(((await api(page, "knowledge.get")) as { moods: Record<string, { origin: string }> }).moods[own]?.origin).toBe("show");
    // the song editor: Enter on the shared label picks nothing, each is offered with where it lives
    await openPage(page, "Chants");
    await page.getByRole("button", { name: "Modifier Essai brise" }).click();
    const editor = page.locator(".song-editor");
    await expect(editor.getByRole("textbox", { name: "Titre" })).toBeFocused(); // the keyboard goes to it
    await expect(editor.locator(".theme-chips .chip")).toHaveText([/^Brise · ce show/]);
    const search = editor.locator(".theme-picker").getByRole("searchbox");
    await search.fill("brise");
    await search.press("Enter");
    await expect(editor.locator(".theme-chips .chip")).toHaveCount(1);
    await expect(editor.locator(".theme-list button", { hasText: "Brise" })).toHaveCount(2);
    // ArrowDown goes into the list
    await search.press("ArrowDown");
    await expect(editor.locator(".theme-list button").first()).toBeFocused();
    // the label is said shared, and the other one can be picked: the song names it by its id
    const origins = editor.locator(".intention-origins");
    await expect(origins).toContainText("2 intentions portent ce libellé");
    await origins.getByRole("combobox", { name: "Laquelle « Brise » désigne" }).selectOption(mine);
    await expect(editor.locator(".theme-chips .chip")).toHaveText([/^Brise · personnelle/]);
    await page.screenshot({ path: "test-results/t15b/song-shared.png", fullPage: true });
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect(((await api(page, "song.list")) as { id: string; mood: string[] }[]).find((s) => s.id === "t15b-p")!.mood).toEqual([mine]);
    // Escape closes an editor left unchanged
    await page.getByRole("button", { name: "Modifier Essai brise" }).click();
    await expect(editor).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(editor).toHaveCount(0);
  } finally {
    await api(page, "song.delete", { id: "t15b-p" });
    await api(page, "intention.delete", { id: own, force: true });
    await api(page, "intention.delete", { id: mine, scope: "personal", force: true });
  }
  expect(errors).toEqual([]);
});

test("the song editor on a phone: the intentions' picker fits, finger-sized (T15b, review)", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await openPage(page, "Chants");
  await page.getByRole("button", { name: "Modifier Chant test" }).click();
  const picker = page.locator(".song-editor .theme-picker");
  await expect(picker).toBeVisible();
  const box = (await picker.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await picker.screenshot({ path: "test-results/t15b/song-picker-phone.png" });
  await page.locator(".song-editor").getByRole("button", { name: "Fermer" }).first().click();
  expect(errors).toEqual([]);
});

test("a show intention with the same label as a shipped one: choose the shipped one in the song picker and the look editor, reopen, still the shipped one (T15b, review 2)", async ({ page }) => {
  const errors = watchErrors(page);
  onDialog(page, (d) => void d.accept());
  await login(page);
  const own = ((await api(page, "intention.put", { intention: { label: "Joie", colors: ["#2266aa"], energy: "pose" } })) as { intention: { id: string } }).intention.id;
  const canvas = ((await api(page, "look.get", { id: "checker" })) as { canvas: string }).canvas;
  try {
    await api(page, "song.put", { song: { id: "t15b-j", title: "Essai joie", mood: [], sections: [] } });
    await api(page, "look.put", { look: { id: "t15b-jl", name: "Essai joie look", canvas, technique: { kind: "plat", color: "#ffffff" }, tags: ["ambiance:joie"] } });
    // the song picker: the shipped « Joie » picked beside the show's
    await openPage(page, "Chants");
    await page.getByRole("button", { name: "Modifier Essai joie" }).click();
    const editor = page.locator(".song-editor");
    await editor.locator(".theme-picker").getByRole("searchbox").fill("joie");
    await editor.locator(".theme-list button", { hasText: "livrée" }).click();
    await expect(editor.locator(".theme-chips .chip")).toHaveText([/^Joie · livrée/]);
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect(((await api(page, "song.list")) as { id: string; mood: string[] }[]).find((s) => s.id === "t15b-j")!.mood).toEqual(["=joie"]);
    await page.getByRole("button", { name: "Modifier Essai joie" }).click();
    await expect(editor.locator(".theme-chips .chip")).toHaveText([/^Joie · livrée/]);
    await expect(editor.locator(".theme-list button", { hasText: "livrée" })).toHaveAttribute("aria-pressed", "true");
    await expect(editor.locator(".theme-list button", { hasText: "ce show" })).toHaveAttribute("aria-pressed", "false");
    await page.keyboard.press("Escape");
    // the look editor: « joie » reads as the show's; « Laquelle » picks the shipped one
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier Essai joie look" }).click();
    const look = page.locator(".look-editor");
    const which = look.getByRole("combobox", { name: "Laquelle « Joie » désigne" });
    await expect(which).toHaveValue(own);
    await expect(look.locator(".intention-origins .chip.shared")).toHaveCount(1); // by a name several bear: a warning
    await which.selectOption("joie");
    await expect(look.locator(".intention-origins .chip")).toContainText("Joie · livrée");
    await expect(look.locator(".intention-origins .chip.shared")).toHaveCount(0); // pinned: said quietly
    await page.screenshot({ path: "test-results/t15b/look-strict.png" });
    await look.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect.poll(async () => ((await api(page, "look.get", { id: "t15b-jl" })) as { tags: string[] }).tags).toEqual(["ambiance:=joie"]);
    await expect(look).toHaveCount(0);
    await page.getByRole("button", { name: "Modifier Essai joie look" }).click();
    await expect(look.getByRole("combobox", { name: "Laquelle « Joie » désigne" })).toHaveValue("joie");
    await expect(look.getByLabel("tags", { exact: true })).toHaveValue("ambiance:Joie");
  } finally {
    await api(page, "song.delete", { id: "t15b-j" });
    await api(page, "look.delete", { id: "t15b-jl", force: true });
    await api(page, "intention.delete", { id: own, force: true });
  }
  expect(errors).toEqual([]);
});

// ---- Motion layer UI (T25, lot 6)
test("motion pad: latest write wins on a slow link and shared polling sleeps at rest", async ({ page }) => {
  const errors = watchErrors(page);
  let listCalls = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/api/plugins/light/commands/position.list")) listCalls += 1;
  });
  await login(page);
  await api(page, "look.stopall");
  await api(page, "position.home", {});
  const pad = page.locator(".xy .pad");
  await expect(pad.getByTestId("xy-sent-dot")).toBeVisible();
  // a head left elsewhere by an earlier test glides home first: the pad rightly reads it until it lands
  await expect.poll(async () => ((await api(page, "position.list")) as { motion: { pan: { moving: boolean }; tilt: { moving: boolean } } | null }[]).some((h) => h.motion?.pan.moving || h.motion?.tilt.moving), { timeout: 5000 }).toBe(false);
  await page.waitForTimeout(600); // let the initial report and first ownership event finish
  const quiet = listCalls;
  await page.waitForTimeout(500);
  expect(listCalls).toBe(quiet); // no perpetual 5 Hz read at rest
  const writes: number[] = [];
  let release!: () => void;
  const firstWrite = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/plugins/light/commands/position.set", async (route) => {
    writes.push((route.request().postDataJSON() as { pan: number }).pan);
    if (writes.length === 1) await firstWrite;
    await route.continue();
  });
  try {
    const box = (await pad.boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width * 0.1, y);
    await page.mouse.down();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toBeCloseTo(0.1, 2);
    for (let i = 2; i <= 10; i++) await page.mouse.move(box.x + box.width * (i / 10), y);
    await page.mouse.up();
    expect(writes).toHaveLength(1); // the wire is still occupied by the first sample
    release();
    await expect.poll(async () => (await dmx(page, 2))[0]).toBe(255);
    expect(writes.slice(1)).toEqual([1]); // only the final pending point reached the wire
    await page.waitForTimeout(1300); // final local-activity read, then inactivity
    const settled = listCalls;
    await page.waitForTimeout(500);
    expect(listCalls).toBe(settled);
  } finally {
    release();
    await page.unroute("**/api/plugins/light/commands/position.set");
    await api(page, "position.home", {}).catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("motion pad: a move made elsewhere while the pad's write is still out is not lost", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "look.stopall");
  await api(page, "position.home", {});
  const pad = page.locator(".xy .pad");
  await expect(pad.getByTestId("xy-sent-dot")).toBeVisible();
  let held: Route | undefined;
  await page.route("**/api/plugins/light/commands/position.set", async (route) => {
    if (held) return route.continue();
    held = route;
  });
  try {
    const box = (await pad.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.2, box.y + box.height / 2);
    await expect.poll(() => Boolean(held)).toBe(true);
    // the write reaches the server, its answer does not reach the pad yet; then another hand moves the head
    const answer = await held!.fetch();
    const reread = page.waitForResponse((r) => r.url().endsWith("/commands/position.list"));
    await api(page, "position.set", { fixtures: ["spot"], pan: 0.8, tilt: 0.5 });
    await reread;
    await page.waitForTimeout(300);
    await held!.fulfill({ response: answer });
    await expect(page.getByTestId("xy-requested-dot"), "the pad no longer shows its own old point").toHaveCount(0, { timeout: 6000 });
  } finally {
    await page.unroute("**/api/plugins/light/commands/position.set");
    await api(page, "position.home", {}).catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("motion pad: a dashboard pad never asks the server to check the standby", async ({ page }) => {
  const errors = watchErrors(page);
  const bodies: Record<string, unknown>[] = [];
  page.on("request", (r) => {
    if (r.url().endsWith("/commands/position.set")) bodies.push(r.postDataJSON() as Record<string, unknown>);
  });
  await login(page);
  await api(page, "look.stopall");
  await api(page, "position.home", {});
  const pad = page.locator(".xy .pad").first();
  await expect(pad.getByTestId("xy-sent-dot")).toBeVisible();
  try {
    const box = (await pad.boundingBox())!;
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width * 0.2, y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.6, y, { steps: 4 });
    await page.mouse.up();
    await pad.focus();
    await pad.press("ArrowRight");
    await expect.poll(() => bodies.length).toBeGreaterThan(1);
    await page.waitForTimeout(800); // the key's own write has landed: nothing of the gesture is left to arrive after the home below
    for (const body of bodies) expect(body).not.toHaveProperty("requireStandby");
  } finally {
    await api(page, "position.home", {}).catch(() => undefined);
    // the next test starts from a head at rest: wait for the glide home to end
    await expect.poll(async () => ((await api(page, "position.list")) as { motion: { pan: { moving: boolean }; tilt: { moving: boolean } } | null }[]).some((h) => h.motion?.pan.moving || h.motion?.tilt.moving), { timeout: 8000 }).toBe(false);
  }
  expect(errors).toEqual([]);
});

test("motion settings: the show's default glide accepts decimals, rejects invalid input and resynchronises after a refusal", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await openPage(page, "Show", true);
  const mode = page.getByRole("combobox", { name: "Temps de déplacement par défaut", exact: true });
  const settings = async () => ((await api(page, "show.settings")) as { moveFade: { seconds?: number; beats?: number } }).moveFade;
  try {
    await expect(mode).toHaveValue("seconds");
    const seconds = page.getByRole("textbox", { name: "Temps de déplacement par défaut · Secondes" });
    const textBox = await page.locator(".move-fade-setting > span").first().boundingBox();
    const selectBox = await mode.boundingBox();
    expect(Math.abs(textBox!.y + textBox!.height / 2 - (selectBox!.y + selectBox!.height / 2))).toBeLessThan(8); // label beside its control on desktop
    const before = await settings();
    await seconds.fill("");
    await seconds.pressSequentially("0,", { delay: 30 });
    await expect(seconds).toHaveAttribute("aria-invalid", "false"); // judged on blur or Enter, never while typing « 0,5 »
    await seconds.fill("");
    await seconds.pressSequentially("2,5", { delay: 30 }); // a French comma is a decimal separator, never a thousands separator
    expect(await settings()).toEqual(before); // nothing saved keystroke by keystroke
    await seconds.press("Enter");
    await expect.poll(settings).toEqual({ seconds: 2.5 });
    await seconds.blur();
    await expect(seconds).toHaveValue("2,5"); // the French decimal mark, after blur too
    await seconds.fill("");
    await seconds.pressSequentially("45", { delay: 30 });
    await seconds.press("Tab");
    await expect(seconds).toHaveAttribute("aria-invalid", "true");
    const settingError = page.locator(".move-fade-error-line .move-fade-error");
    await expect(settingError).toHaveText("30 s au plus — rien n'est enregistré, valeur enregistrée : 2,5 s (Échap pour la reprendre)"); // what stays saved
    await expect(seconds).toHaveValue("45"); // kept for correction
    expect(await settings()).toEqual({ seconds: 2.5 }); // never « 4 », the keystroke on the way to « 45 »
    // The refusal sits in the flow on its own line under the row: never wider than the page, never over a button.
    const errorFits = async (width: number, lintName: string) => {
      await afterResize(page);
      const measured = await page.locator("html").evaluate((html) => ({ scroll: html.ownerDocument.scrollingElement!.scrollWidth, inner: html.ownerDocument.defaultView!.innerWidth }));
      expect(measured.scroll, `no sideways scroll at ${width}`).toBeLessThanOrEqual(measured.inner);
      const box = (await settingError.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      for (const other of [page.getByRole("button", { name: lintName, exact: true }), page.locator(".live-ai")]) {
        const o = (await other.boundingBox())!;
        const apart = box.x + box.width <= o.x || o.x + o.width <= box.x || box.y + box.height <= o.y || o.y + o.height <= box.y;
        expect(apart, `the message covers ${lintName} or the live AI switch at ${width}`).toBe(true);
      }
    };
    await errorFits(1400, "Vérifier le show");
    await page.setViewportSize({ width: 390, height: 844 });
    await errorFits(390, "Vérifier le show");
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.locator("header select").selectOption("en");
    const secondsEn = page.getByRole("textbox", { name: "Default movement glide · Seconds" });
    await secondsEn.fill("");
    await secondsEn.pressSequentially("45", { delay: 30 });
    await secondsEn.press("Tab");
    await expect(settingError).toHaveText("30 s at most — nothing saved, saved value: 2.5 s (Escape to restore it)");
    await errorFits(1400, "Check the show");
    await page.setViewportSize({ width: 390, height: 844 });
    await errorFits(390, "Check the show");
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.locator("header select").selectOption("fr");
    await expect(seconds).toHaveValue("45");
    await seconds.focus();
    await seconds.press("Escape"); // gives the saved value back
    await expect(seconds).toHaveValue("2,5");
    await expect(seconds).toHaveAttribute("aria-invalid", "false");
    await expect(settingError).toHaveCount(0);
    await seconds.fill("");
    await seconds.pressSequentially("0,05", { delay: 30 });
    await seconds.press("Enter");
    await expect(page.locator(".move-fade-error-line .move-fade-error")).toContainText("0,1 s au moins");
    expect(await settings()).toEqual({ seconds: 2.5 }); // never « 0 » nor « 0,0 » saved on the way
    await seconds.fill("0");
    await seconds.press("Enter");
    await expect(page.locator(".move-fade-error-line .move-fade-error")).toContainText("Pour une coupure, choisir « Coupe »");
    await expect(mode).toHaveValue("seconds");
    expect(await settings()).toEqual({ seconds: 2.5 });
    await seconds.fill("2,5");
    await seconds.press("Enter");
    await expect(seconds).toHaveAttribute("aria-invalid", "false");
    await page.route("**/api/plugins/light/commands/show.settings.set", (route) => route.fulfill({ status: 422, contentType: "application/json", body: JSON.stringify({ ok: false, error: "Refus de test" }) }));
    await seconds.fill("3");
    await seconds.press("Enter");
    await expect(seconds).toHaveValue("2,5"); // the refused optimistic value is replaced by the saved one
    await page.unroute("**/api/plugins/light/commands/show.settings.set");
    await mode.selectOption("beats");
    const beats = page.getByRole("textbox", { name: "Temps de déplacement par défaut · Temps" });
    await expect(beats).toBeFocused(); // another unit is a draft: the number waits in the field
    await expect(beats).toHaveValue("2,5");
    await page.waitForTimeout(300);
    expect(await settings()).toEqual({ seconds: 2.5 }); // never 2.5 s silently saved as 2.5 beats
    await beats.press("Escape"); // gives the saved unit back
    await expect(mode).toHaveValue("seconds");
    await mode.selectOption("beats");
    await expect(beats).toBeFocused();
    await beats.press("Enter"); // the operator commits it, in the new unit
    await expect.poll(settings).toEqual({ beats: 2.5 });
    await beats.fill("100");
    await beats.press("Enter");
    await expect(beats).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator(".move-fade-error-line .move-fade-error")).toContainText("64 temps au plus");
    expect(await settings()).toEqual({ beats: 2.5 });
    await beats.fill("0");
    await beats.press("Enter");
    await expect(page.locator(".move-fade-error-line .move-fade-error")).toContainText("Pour une coupure, choisir « Coupe »");
    await beats.fill("2");
    await beats.press("Enter");
    await expect.poll(settings).toEqual({ beats: 2 });
    await mode.selectOption("cut");
    await expect.poll(settings).toEqual({ seconds: 0 });
    await api(page, "show.settings.set", { moveFade: { beats: 0 } });
    await expect(mode).toHaveValue("cut"); // zero means cut in either unit
    await page.locator("header select").selectOption("en");
    await expect(page.getByRole("combobox", { name: "Default movement glide", exact: true })).toHaveValue("cut");
    await page.locator("header select").selectOption("fr");
    await mode.selectOption("seconds");
    await page.setViewportSize({ width: 390, height: 844 });
    const phoneInput = page.getByRole("textbox", { name: "Temps de déplacement par défaut · Secondes" });
    const inputBox = (await phoneInput.boundingBox())!;
    expect(inputBox.x).toBeGreaterThanOrEqual(0);
    expect(inputBox.x + inputBox.width).toBeLessThanOrEqual(390); // the setting wraps instead of overflowing on a phone
  } finally {
    await page.unroute("**/api/plugins/light/commands/show.settings.set").catch(() => undefined);
    await api(page, "show.settings.set", { moveFade: { seconds: 1 } });
  }
  expect(errors.filter((e) => !e.includes("status of 422"))).toEqual([]);
});

test("motion settings: a look saves automatic, seconds, beats and cut", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Show", true);
  await page.getByRole("button", { name: "+ Nouveau look" }).click();
  const editor = page.locator(".look-editor");
  await editor.getByLabel("Nom", { exact: true }).fill("Test mouvement");
  await editor.getByRole("checkbox", { name: "Mouvement (lyres)", exact: true }).check();
  const mode = editor.getByRole("combobox", { name: "Temps de déplacement", exact: true });
  const fade = async () => ((await api(page, "look.get", { id: "test-mouvement" })) as { move?: { fade?: { seconds?: number; beats?: number } } }).move?.fade;
  const save = async () => {
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
  };
  const reopen = async () => {
    await page.getByRole("button", { name: "Modifier Test mouvement" }).click();
    await expect(editor).toBeVisible();
  };
  try {
    await expect(mode).toHaveValue("auto");
    await expect(mode.locator("option[value=auto]")).toHaveText("Automatique (show : 1 s)");
    await mode.selectOption("seconds");
    const seconds = editor.getByRole("textbox", { name: "Temps de déplacement · Secondes" });
    const saveButton = editor.getByRole("button", { name: "Enregistrer", exact: true });
    for (const [typed, message] of [["45", "30 s au plus"], ["0,05", "0,1 s au moins"]] as const) {
      await seconds.fill("");
      await seconds.pressSequentially(typed, { delay: 30 });
      await saveButton.click();
      await expect(editor).toBeVisible(); // a refused value never saves another one (« 4 », « 1 ») and closes silently
      const shownError = editor.getByText(message, { exact: true });
      await expect(shownError).toBeVisible();
      await expect(seconds).toBeFocused(); // the operator is taken back to the field
      const errorBox = (await shownError.boundingBox())!;
      const shapeBox = (await editor.locator(".field > span", { hasText: /^Forme$/ }).boundingBox())!;
      expect(errorBox.y + errorBox.height <= shapeBox.y + 1 || errorBox.x >= shapeBox.x + shapeBox.width - 1 || errorBox.x + errorBox.width <= shapeBox.x + 1).toBe(true); // over no label
      await expect(seconds).toHaveValue(typed);
      expect(((await api(page, "look.list", { brief: true })) as { id: string }[]).some((l) => l.id === "test-mouvement")).toBe(false); // nothing saved
    }
    await seconds.fill("");
    await seconds.pressSequentially("0,5", { delay: 30 }); // typing zero must not turn the field into « Coupe »
    await expect(seconds).toBeFocused();
    await expect(seconds).toHaveAttribute("aria-invalid", "false");
    await save();
    await expect.poll(fade).toEqual({ seconds: 0.5 });
    await reopen();
    await expect(editor.getByRole("textbox", { name: "Temps de déplacement · Secondes" })).toHaveValue("0,5");
    await mode.selectOption("beats");
    await editor.getByRole("textbox", { name: "Temps de déplacement · Temps" }).fill("2");
    await save(); // the click on Save leaves the field: its value is committed first
    await expect.poll(fade).toEqual({ beats: 2 });
    await reopen();
    await mode.selectOption("cut");
    await save();
    await expect.poll(fade).toEqual({ seconds: 0 });
    await reopen();
    await mode.selectOption("auto");
    await save();
    await expect.poll(fade).toBeUndefined();
  } finally {
    await api(page, "look.delete", { id: "test-mouvement", force: true }).catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("motion pad: sent dot, per-axis layers, a masked look and one layer released per press", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "look.get", { id: "checker" })) as { canvas: string }).canvas;
  await api(page, "look.put", { look: { id: "motion-layer", name: "Position test", canvas, technique: { kind: "aucune" }, channels: { targets: [{ fixture: "spot", offset: 0 }], steps: [[40]] } } });
  await api(page, "show.settings.set", { moveFade: { seconds: 3 } }); // a 3 s glide: the intermediate point is never missed between two reads
  const xy = page.locator(".xy").first();
  const layer = (axis: "pan" | "tilt") => xy.locator(`.xy-layers [data-axis~="${axis}"]`);
  try {
    const dot = xy.getByTestId("xy-sent-dot");
    await expect(dot).toBeVisible();
    const dotLeft = async () => Number((await dot.getAttribute("style"))?.match(/left: ([\d.]+)%/)?.[1]);
    await expect.poll(dotLeft).toBeCloseTo(50, 0); // at rest before the look: the glide starts from the middle
    await api(page, "look.go", { id: "motion-layer" });
    // watched from the look's launch: on a busy machine the layer lines below may take most of the glide to show
    await expect.poll(async () => {
      const left = await dotLeft();
      return left > 17 && left < 49;
    }).toBe(true); // an intermediate sent point is required: a direct jump to the target does not pass
    await expect(layer("pan")).toHaveText("Pan : Look « Position test »");
    await expect(layer("tilt")).toHaveText("Tilt : Repos");
    await expect.poll(dotLeft, { timeout: 6000 }).toBeCloseTo(15.7, 0);
    await api(page, "position.set", { fixtures: ["spot"], pan: 0.8, tilt: 0.7 });
    await expect(layer("pan")).toHaveText("Pan/Tilt : Main"); // both axes held alike: one line says both
    await expect(layer("pan")).toHaveAttribute("data-layer", "manual");
    await expect(dot).toHaveAttribute("data-layer", "manual"); // the dot takes its layer's colour
    await expect(dot).toHaveClass(/\bmanual\b/);
    await expect(xy.locator(".xy-layer-count")).toHaveText("encore 2 appuis");
    await expect.poll(dotLeft).toBeCloseTo(80, 0);
    await expect(xy.locator(".xy-masked")).toContainText("le look « Position test » voudrait la déplacer");
    await page.locator("header select").selectOption("en");
    await expect(layer("pan")).toHaveText("Pan/Tilt: Manual");
    await expect(xy.locator(".xy-masked")).toContainText("look “Position test” would move it");
    await expect(xy.getByRole("button", { name: "Hand back", exact: true })).toBeVisible();
    await page.locator("header select").selectOption("fr");
    await xy.getByRole("button", { name: "Rendre la main", exact: true }).click();
    await expect(layer("pan")).toHaveText("Pan : Look « Position test »");
    await expect(layer("pan")).toHaveAttribute("data-layer", "look");
    await expect(layer("tilt")).toHaveText("Tilt : Repos");
    await expect(xy.locator(".xy-layer-count")).toHaveText("encore 1 appui");
    await xy.getByRole("button", { name: "Rendre la main", exact: true }).click();
    await expect(layer("pan")).toHaveText("Pan/Tilt : Repos");
    await expect(xy.locator(".pad")).toBeFocused(); // not dropped to the page, nor on « Retour au repos » a second press would hit
    await expect(layer("pan")).toHaveAttribute("data-layer", "rest");
    await expect(dot).toHaveAttribute("data-layer", "rest");
    await expect(dot).toHaveClass(/\bremote\b/);
    await expect(xy.locator(".xy-layer-count")).toHaveText("repos seul");
    await expect(xy.locator(".xy-masked")).not.toContainText("relâché");
    await expect(xy.getByRole("button", { name: "Rendre la main", exact: true })).toBeDisabled();
  } finally {
    await api(page, "look.stop", { id: "motion-layer" }).catch(() => undefined);
    await api(page, "position.home", {}).catch(() => undefined);
    await api(page, "look.delete", { id: "motion-layer", force: true }).catch(() => undefined);
    await api(page, "show.settings.set", { moveFade: { seconds: 1 } }).catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("motion pad: a look stepping through raw pan bytes keeps the dot moving", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "look.get", { id: "checker" })) as { canvas: string }).canvas;
  await api(page, "show.settings.set", { moveFade: { seconds: 0.1 } });
  await api(page, "look.put", { look: { id: "motion-steps", name: "Pas de pan", canvas, technique: { kind: "aucune" }, timing: { every: { seconds: 1 } }, channels: { targets: [{ fixture: "spot", offset: 0 }], steps: [[40], [200]] } } });
  const dot = page.locator(".xy").first().getByTestId("xy-sent-dot");
  const dotLeft = async () => Number((await dot.getAttribute("style"))?.match(/left: ([\d.]+)%/)?.[1]);
  try {
    await api(page, "look.go", { id: "motion-steps" });
    // the same claim changes target at every step, with no glide: the pad keeps reading it instead of freezing on one
    await expect.poll(dotLeft, { timeout: 5000 }).toBeCloseTo(15.7, 0);
    await expect.poll(dotLeft, { timeout: 5000 }).toBeCloseTo(78.4, 0);
    await expect.poll(dotLeft, { timeout: 5000 }).toBeCloseTo(15.7, 0);
  } finally {
    await api(page, "look.stop", { id: "motion-steps" }).catch(() => undefined);
    await api(page, "position.home", {}).catch(() => undefined);
    await api(page, "look.delete", { id: "motion-steps", force: true }).catch(() => undefined);
    await api(page, "show.settings.set", { moveFade: { seconds: 1 } }).catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("motion pad: a head slowed by a speed rule reaches the point, then the reads stop", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "show.settings.set", { moveFade: { seconds: 0 } });
  await api(page, "position.set", { fixtures: ["spot"], pan: 0.2, tilt: 0.5 });
  const xy = page.locator(".xy").first();
  const dot = xy.locator('[data-testid="xy-sent-dot"][data-fixture="spot"]');
  const dotLeft = async () => Number((await dot.getAttribute("style"))?.match(/left: ([\d.]+)%/)?.[1]);
  let reads = 0;
  page.on("request", (request) => {
    if (request.url().endsWith("/commands/position.list")) reads += 1;
  });
  try {
    await expect.poll(dotLeft).toBeCloseTo(20, 0);
    // 0.6 × 540° at 200°/s: about 1.6 s on the way, far longer than the one-second window of a gesture
    await api(page, "rule.put", { where: "show", rule: { id: "pad-slow", name: "Lente", level: "show", scope: { fixture: "spot" }, target: {}, maxDegPerSecond: 200 } });
    const box = (await xy.locator(".pad").boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.8, box.y + box.height * 0.5);
    await expect.poll(async () => {
      const left = await dotLeft();
      return left > 25 && left < 75;
    }).toBe(true); // on its way: the dot follows the slowed head
    // and reaches the point (a click lands to the pixel: 79.5 % is the asked 80 %)
    await expect.poll(async () => Math.abs((await dotLeft()) - 80) < 1.5, { timeout: 6000 }).toBe(true);
    await page.waitForTimeout(1500);
    const stopped = reads;
    await page.waitForTimeout(1000);
    expect(reads, "no position.list poll left once the head is still").toBe(stopped);
  } finally {
    await api(page, "rule.delete", { where: "show", id: "pad-slow" }).catch(() => undefined);
    await api(page, "position.home", {}).catch(() => undefined);
    await api(page, "show.settings.set", { moveFade: { seconds: 1 } }).catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("motion pad: a group shows and releases only its own heads", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await api(page, "venue.fixture.put", { fixture: { id: "other-head", name: "Autre lyre", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 20 } });
  await api(page, "group.put", { group: { id: "motion-only", name: "Une lyre", members: { fixtures: ["spot"], groups: [], looks: [] } } });
  await api(page, "dashboard.put", { dashboard: { id: "motion-group", name: "Pad groupe", columns: 4, widgets: [{ id: "xy", kind: "xy", target: "motion-only", x: 0, y: 0, w: 4, h: 4 }] } });
  try {
    await page.reload();
    await page.getByRole("button", { name: /Pad groupe/ }).click();
    await api(page, "position.set", { fixtures: ["spot"], pan: 0.8, tilt: 0.7 });
    await api(page, "position.set", { fixtures: ["other-head"], pan: 0.2, tilt: 0.3 });
    const xy = page.locator(".xy").first();
    await expect(xy.getByTestId("xy-sent-dot")).toHaveCount(1);
    await expect(xy.getByTestId("xy-sent-dot")).toHaveAttribute("data-fixture", "spot");
    await expect(xy.locator(".xy-position")).toHaveText("80 / 70");
    await expect(xy.locator('.xy-layers [data-axis~="pan"]')).toHaveText("Pan/Tilt : Main");
    await xy.getByRole("button", { name: "Rendre la main", exact: true }).click();
    await expect(xy.locator('.xy-layers [data-axis~="pan"]')).toHaveText("Pan/Tilt : Repos");
    const other = ((await api(page, "position.list")) as { id: string; motion: { pan: { layer: string } } | null }[]).find((h) => h.id === "other-head");
    expect(other?.motion?.pan.layer).toBe("manual"); // the other pad's head is not released
    // before the clean-up: deleting the group under the open pad may refuse a read of it already on its way
    expect(errors).toEqual([]);
  } finally {
    await api(page, "position.home", {}).catch(() => undefined);
    await api(page, "dashboard.delete", { id: "motion-group" }).catch(() => undefined);
    await api(page, "group.delete", { id: "motion-only" }).catch(() => undefined);
    await api(page, "venue.fixture.delete", { id: "other-head" }).catch(() => undefined);
  }
});

test("motion pad: selectors, a sub-group, mixed keyboard offsets and strongest-only release fit a Live cell", async ({ page }) => {
  test.setTimeout(90_000); // desktop, tablet (its own touch context) and phone layouts
  const errors = watchErrors(page);
  await login(page);
  type Fixture = { id: string; role?: string; tags?: string[] };
  const original = ((await api(page, "venue.fixture.list")) as Fixture[]).find((f) => f.id === "spot")!;
  const moving = (id: string, address: number, more: Partial<Fixture> = {}) => ({ id, name: id.toUpperCase(), manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address, ...more });
  await api(page, "show.settings.set", { moveFade: { seconds: 0.1 } });
  await api(page, "venue.fixture.put", { fixture: { ...original, role: "motion-role", tags: [...(original.tags ?? []), "motion-selector"] } });
  await api(page, "venue.fixture.put", { fixture: moving("head-b", 20) });
  await api(page, "venue.fixture.put", { fixture: moving("head-c", 40, { role: "motion-role", tags: ["motion-selector"] }) });
  await api(page, "group.put", { group: { id: "motion-leaf", name: "Sous-groupe", members: { fixtures: ["head-b"], groups: [], looks: [] } } });
  await api(page, "group.put", { group: { id: "motion-parent", name: "Groupe mixte", members: { fixtures: [], groups: ["motion-leaf"], looks: [] }, selector: { role: "motion-role", tags: ["motion-selector"] } } });
  await api(page, "dashboard.put", { dashboard: { id: "motion-mixed", name: "Pad mixte", columns: 12, widgets: [{ id: "xy", kind: "xy", target: "motion-parent", x: 0, y: 0, w: 3, h: 4 }] } });
  await api(page, "venue.canvas.put", { canvas: { id: "motion-mixed-canvas", name: "Trois lyres", topology: "line", cells: 3, render: ["spot", "head-b", "head-c"].map((fixture, i) => ({ from: i, to: i, targets: [{ fixture, head: -1 }] })) } });
  await api(page, "look.put", { look: { id: "motion-mixed-look", name: "Position mixte", canvas: "motion-mixed-canvas", technique: { kind: "aucune" }, move: { shape: "fixe", center: { pan: 0.2, tilt: 0.8 } } } });
  type Row = { id: string; sent: { pan: number; tilt: number } | null; motion: { pan: { layer: string } } | null };
  const rows = async () => (await api(page, "position.list", { group: "motion-parent" })) as Row[];
  const xy = page.locator('[data-widget="xy"] .xy');
  const checkLayout = async (name: string, on: Page = page) => {
    const cell = on.locator('[data-widget="xy"]');
    // One DOM snapshot: never compare a cell's old rectangle with its content after an asynchronous layout change.
    const measured = await cell.evaluate((cellElement) => {
      const rect = (element: Pick<typeof cellElement, "getBoundingClientRect">) => {
        const r = element.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      };
      const pad = cellElement.querySelector(".pad")!;
      const style = cellElement.ownerDocument.defaultView!.getComputedStyle(pad);
      const masked = cellElement.querySelector(".xy-masked")!;
      const texts = [...cellElement.querySelectorAll(".xy-heading, .xy-position, .xy-detail, .xy-layer-count, .xy-actions button")].map((item) => Number.parseFloat(cellElement.ownerDocument.defaultView!.getComputedStyle(item).fontSize));
      const clipped = [...cellElement.querySelectorAll(".xy-heading, .xy-layer-count, .xy-actions button")].filter((item) => item.scrollWidth > item.clientWidth + 1).map((item) => item.textContent);
      return {
        texts,
        clipped,
        cell: rect(cellElement),
        padHeight: pad.getBoundingClientRect().height,
        userSelect: style.userSelect,
        touchAction: style.touchAction,
        parts: [...cellElement.querySelectorAll(".xy-heading, .xy-layers [data-axis], .xy-masked, .xy-actions button, .xy-actions summary")].map((item) => ({ ...rect(item), label: item.textContent })),
        buttons: [...cellElement.querySelectorAll(".xy-actions button, .xy-actions summary")].map((item) => item.getBoundingClientRect().height),
        coarse: cellElement.ownerDocument.defaultView!.matchMedia("(pointer: coarse)").matches,
        masked: { visible: masked.clientHeight, content: masked.scrollHeight },
        grid: { scroll: cellElement.closest(".dgrid-scroll")!.scrollWidth, client: cellElement.closest(".dgrid-scroll")!.clientWidth },
      };
    });
    if (name !== "390") expect(measured.grid.scroll, "the dashboard grid fits its room").toBeLessThanOrEqual(measured.grid.client + 1); // a phone may scroll sideways
    const cellBox = measured.cell;
    expect(measured.padHeight).toBeGreaterThanOrEqual(120);
    for (const size of measured.texts) expect(size).toBeGreaterThanOrEqual(12); // no text under 12 px
    expect(measured.clipped).toEqual([]); // layer names and button labels wrap instead of « Pan : Différ… », « Rendre la m… »
    for (const height of measured.buttons) expect(height).toBeGreaterThanOrEqual(measured.coarse ? 44 : 32);
    expect(measured.userSelect).toBe("none");
    expect(measured.touchAction).toBe("none");
    for (const part of measured.parts) {
      expect(part.width).toBeGreaterThan(0);
      expect(part.height).toBeGreaterThan(0);
      expect(part.left).toBeGreaterThanOrEqual(cellBox.x - 1);
      expect(part.right, JSON.stringify(part)).toBeLessThanOrEqual(cellBox.right + 1);
      expect(part.top).toBeGreaterThanOrEqual(cellBox.y - 1);
      expect(part.bottom).toBeLessThanOrEqual(cellBox.bottom + 1);
    }
    expect(measured.masked.content).toBeLessThanOrEqual(measured.masked.visible + 1); // one collapsed line, however many claims
    await on.screenshot({ path: `test-results/t25-motion-cell-${name}.png`, fullPage: true });
  };
  try {
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.reload();
    await page.getByRole("button", { name: /Pad mixte/ }).click();
    await expect(xy.getByTestId("xy-sent-dot")).toHaveCount(3); // selector (role + tags) and sub-group resolved by position.list
    for (const [fixtures, pan] of [["spot"], ["head-b"], ["head-c"]].map(([id], i) => [[id!], 0.2 + i * 0.2] as const)) {
      await api(page, "position.set", { fixtures, pan, tilt: pan });
    }
    await expect.poll(async () => (await rows()).map((h) => Math.round((h.sent?.pan ?? 0) * 100))).toEqual([20, 40, 60]);
    for (const [i, left] of [20, 40, 60].entries()) await expect(xy.getByTestId("xy-sent-dot").nth(i)).toHaveAttribute("style", new RegExp(`left: ${left}(?:\\.\\d+)?%`));
    await xy.locator(".pad").press("ArrowRight");
    await expect.poll(async () => (await rows()).map((h) => Math.round((h.sent?.pan ?? 0) * 100))).toEqual([21, 41, 61]); // no jump to a common centre
    await xy.locator(".pad").press("Home");
    await expect.poll(async () => (await rows()).map((h) => Math.round((h.sent?.pan ?? 0) * 100))).toEqual([50, 50, 50]); // Home remains the explicit manual centre
    await api(page, "position.home", {});
    await api(page, "look.go", { id: "motion-mixed-look" });
    await expect(xy.locator('.xy-layers [data-axis~="pan"]')).toHaveText("Pan/Tilt : Look « Position mixte »");
    await api(page, "position.set", { fixtures: ["spot"], pan: 0.8, tilt: 0.7 });
    const layers = xy.locator('.xy-layers [data-axis~="pan"]');
    await expect(layers).toHaveText("Pan/Tilt : Main 1 · Look « Position mixte » 2"); // per-layer chips with their counts
    await expect(layers.locator('.xy-chip[data-layer="manual"]')).toHaveCount(1);
    await expect(layers.locator('.xy-chip[data-layer="look"]')).toHaveCount(1);
    await expect(xy.locator('[data-testid="xy-sent-dot"][data-fixture="spot"]')).toHaveAttribute("data-layer", "manual");
    await expect(xy.locator('[data-testid="xy-sent-dot"][data-fixture="head-b"]')).toHaveAttribute("data-layer", "look");
    await expect(xy.locator(".xy-masked > span[aria-hidden]")).toHaveText("1 lyre masquée · « Position mixte »"); // the count first, readable in a narrow cell
    await expect(xy.locator(".xy-masked")).toHaveAttribute("title", "le look « Position mixte » voudrait déplacer 1 lyre"); // the whole sentence stays
    await expect(xy.locator(".xy-layer-count")).toHaveText("encore 2 appuis");
    await expect(xy.locator(".pad")).not.toHaveAttribute("title", /.+/); // no long tooltip over the gesture surface
    const info = xy.locator(".xy-release-info");
    await info.locator("summary").click();
    const bubbleBody = page.locator(".xy-info-body"); // in a portal on the page: no container-type holds its position
    await expect(page.locator(".xy-info-body[data-placed]")).toBeVisible();
    await expect(bubbleBody.locator(".xy-legend li")).toHaveCount(6); // the colour legend is in the details
    await expect(bubbleBody).toContainText("plein pour la main");
    expect(await bubbleBody.evaluate((el) => el.parentElement === el.ownerDocument.body)).toBe(true);
    const bubble = (await bubbleBody.boundingBox())!;
    const liveInfo = (await info.locator("summary").boundingBox())!;
    // anchored to the « i »: just above or just below it, not at a corner of the page or the grid
    expect(Math.min(Math.abs(bubble.y + bubble.height - liveInfo.y), Math.abs(bubble.y - (liveInfo.y + liveInfo.height)))).toBeLessThan(12);
    expect(bubble.x).toBeLessThanOrEqual(liveInfo.x + liveInfo.width + 1);
    expect(bubble.x + bubble.width).toBeGreaterThanOrEqual(liveInfo.x - 1);
    const cellBox = (await page.locator('[data-widget="xy"]').boundingBox())!;
    expect(bubble.x).toBeGreaterThanOrEqual(0);
    expect(bubble.y).toBeGreaterThanOrEqual(0);
    expect(bubble.x + bubble.width).toBeLessThanOrEqual(1400);
    expect(bubble.y + bubble.height).toBeLessThanOrEqual(900); // a popover over the page, inside the viewport
    expect(await bubbleBody.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true); // no inner scroll: the legend is in view
    await expect(bubbleBody.locator(".xy-legend")).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(info).not.toHaveAttribute("open", "");
    await info.locator("summary").click();
    await expect(info).toHaveAttribute("open", "");
    await page.mouse.click(cellBox.x + cellBox.width + 40, cellBox.y + 10); // a press outside the bubble (an empty grid spot) closes it
    await expect(info).not.toHaveAttribute("open", "");
    await checkLayout("1400");
    // A long look name is cut, never the count before it: « 1 lyre masquée · « Position très lo… » »
    const mixedLook = (await api(page, "look.get", { id: "motion-mixed-look" })) as Record<string, unknown>;
    await api(page, "look.put", { look: { ...mixedLook, name: "Position très longue pour test" } });
    await expect(xy.locator(".xy-masked")).toHaveAttribute("title", "le look « Position très longue pour test » voudrait déplacer 1 lyre");
    const count = xy.locator(".xy-masked .xy-masked-count").first();
    await expect(count).toHaveText("1 lyre masquée · ");
    const shown = await count.evaluate((el) => {
      const line = el.closest(".xy-masked")!.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      return { fits: el.scrollWidth <= el.clientWidth, inside: r.left >= line.left - 1 && r.right <= line.right + 1 };
    });
    expect(shown).toEqual({ fits: true, inside: true });
    await expect(xy.locator(".xy-masked .sr-only")).toHaveText("le look « Position très longue pour test » voudrait déplacer 1 lyre");
    await api(page, "look.put", { look: { ...mixedLook, name: "Position mixte" } });
    await expect(xy.locator(".xy-masked > span[aria-hidden]")).toHaveText("1 lyre masquée · « Position mixte »");
    const tablet = await page.context().browser()!.newContext({ hasTouch: true, viewport: { width: 1180, height: 820 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
    try {
      const touch = await tablet.newPage();
      await login(touch);
      await touch.getByRole("button", { name: /Pad mixte/ }).click();
      await expect(touch.locator('[data-widget="xy"] .xy .xy-chip')).toHaveCount(2);
      await checkLayout("tablet-1180", touch); // pointer: coarse, 44 px buttons, fixed-height cell
    } finally {
      await tablet.close();
    }
    await page.setViewportSize({ width: 390, height: 844 });
    // the grid goes to its phone layout when matchMedia says so, a moment after the viewport changed: measured then
    await expect(page.locator(".dgrid:not(.fine)")).toBeVisible();
    await checkLayout("390");
    await xy.getByRole("button", { name: "Rendre la main", exact: true }).click();
    await expect.poll(async () => Object.fromEntries((await rows()).map((h) => [h.id, h.motion?.pan.layer]))).toEqual({ spot: "look", "head-b": "look", "head-c": "look" });
    const after = await rows();
    expect(after.find((h) => h.id === "head-b")?.motion?.pan.layer).toBe("look");
    expect(after.find((h) => h.id === "head-c")?.motion?.pan.layer).toBe("look"); // B and C keep their look
    await expect(xy.locator(".xy-layer-count")).toHaveText("encore 1 appui");
  } finally {
    await api(page, "look.stop", { id: "motion-mixed-look" }).catch(() => undefined);
    await api(page, "position.home", {}).catch(() => undefined);
    await openPage(page, "Show", true).catch(() => undefined);
    await api(page, "dashboard.delete", { id: "motion-mixed" }).catch(() => undefined);
    await api(page, "look.delete", { id: "motion-mixed-look", force: true }).catch(() => undefined);
    await api(page, "group.delete", { id: "motion-parent" }).catch(() => undefined);
    await api(page, "group.delete", { id: "motion-leaf" }).catch(() => undefined);
    await api(page, "venue.canvas.delete", { id: "motion-mixed-canvas", force: true }).catch(() => undefined);
    await api(page, "venue.fixture.put", { fixture: original }).catch(() => undefined);
    await api(page, "venue.fixture.delete", { id: "head-b" }).catch(() => undefined);
    await api(page, "venue.fixture.delete", { id: "head-c" }).catch(() => undefined);
    await api(page, "show.settings.set", { moveFade: { seconds: 1 } }).catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("motion pad: a pad without the position right has no active action", async ({ page, restore }) => {
  const errors = watchErrors(page);
  await login(page);
  restore("release the pad", (desk) => desk.call("position.home", {}));
  await api(page, "position.set", { fixtures: ["spot"], pan: 0.8, tilt: 0.7 });
  await page.getByRole("button", { name: "Quitter" }).click();
  await login(page, "5678");
  const xy = page.locator(".xy").first();
  await expect(xy.locator(".pad")).toHaveAttribute("aria-disabled", "true");
  await expect(xy.getByRole("button", { name: "Rendre la main", exact: true })).toBeDisabled();
  await expect(xy.getByRole("button", { name: "Retour au repos", exact: true })).toBeDisabled();
  expect(errors).toEqual([]);
});

test("motion fixture panel: set, clear and return to rest, with 44 px controls on a phone", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "9999");
  type Fixture = { id: string; position?: { x: number; y: number; z: number } };
  const spot = ((await api(page, "venue.fixture.list")) as Fixture[]).find((f) => f.id === "spot")!;
  const head = async () => ((await api(page, "position.list")) as { id: string; sent: { pan: number; tilt: number } | null; rest: { pan: number; tilt: number; set: boolean }; motion: { pan: { layer: string }; tilt: { layer: string } } | null }[]).find((h) => h.id === "spot")!;
  await api(page, "venue.fixture.put", { fixture: { ...spot, position: { x: 0, y: 1, z: 4 } } });
  try {
    await openPage(page, "Lieu");
    const body = page.locator('.stage-plan g.fixture[data-fixture="spot"] > g').first();
    await openFixturePanel(page, body, OFF_CENTRE);
    const panel = page.locator(".fixture-panel");
    const pad = panel.locator(".xy .pad");
    await pad.scrollIntoViewIfNeeded();
    await expect(panel.getByTestId("xy-rest-dot")).toBeVisible();
    let box = (await pad.boundingBox())!;
    const headingBox = (await panel.locator(".xy-heading").boundingBox())!;
    const readoutBox = (await panel.locator(".xy-position").boundingBox())!;
    expect(headingBox.width).toBeLessThanOrEqual(box.width + 1);
    expect(readoutBox.x + readoutBox.width).toBeLessThanOrEqual(box.x + box.width + 1); // not at the desktop panel's far right
    for (const selector of [".xy-layer-count", ".xy-release-info summary"]) {
      const kept = (await panel.locator(selector).boundingBox())!;
      expect(kept.x + kept.width, selector).toBeLessThanOrEqual(box.x + box.width + 1); // the count and the « i » stay with the pad
    }
    const countBox = (await panel.locator(".xy-layer-count").boundingBox())!;
    const infoBox = (await panel.locator(".xy-release-info summary").boundingBox())!;
    expect(Math.abs(countBox.y + countBox.height / 2 - (infoBox.y + infoBox.height / 2))).toBeLessThan(8); // the « i » beside the count, under the pad
    expect(infoBox.y).toBeLessThan(box.y + box.height + 60);
    await panel.locator(".xy-release-info summary").click();
    await expect(panel.locator(".xy-release-info")).toHaveAttribute("open", "");
    await page.keyboard.press("Escape"); // closes the bubble only, not the fixture panel behind it
    await expect(panel.locator(".xy-release-info")).not.toHaveAttribute("open", "");
    await expect(panel).toBeVisible();
    await expect(panel.locator(".xy-release-info summary")).toBeFocused();
    await expect(panel.locator(".xy > .xy-legend")).toBeVisible(); // the colour legend is visible on the fixture panel
    await expect(panel.locator(".xy > .xy-legend li")).toHaveCount(6);
    box = (await pad.boundingBox())!; // the bubble's « i » may have scrolled the page
    await page.mouse.click(box.x + box.width * 0.7, box.y + box.height * 0.3);
    await expect.poll(async () => Math.round(((await head()).sent?.pan ?? 0) * 10)).toBe(7);
    await expect(panel.getByTestId("xy-sent-dot")).toHaveAttribute("style", /left: 70(?:\.\d+)?%/);
    await panel.getByRole("button", { name: "Définir comme repos", exact: true }).click();
    await expect(panel.locator(".xy-masked")).toContainText("Repos enregistré");
    await expect.poll(async () => (await head()).rest.set).toBe(true);
    expect((await head()).rest.pan).toBeCloseTo(0.7, 1);
    expect((await head()).rest.tilt).toBeCloseTo(0.7, 1);
    await panel.getByRole("button", { name: "Rendre la main", exact: true }).click();
    await expect(panel.locator('.xy-layers [data-axis~="pan"]')).toHaveText("Pan/Tilt : Repos");
    box = (await pad.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.8);
    await expect.poll(async () => Math.round(((await head()).sent?.pan ?? 0) * 10)).toBe(2);
    await panel.getByRole("button", { name: "Retour au repos", exact: true }).click();
    await expect.poll(async () => (await head()).sent?.pan ?? 0, { timeout: 5000 }).toBeCloseTo(0.7, 1);
    await panel.getByRole("button", { name: "Effacer le repos", exact: true }).click();
    await expect.poll(async () => (await head()).rest.set).toBe(false);
    await panel.getByRole("button", { name: "Retour au repos", exact: true }).click();
    await expect.poll(async () => (await head()).sent?.pan ?? 0, { timeout: 5000 }).toBeCloseTo(0.5, 1);
    await page.setViewportSize({ width: 390, height: 844 });
    await pad.scrollIntoViewIfNeeded();
    const panelBox = (await panel.boundingBox())!;
    expect(panelBox.x).toBeGreaterThanOrEqual(0);
    expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(390);
    const buttons = await panel.locator(".xy-actions button").evaluateAll((items) => items.map((b) => ({ width: b.getBoundingClientRect().width, height: b.getBoundingClientRect().height, right: b.getBoundingClientRect().right })));
    expect(buttons).toHaveLength(5); // with « Enregistrer la position » (a role with show:write)
    for (const button of buttons) {
      expect(button.height).toBeGreaterThanOrEqual(44);
      expect(button.right).toBeLessThanOrEqual(390);
    }
    await panel.locator(".xy-release-info summary").click();
    await expect(page.locator(".xy-info-body[data-placed]")).toBeVisible();
    const phoneBubble = (await page.locator(".xy-info-body").boundingBox())!;
    const phoneInfo = (await panel.locator(".xy-release-info summary").boundingBox())!;
    expect(phoneBubble.y).toBeGreaterThanOrEqual(0);
    expect(phoneBubble.y + phoneBubble.height).toBeLessThanOrEqual(844);
    expect(phoneBubble.x).toBeGreaterThanOrEqual(0);
    expect(phoneBubble.x + phoneBubble.width).toBeLessThanOrEqual(390);
    // anchored to the « i »: just above or just below it, not at the pad's top
    expect(Math.min(Math.abs(phoneBubble.y + phoneBubble.height - phoneInfo.y), Math.abs(phoneBubble.y - (phoneInfo.y + phoneInfo.height)))).toBeLessThan(12);
    await page.keyboard.press("Escape");
    await page.screenshot({ path: "test-results/t25-motion-panel-phone.png", fullPage: true });
  } finally {
    await api(page, "position.home", {}).catch(() => undefined);
    await api(page, "position.rest.clear", { fixtures: ["spot"] }).catch(() => undefined);
    await api(page, "venue.fixture.put", { fixture: spot }).catch(() => undefined);
  }
  expect(errors).toEqual([]);
});

test("calibration: a real record refusal stays visible and phone controls keep 44 px targets", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  type Fixture = { id: string; position?: { x: number; y: number; z: number } };
  const spot = ((await api(page, "venue.fixture.list")) as Fixture[]).find((f) => f.id === "spot")!;
  await api(page, "venue.fixture.put", { fixture: { ...spot, position: { x: 0, y: 1, z: 4 } } });
  const canvas = ((await api(page, "look.get", { id: "checker" })) as { canvas: string }).canvas;
  await api(page, "look.put", { look: { id: "calibration-motion", name: "Calibration mouvement", canvas, technique: { kind: "aucune" }, channels: { targets: [{ fixture: "spot", offset: 0 }], steps: [[40]] } } });
  try {
    await api(page, "look.go", { id: "calibration-motion" });
    await openPage(page, "Lieu");
    await page.getByText("Calibrer les lyres").click();
    const calibration = page.locator(".calibration");
    await calibration.getByRole("button", { name: /Enregistrer ce repère/ }).click();
    const refusal = calibration.getByRole("alert");
    await expect(refusal).toBeVisible();
    await expect(refusal).toContainText("un look la déplace"); // the server's actual refusal, not a mocked message
    await expect(refusal).toHaveCSS("cursor", "default");
    const calInfo = (await calibration.locator(".xy-release-info summary").boundingBox())!;
    const calCount = (await calibration.locator(".xy-layer-count").boundingBox())!;
    expect(Math.abs(calInfo.y + calInfo.height / 2 - (calCount.y + calCount.height / 2))).toBeLessThan(8); // inline with the layer line, not alone over the buttons
    await page.setViewportSize({ width: 390, height: 844 });
    const heights = await calibration.locator(".fields select, .fields input, .row.actions > button").evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height));
    expect(heights).toHaveLength(7); // two selects, x/y, and record/solve/clear
    for (const height of heights) expect(height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: "test-results/t25-calibration-phone.png", fullPage: true });
  } finally {
    await api(page, "look.stop", { id: "calibration-motion" }).catch(() => undefined);
    await api(page, "position.home", {}).catch(() => undefined);
    await api(page, "look.delete", { id: "calibration-motion", force: true }).catch(() => undefined);
    await api(page, "venue.fixture.put", { fixture: spot }).catch(() => undefined);
  }
  expect(errors.filter((e) => !(e.includes("status of 422") && e.includes("calibration.record")))).toEqual([]);
});

// ---- « Figer les lyres » (T26, lot 4): the top bar's button, the widget, the pad, the fixture menu, the group and look editors

/** Runs a command with the master token (a volunteer's page cannot unfreeze what its test leaves frozen). */
async function asDesk(page: Page, name: string, args: unknown = {}): Promise<unknown> {
  const res = await page.request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: "Bearer ui-test-token" }, data: args });
  return ((await res.json()) as { result: unknown }).result;
}
type LockedHead = { id: string; motion?: { lock: string; pan: { layer: string } } };
const headLock = async (page: Page, id = "spot") => ((await asDesk(page, "position.list")) as LockedHead[]).find((h) => h.id === id)?.motion?.lock;

test("motion lock: a press freezes soft, the menu freezes all, unfreezing all asks twice (desk)", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const bar = page.getByTestId("motion-lock-bar");
  const main = bar.locator(".motion-lock-main");
  try {
    await expect(main).toHaveText("Lyres libres");
    await expect(main).toHaveAttribute("aria-pressed", "false");
    await main.click();
    await expect(main).toHaveText("🔒 Figées");
    await expect(main).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => headLock(page)).toBe("soft");
    // the pad still moves the heads under a soft lock, and says so
    const xy = page.locator(".cell .xy").first();
    const pad = xy.locator(".pad");
    await expect(xy.getByTestId("xy-lock")).toHaveText("🔒 figée (pad libre)");
    await expect(pad).not.toHaveAttribute("aria-disabled", "true");
    // the chevron: the three levels, the current one checked
    await bar.getByRole("button", { name: "Niveau du verrou des lyres" }).click();
    const menu = page.getByRole("menu", { name: "Niveau du verrou des lyres" });
    await expect(menu.getByRole("menuitemradio", { name: /Figées \(le pad reste libre\)/ })).toHaveAttribute("aria-checked", "true");
    await menu.getByRole("menuitemradio", { name: /Tout figer \(pad compris\)/ }).click();
    await expect(menu).toHaveCount(0);
    await expect(main).toHaveText("🔒🔒 Figées — tout");
    await expect.poll(() => headLock(page)).toBe("hard");
    // the pad is off, with its reason and « Défiger »
    await expect(pad).toHaveAttribute("aria-disabled", "true");
    await expect(xy.getByTestId("xy-lock")).toHaveText("🔒🔒 pad bloqué");
    // decision V4: held by the lock on every head, the pad sends to the top bar rather than unfreezing it
    await expect(xy.getByTestId("xy-unfreeze")).toHaveCount(0);
    await expect(xy.getByTestId("xy-lock-global")).toHaveText("figée par le verrou de toutes les lyres — barre du haut");
    await page.screenshot({ path: "test-results/t26-lock-desktop.png" });
    // unfreezing a hard lock: armed first, nothing sent, then freed on the second press
    await main.click();
    await expect(main).toHaveText("Appuyer encore pour défiger");
    expect(await headLock(page)).toBe("hard");
    await page.waitForTimeout(600); // a second press sooner is a double click: it does not confirm (B1)
    await main.click();
    await expect(main).toHaveText("Lyres libres");
    await expect.poll(() => headLock(page)).toBe("off");
    await expect(pad).not.toHaveAttribute("aria-disabled", "true");
  } finally {
    await asDesk(page, "motion.unfreeze");
  }
  expect(errors).toEqual([]);
});

test("motion lock: a long press opens the levels; the pad's « Défiger » asks twice", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const main = page.getByTestId("motion-lock-bar").locator(".motion-lock-main");
  try {
    const at = (await main.boundingBox())!;
    await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(750);
    await page.mouse.up();
    const menu = page.getByRole("menu", { name: "Niveau du verrou des lyres" });
    await expect(menu).toBeVisible();
    await expect(main).toHaveText("Lyres libres"); // the click ending the long press only opened the menu
    await menu.getByRole("menuitemradio", { name: /Tout figer/ }).click();
    await expect(main).toHaveText("🔒🔒 Figées — tout");
    // the pad's « Défiger » is for the head's own lock (decision V4): frozen hard on its own, not by the bar
    await asDesk(page, "motion.unfreeze");
    await asDesk(page, "motion.freeze", { fixtures: ["spot"], level: "hard" });
    const unfreeze = page.locator(".cell .xy").first().getByTestId("xy-unfreeze");
    await unfreeze.click();
    await expect(unfreeze).toHaveText("Appuyer encore pour défiger");
    expect(await headLock(page)).toBe("hard");
    await page.waitForTimeout(600);
    await unfreeze.click();
    await expect(main).toHaveText("Lyres libres");
    await expect.poll(() => headLock(page)).toBe("off");
  } finally {
    await asDesk(page, "motion.unfreeze");
  }
  expect(errors).toEqual([]);
});

test("motion lock: a volunteer freezes soft, but neither freezes all nor unfreezes; the reason is said", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "5678");
  const bar = page.getByTestId("motion-lock-bar");
  const main = bar.locator(".motion-lock-main");
  try {
    await expect(main).toHaveText("Lyres libres");
    await main.click();
    await expect(main).toHaveText("🔒 Figées");
    await expect.poll(() => headLock(page)).toBe("soft");
    // a second press does not send a refused unfreeze: it says why
    await expect(main).toHaveAttribute("aria-disabled", "true");
    await main.dispatchEvent("click"); // aria-disabled: Playwright would wait for it to be enabled, a finger presses it anyway
    // said where it is seen, in the operator's words: the right's name, never its key
    const toast = page.getByTestId("lock-toast");
    await expect(toast).toContainText("réservé à la régie");
    await expect(toast).not.toContainText("commands:");
    expect(await headLock(page)).toBe("soft");
    await bar.getByRole("button", { name: "Niveau du verrou des lyres" }).click();
    const menu = page.getByRole("menu", { name: "Niveau du verrou des lyres" });
    await expect(menu.getByRole("menuitemradio", { name: /Tout figer/ })).toBeDisabled();
    await expect(menu.getByRole("menuitemradio", { name: /^Libres/ })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  } finally {
    await asDesk(page, "motion.unfreeze");
  }
  expect(errors).toEqual([]);
});

test("motion lock: a pad partly frozen hard moves the free head and names the one left in place (decision U1)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await asDesk(page, "venue.fixture.put", { fixture: { id: "spot2", name: "Lyre 2", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 20 } });
  try {
    await asDesk(page, "motion.freeze", { fixtures: ["spot2"], level: "hard" });
    const xy = page.locator(".cell .xy").first(); // the Live's pad, on every head
    await expect(xy.getByTestId("xy-lock")).toHaveText("🔒🔒 1 figée — tout : elle reste en place");
    const pad = xy.locator(".pad");
    await expect(pad).not.toHaveAttribute("aria-disabled", "true");
    const before = (await dmx(page, 2)).slice(19, 23);
    const box = (await pad.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.8, box.y + box.height * 0.2);
    await expect(xy.locator(".xy-masked")).toContainText("Lyre 2 : restée en place (figée — tout)");
    await expect.poll(async () => (await dmx(page, 2))[0]).toBe(204); // the free head went
    expect((await dmx(page, 2)).slice(19, 23)).toEqual(before); // the frozen one stayed
    // the bar says the global level, and the head frozen hard on its own (R4)
    await expect(page.getByTestId("motion-lock-bar").locator(".motion-lock-main")).toHaveText("Lyres libres· 1 en dur");
    // its menu checks no level (the global one is free, one head is not) and says why
    await page.getByTestId("motion-lock-bar").getByRole("button", { name: "Niveau du verrou des lyres" }).click();
    const menu = page.getByRole("menu", { name: "Niveau du verrou des lyres" });
    await expect(menu.getByTestId("motion-lock-note")).toHaveText("1 lyre figée en dur à part");
    await expect(menu.locator('[aria-checked="true"]')).toHaveCount(0);
    await page.screenshot({ path: "test-results/t26-lock-menu-apart.png" });
    await page.keyboard.press("Escape");
    // under a soft global lock: « 🔒 Figées · 1 en dur », « Figées » checked
    await asDesk(page, "motion.freeze");
    await expect(page.getByTestId("motion-lock-bar").locator(".motion-lock-main")).toHaveText("🔒 Figées· 1 en dur");
  } finally {
    await asDesk(page, "motion.unfreeze");
    await asDesk(page, "position.home", {});
    await asDesk(page, "venue.fixture.delete", { id: "spot2", force: true });
  }
  expect(errors).toEqual([]);
});

test("motion lock: the fixture menu freezes one head, the patch shows 🔒, the bar follows", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await openPage(page, "Lieu");
  try {
    await page.locator("#venue-patch tr", { hasText: "Lyre" }).click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages de l'appareil" });
    const choice = menu.getByTestId("fixture-lock").getByRole("radiogroup");
    await expect(choice.getByRole("radio", { name: "libre" })).toHaveAttribute("aria-checked", "true");
    await choice.getByRole("radio", { name: "🔒🔒 figé — tout" }).click();
    const row = page.locator("#venue-patch tr", { hasText: "Lyre" });
    await expect(row.getByTestId("patch-lock")).toHaveText("🔒🔒");
    // decision W1: the only head frozen hard on its own is every head frozen hard, said so; the press would free it
    await expect(page.getByTestId("motion-lock-bar").locator(".motion-lock-main")).toHaveText("🔒🔒 Figées — tout");
    await expect(page.getByTestId("motion-lock-bar").locator(".motion-lock-main")).toHaveAttribute("aria-pressed", "true");
    await expect(choice.getByRole("radio", { name: "🔒🔒 figé — tout" })).toHaveAttribute("aria-checked", "true");
    await page.screenshot({ path: "test-results/t26-fixture-menu.png" });
    // back to free: a hard lock asks twice
    await choice.getByRole("radio", { name: "libre" }).click();
    await expect(choice.locator("button.armed")).toHaveText("Appuyer encore pour défiger");
    await page.waitForTimeout(600);
    await choice.locator("button.armed").click();
    await expect(row.getByTestId("patch-lock")).toHaveCount(0);
    expect(await headLock(page)).toBe("off");
    // under the global soft lock, « libre » changes nothing: said in the toast, seen over the menu
    await asDesk(page, "motion.freeze");
    await choice.getByRole("radio", { name: "libre" }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText("Lyre : encore figée par le verrou de toutes les lyres (barre du haut)");
  } finally {
    await asDesk(page, "motion.unfreeze");
  }
  expect(errors).toEqual([]);
});

test("motion lock: the group editor freezes and unfreezes the group's heads", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await asDesk(page, "group.put", { group: { id: "t26-lyres", name: "T26 lyres", members: { fixtures: ["spot"], looks: [], groups: [] } } });
  try {
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier T26 lyres" }).click();
    const lock = page.locator(".group-editor").getByTestId("group-lock");
    await expect(lock.getByRole("status")).toHaveText("Lyres figées : 0 sur 1");
    await lock.getByRole("radio", { name: "🔒 Figer les lyres de ce groupe" }).click();
    await expect(lock.getByRole("status")).toHaveText("Lyres figées : 1 sur 1");
    await expect.poll(() => headLock(page)).toBe("soft");
    await lock.getByRole("radio", { name: "Défiger" }).click();
    await expect(lock.getByRole("status")).toHaveText("Lyres figées : 0 sur 1");
    expect(await headLock(page)).toBe("off");
  } finally {
    await asDesk(page, "motion.unfreeze");
    await asDesk(page, "group.delete", { id: "t26-lyres", force: true });
  }
  expect(errors).toEqual([]);
});

test("motion lock: « Ne pas bouger les lyres » keeps the look's move and holds the heads where they are", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const canvas = ((await api(page, "look.get", { id: "checker" })) as { canvas: string }).canvas;
  await asDesk(page, "group.put", { group: { id: "t26-move", name: "T26 move", members: { fixtures: ["spot"], looks: [], groups: [] } } });
  await asDesk(page, "look.put", { look: { id: "t26-cercle", name: "T26 cercle", canvas, technique: { kind: "plat", color: "#00ff00" }, move: { shape: "cercle", group: "t26-move", size: { pan: 0.2, tilt: 0.2 } } } });
  try {
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier T26 cercle" }).click();
    const editor = page.locator(".look-editor");
    await editor.getByTestId("look-no-move").check();
    await expect(editor.locator("p.hint", { hasText: "tient les lyres là où elles sont" })).toBeVisible();
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    const saved = (await api(page, "look.get", { id: "t26-cercle" })) as { move: { shape: string; enabled?: boolean; size: { pan: number } } };
    expect(saved.move).toMatchObject({ shape: "cercle", enabled: false, size: { pan: 0.2 } }); // nothing erased
    await expect(page.locator("tr", { hasText: "T26 cercle" })).toContainText("🔒 lyres immobiles");
    await asDesk(page, "look.go", { id: "t26-cercle" });
    // decision V3: the look holds the head at its layer (it does not go back to rest)
    await expect.poll(async () => ((await asDesk(page, "position.list")) as LockedHead[]).find((h) => h.id === "spot")?.motion?.pan.layer).toBe("look");
  } finally {
    await asDesk(page, "look.stop", { id: "t26-cercle" });
    await asDesk(page, "look.delete", { id: "t26-cercle", force: true });
    await asDesk(page, "group.delete", { id: "t26-move", force: true });
  }
  expect(errors).toEqual([]);
});

test("motion lock: a snapshot that carries a lock shows 🔒 on the Show page", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await asDesk(page, "motion.freeze");
  const shot = (await asDesk(page, "snapshot.save", { name: "T26 figé" })) as { id: string };
  await asDesk(page, "motion.unfreeze");
  try {
    await openPage(page, "Show");
    const row = page.locator(".snapshots tr", { hasText: "T26 figé" });
    await expect(row.getByTestId("snapshot-lock")).toHaveText("🔒 verrou");
    await expect(page.locator(".snapshots").getByTestId("snapshot-lock")).toHaveCount(1); // the others saved free carry none
  } finally {
    await asDesk(page, "snapshot.delete", { id: shot.id });
  }
  expect(errors).toEqual([]);
});

test("motion lock: the dashboard widget freezes like the bar; on a tablet and a phone the targets are 44 px", async ({ page, browser }) => {
  const errors = watchErrors(page);
  await login(page);
  const dash = ((await api(page, "dashboard.list")) as TestDashboard[])[0]!;
  const bottom = dash.widgets.reduce((m, w) => Math.max(m, w.y + w.h), 0);
  await api(page, "dashboard.put", { dashboard: { ...dash, widgets: [...dash.widgets, { id: "t26-lock", kind: "motion-lock", x: 0, y: bottom, w: 3, h: 1 }] } });
  try {
    await page.reload();
    const widget = page.getByTestId("motion-lock-widget");
    await widget.scrollIntoViewIfNeeded();
    await expect(widget.locator(".motion-lock-main")).toHaveText("Lyres libres");
    await widget.locator(".motion-lock-main").click();
    await expect(widget.locator(".motion-lock-main")).toHaveText("🔒 Figées");
    await expect(page.getByTestId("motion-lock-bar").locator(".motion-lock-main")).toHaveText("🔒 Figées");
    await page.screenshot({ path: "test-results/t26-lock-widget.png", fullPage: true });
    await asDesk(page, "motion.freeze", { level: "hard" });
    // a stage tablet (touch), then a phone: the bar's button and its chevron are finger-sized
    for (const [name, viewport] of [
      ["tablet", { width: 1180, height: 820 }],
      ["phone", { width: 390, height: 844 }],
    ] as const) {
      const ctx = await browser.newContext({ hasTouch: true, isMobile: name === "phone", viewport, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
      const touch = await ctx.newPage();
      const touchErrors = watchErrors(touch);
      await login(touch);
      const bar = touch.getByTestId("motion-lock-bar");
      await expect(bar.locator(".motion-lock-main")).toHaveText("🔒🔒 Figées — tout");
      for (const target of [bar.locator(".motion-lock-main"), bar.locator(".motion-lock-more")]) expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect((await bar.locator(".motion-lock-more").boundingBox())!.width).toBeGreaterThanOrEqual(44);
      expect(await touch.evaluate<boolean>("document.documentElement.scrollWidth <= window.innerWidth + 1")).toBe(true); // the header never widens the page
      await touch.screenshot({ path: `test-results/t26-lock-${name}.png` });
      await bar.locator(".motion-lock-more").tap();
      await expect(touch.getByRole("menu", { name: "Niveau du verrou des lyres" })).toBeVisible();
      await touch.screenshot({ path: `test-results/t26-lock-${name}-menu.png` });
      expect(touchErrors).toEqual([]);
      await ctx.close();
    }
  } finally {
    await asDesk(page, "motion.unfreeze");
    await api(page, "dashboard.put", { dashboard: dash });
  }
  expect(errors).toEqual([]);
});

// ---- « Figer les lyres », revue 1 du lot 4 (T26): confirmations, keyboard, group widget, Volunteer, English, edit mode

test("motion lock: a double click, or Enter held, never confirms unfreezing a hard lock (B1)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  const bar = page.getByTestId("motion-lock-bar");
  const main = bar.locator(".motion-lock-main");
  try {
    await asDesk(page, "motion.freeze", { level: "hard" });
    await expect(main).toHaveText("🔒🔒 Figées — tout");
    await main.dblclick();
    await page.waitForTimeout(300);
    expect(await headLock(page)).toBe("hard");
    await expect(main).toHaveText("Appuyer encore pour défiger");
    // armed, then a held Enter: its repeats press nothing
    await page.waitForTimeout(3200); // disarmed
    await main.focus();
    await page.keyboard.down("Enter"); // arms
    // past the confirmation delay: only the guard against a key's repeats keeps them from confirming
    await page.waitForTimeout(600);
    for (let i = 0; i < 8; i++) await page.keyboard.down("Enter"); // auto-repeat
    await page.keyboard.up("Enter");
    await page.waitForTimeout(300);
    expect(await headLock(page)).toBe("hard");
    // Enter held on the chevron: the menu opens on the level checked, never on « Libres »
    await page.waitForTimeout(3200);
    const chevron = bar.locator(".motion-lock-more");
    await chevron.focus();
    await page.keyboard.down("Enter");
    for (let i = 0; i < 8; i++) await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    const menu = page.getByRole("menu", { name: "Niveau du verrou des lyres" });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("menuitemradio", { name: /Tout figer/ })).toBeFocused();
    expect(await headLock(page)).toBe("hard");
    // the arrows, Home and End move the focus; Tab closes and gives it back to the chevron
    await page.keyboard.press("Home");
    await expect(menu.getByRole("menuitemradio", { name: /^Libres/ })).toBeFocused();
    await page.keyboard.press("End");
    await expect(menu.getByRole("menuitemradio", { name: /Tout figer/ })).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(menu.getByRole("menuitemradio", { name: /Figées \(le pad reste libre\)/ })).toBeFocused();
    // decision V2 + right label: from hard, « Figées » frees the pad, said so, and asks twice
    await page.keyboard.press("Enter");
    await expect(menu.getByRole("menuitemradio", { name: /Appuyer encore pour libérer le pad/ })).toBeVisible();
    await page.waitForTimeout(600);
    await page.keyboard.press("Enter");
    await expect(menu).toHaveCount(0);
    await expect(chevron).toBeFocused();
    await expect.poll(() => headLock(page)).toBe("soft");
    await chevron.click();
    await page.keyboard.press("Tab");
    await expect(menu).toHaveCount(0);
    await expect(chevron).toBeFocused();
  } finally {
    await asDesk(page, "motion.unfreeze");
  }
  expect(errors).toEqual([]);
});

test("motion lock: the desk's press with one head frozen hard alone freezes the others soft, then frees everything (decision W1)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await asDesk(page, "venue.fixture.put", { fixture: { id: "spot2", name: "Lyre 2", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 20 } });
  const bar = page.getByTestId("motion-lock-bar");
  const main = bar.locator(".motion-lock-main");
  try {
    await asDesk(page, "motion.freeze", { fixtures: ["spot2"], level: "hard" });
    await expect(main).toHaveText("Lyres libres· 1 en dur");
    await expect(main).toHaveAttribute("aria-pressed", "false");
    // a head is free: the press freezes soft at once, no second press, the hard head left as it is
    await main.click();
    await expect.poll(() => headLock(page)).toBe("soft");
    expect(await headLock(page, "spot2")).toBe("hard");
    await expect(bar.locator("button.armed")).toHaveCount(0);
    await expect(main).toHaveText("🔒 Figées· 1 en dur");
    await expect(main).toHaveAttribute("aria-pressed", "true");
    // every head frozen: the press frees everything, asked twice since one is hard
    await page.waitForTimeout(600);
    await main.click();
    await expect(main).toHaveText("Appuyer encore pour défiger");
    await page.waitForTimeout(600);
    await main.click();
    await expect.poll(() => headLock(page)).toBe("off");
    expect(await headLock(page, "spot2")).toBe("off");
    // every head frozen on its own (one soft, one hard), the global lock off: shown frozen, « Figées » checked
    await asDesk(page, "motion.freeze", { fixtures: ["spot"] });
    await asDesk(page, "motion.freeze", { fixtures: ["spot2"], level: "hard" });
    await expect(main).toHaveText("🔒 Figées· 1 en dur");
    await expect(main).toHaveAttribute("aria-pressed", "true");
    await bar.getByRole("button", { name: "Niveau du verrou des lyres" }).click();
    const menu = page.getByRole("menu", { name: "Niveau du verrou des lyres" });
    await expect(menu.locator('[aria-checked="true"]')).toHaveAttribute("data-level", "soft");
    await page.keyboard.press("Escape");
  } finally {
    await asDesk(page, "motion.unfreeze");
    await asDesk(page, "venue.fixture.delete", { id: "spot2", force: true });
  }
  expect(errors).toEqual([]);
});

test("motion lock: a volunteer with one head frozen hard alone freezes the rest soft (decision V2); the message is seen", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page, "5678");
  await asDesk(page, "venue.fixture.put", { fixture: { id: "spot2", name: "Lyre 2", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 20 } });
  const main = page.getByTestId("motion-lock-bar").locator(".motion-lock-main");
  try {
    await asDesk(page, "motion.freeze", { fixtures: ["spot2"], level: "hard" });
    await expect(main).toHaveText("Lyres libres· 1 en dur");
    await main.click();
    await expect.poll(() => headLock(page)).toBe("soft");
    expect(await headLock(page, "spot2")).toBe("hard");
    await expect(main).toHaveText("🔒 Figées· 1 en dur");
    // everything frozen: a press would unfreeze, which a volunteer may not — said in a toast seen over the Live
    await main.dispatchEvent("click");
    const toast = page.getByTestId("lock-toast");
    await expect(toast).toBeVisible();
    const box = (await toast.boundingBox())!;
    const header = (await page.locator("header.top").boundingBox())!;
    expect(box.y).toBeGreaterThan(header.y + header.height); // never over the header (sign out)
    expect(box.y + box.height).toBeLessThanOrEqual(900);
    const hit = await page.evaluate<boolean>(`(() => { const r = document.querySelector('[data-testid="lock-toast"]').getBoundingClientRect(); const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return Boolean(e?.closest('[data-testid="lock-toast"]')); })()`);
    expect(hit).toBe(true); // on top of everything
    await page.screenshot({ path: "test-results/t26-lock-toast-desktop.png" });
    // the Live re-renders every 250 ms: the message still goes after its 4 s, and the status region stays, empty (R2)
    await page.waitForTimeout(4500);
    await expect(toast).toHaveCount(0);
    await expect(page.locator(".lock-toast-host[role=status]")).toHaveCount(1);
    // a second message replaces the first, never stacked
    await main.dispatchEvent("click");
    await main.dispatchEvent("click");
    await expect(toast).toHaveCount(1);
  } finally {
    await asDesk(page, "motion.unfreeze");
    await asDesk(page, "venue.fixture.delete", { id: "spot2", force: true });
  }
  expect(errors).toEqual([]);
});

test("motion lock: a group widget under the global lock says so visibly; in edit mode the widget still drags (I6)", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await asDesk(page, "group.put", { group: { id: "t26-pair", name: "T26 paire", members: { fixtures: ["spot"], looks: [], groups: [] } } });
  const dash = ((await api(page, "dashboard.list")) as TestDashboard[])[0]!;
  const bottom = dash.widgets.reduce((m, w) => Math.max(m, w.y + w.h), 0);
  await api(page, "dashboard.put", { dashboard: { ...dash, widgets: [...dash.widgets, { id: "t26-glock", kind: "motion-lock", x: 0, y: bottom, w: 3, h: 1, target: "t26-pair" }] } });
  try {
    await asDesk(page, "motion.freeze");
    await page.reload();
    const widget = page.getByTestId("motion-lock-widget");
    await widget.scrollIntoViewIfNeeded();
    await expect(widget.locator(".motion-lock-main")).toContainText("🔒 Figées");
    // « Défiger » of the group's own lock changes nothing: the global lock holds it, said in a toast that is not clipped
    await widget.locator(".motion-lock-main").click();
    const toast = page.getByTestId("lock-toast");
    await expect(toast).toHaveText("T26 paire : encore figée par le verrou de toutes les lyres (barre du haut)");
    await expect(toast).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: "test-results/t26-lock-group-widget.png" });
    // edit mode: the widget is not a disabled button, a drag moves it
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    const cell = page.locator(".dgrid.fine.editing > .cell", { has: page.getByTestId("motion-lock-widget") });
    await cell.scrollIntoViewIfNeeded();
    const before = await cell.getAttribute("style");
    const c = (await cell.locator(".motion-lock-main").boundingBox())!;
    await page.mouse.move(c.x + c.width / 2, c.y + c.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) await page.mouse.move(c.x + c.width / 2 + i * 20, c.y + c.height / 2);
    await page.mouse.up();
    await expect.poll(() => cell.getAttribute("style")).not.toBe(before);
    expect(await headLock(page)).toBe("soft"); // the drag pressed nothing
    await leaveEdit(page);
  } finally {
    await asDesk(page, "motion.unfreeze");
    await api(page, "dashboard.put", { dashboard: dash });
    await asDesk(page, "group.delete", { id: "t26-pair", force: true });
  }
  expect(errors).toEqual([]);
});

test("motion lock: the group editor shows the real state under the global lock (U3) and the English interface", async ({ page }) => {
  const errors = watchErrors(page);
  await login(page);
  await asDesk(page, "group.put", { group: { id: "t26-lyres", name: "T26 lyres", members: { fixtures: ["spot"], looks: [], groups: [] } } });
  try {
    await asDesk(page, "motion.freeze");
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier T26 lyres" }).click();
    const lock = page.locator(".group-editor").getByTestId("group-lock");
    await expect(lock.getByRole("radio", { name: "🔒 Figer les lyres de ce groupe" })).toHaveAttribute("aria-checked", "true");
    await expect(lock.getByRole("status")).toContainText("figées par le verrou de toutes les lyres");
    await page.locator(".group-editor").getByRole("button", { name: "Fermer" }).click();
    await page.locator("header select").selectOption("en");
    await expect(page.locator("header.top .role")).toHaveText("Stage manager"); // the built-in role's name, translated
    const bar = page.getByTestId("motion-lock-bar");
    await expect(bar.locator(".motion-lock-main")).toHaveText("🔒 Frozen");
    await bar.getByRole("button", { name: "Moving head lock level" }).click();
    await expect(page.getByRole("menu", { name: "Moving head lock level" }).getByRole("menuitemradio", { name: /Freeze all \(pad included\)/ })).toBeVisible();
    await page.keyboard.press("Escape");
  } finally {
    await asDesk(page, "motion.unfreeze");
    await asDesk(page, "group.delete", { id: "t26-lyres", force: true });
  }
  expect(errors).toEqual([]);
});

// ---- 3D target (T24, lot 4): the target pad widget, the venue's « Cibles » section, the plan, the look editor's « Cible »

type ListedTarget = { id: string; point: { x: number; y: number; z: number }; engaged: boolean; engagedAt?: number; bounds?: { min: { z: number }; max: { z: number } } };
const listedTarget = async (page: Page, id: string) => ((await asDesk(page, "target.list")) as ListedTarget[]).find((x) => x.id === id);
const T24_BOUNDS = { min: { x: -4, y: 0, z: 0 }, max: { x: 4, y: 6, z: 4 } };

/** The moving head placed on the stage (the UI server patches it unplaced), a target on it, and its pad at the bottom of the Live. */
async function withTargetPad(page: Page, body: (pad: Locator) => Promise<void>): Promise<void> {
  const spot = ((await asDesk(page, "venue.fixture.list")) as { id: string }[]).find((f) => f.id === "spot")!;
  await asDesk(page, "venue.fixture.put", { fixture: { ...spot, position: { x: 0, y: 1, z: 5 }, mount: "hung" } });
  await asDesk(page, "target.put", { target: { id: "t24", name: "Cible test", fixtures: ["spot"], bounds: T24_BOUNDS, point: { x: 0, y: 3, z: 1 } } });
  const dash = ((await api(page, "dashboard.list")) as TestDashboard[])[0]!;
  const bottom = dash.widgets.reduce((m, w) => Math.max(m, w.y + w.h), 0);
  await api(page, "dashboard.put", { dashboard: { ...dash, widgets: [...dash.widgets, { id: "t24-pad", kind: "target", target: "t24", x: 0, y: bottom, w: 6, h: 6 }] } });
  try {
    await page.reload();
    const pad = page.getByTestId("target-pad");
    await pad.scrollIntoViewIfNeeded();
    await body(pad);
  } finally {
    await asDesk(page, "motion.unfreeze");
    await asDesk(page, "position.home", {});
    await api(page, "dashboard.put", { dashboard: dash });
    await asDesk(page, "target.delete", { id: "t24", force: true });
    await asDesk(page, "venue.fixture.put", { fixture: spot });
  }
}

/** Keep the native press and release, but sample the drag in the page: round trips to a
 * loaded Playwright driver can otherwise space every pointer event more than 40 ms apart. */
async function dragAcrossPad(page: Page, pad: Locator, from: number, to: number, steps: number, finalX = to): Promise<void> {
  const box = (await pad.boundingBox())!;
  const end = box.x + box.width * to;
  const y = box.y + box.height / 2;
  const drag = await pad.evaluateHandle((el) => ({
    el, down: new Promise<PointerEvent>((resolve) => {
      el.addEventListener("pointerdown", (event) => resolve(event as PointerEvent), { once: true });
    }),
  }));
  await page.mouse.move(box.x + box.width * from, y);
  await page.mouse.down();
  await drag.evaluate(async ({ el, down }, args) => {
    const press = await down;
    for (let i = 1; i < args.steps; i++) {
      await new Promise<void>((next) => window.setTimeout(next, 5));
      el.dispatchEvent(new PointerEvent("pointermove", {
        bubbles: true, buttons: 1, pointerId: press.pointerId, pointerType: press.pointerType,
        clientX: press.clientX + (args.end - press.clientX) * i / args.steps, clientY: press.clientY,
      }));
    }
  }, { end, steps });
  await page.mouse.move(box.x + box.width * finalX, y);
  await page.mouse.up();
}

/** Observe the browser's request start time once its response is available. The test driver's
 * receipt time can bunch events together or spread them apart when Chromium is busy. */
function padWrites(page: Page, command: "position.set" | "target.set") {
  const writes: { at: number; body: { id?: string; x?: number; pan?: number } }[] = [];
  page.on("response", (response) => {
    if (!response.url().endsWith("/commands/" + command)) return;
    const request = response.request();
    writes.push({ at: request.timing().startTime, body: request.postDataJSON() as (typeof writes)[number]["body"] });
  });
  return writes;
}

function expectPadRate(writes: readonly { at: number }[]): void {
  expect(writes.length).toBeGreaterThan(1);
  for (let i = 1; i < writes.length; i++) expect(writes[i].at - writes[i - 1].at).toBeGreaterThanOrEqual(35);
  // The production interval is 40 ms. Allow 5 ms of network timing variance across the whole drag.
  expect(writes.at(-1)!.at - writes[0].at + 5).toBeGreaterThanOrEqual((writes.length - 1) * 40);
}

test("target pad: a drag moves the reticle at 25 writes a second at most, the keys and the Z fader move it too", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  await withTargetPad(page, async (pad) => {
    const plan = pad.getByRole("slider", { name: "Cible test, vue de dessus" });
    await expect(plan).toHaveAttribute("aria-valuetext", "x 0 · y 3 · z 1 m");
    await expect(pad.getByTestId("target-status")).toHaveText("Non engagée · 1 lyre");
    const writes = padWrites(page, "target.set");
    const reticle = pad.getByTestId("target-reticle");
    const before = (await reticle.boundingBox())!;
    await dragAcrossPad(page, plan, 0.5, 0.3, 12, 0.01); // only the final sample reaches the target's left bound
    const x = T24_BOUNDS.min.x;
    await expect.poll(() => writes.at(-1)?.body).toMatchObject({ id: "t24", x });
    await expect.poll(async () => (await listedTarget(page, "t24"))!.point.x).toBe(x);
    expect((await reticle.boundingBox())!.x).toBeLessThan(before.x - 20);
    expectPadRate(writes);
    // the keys: 10 cm, Shift 1 m; Page up / down: the height, 1 m (as on the Z fader)
    await plan.focus();
    await page.keyboard.press("ArrowRight");
    await expect.poll(async () => (await listedTarget(page, "t24"))!.point.x).toBeCloseTo(x + 0.1, 5);
    await page.keyboard.press("Shift+ArrowUp");
    await expect.poll(async () => (await listedTarget(page, "t24"))!.point.y).toBeCloseTo(4, 5);
    await page.keyboard.press("PageUp");
    await expect.poll(async () => (await listedTarget(page, "t24"))!.point.z).toBeCloseTo(2, 5);
    // the Z fader, in metres across the bounds: its top is the highest point (4 m)
    const track = pad.locator(".target-z .track");
    const t = (await track.boundingBox())!;
    await page.mouse.click(t.x + t.width / 2, t.y + 1);
    await expect.poll(async () => (await listedTarget(page, "t24"))!.point.z).toBe(4);
    await expect(pad.getByRole("slider", { name: "Hauteur de Cible test" })).toHaveAttribute("aria-valuetext", "4 m");
    await expect(pad.locator(".tp-height")).toHaveText("Z 4 m");
    await page.screenshot({ path: "test-results/t24-pad-desktop.png" });
  });
  expect(errors).toEqual([]);
});

test("target pad: « Engager » follows, a second press puts it back on top, the line says who follows, holds or is taken by hand", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  await withTargetPad(page, async (pad) => {
    const engage = pad.getByTestId("target-engage");
    const status = pad.getByTestId("target-status");
    await expect(engage).toHaveAttribute("aria-pressed", "false");
    await expect(pad.getByTestId("target-disengage")).toHaveAttribute("aria-disabled", "true");
    await engage.click();
    await expect(engage).toHaveAttribute("aria-pressed", "true");
    await expect(status).toHaveText("1 lyre suit");
    const first = (await listedTarget(page, "t24"))!.engagedAt!;
    // decision T-a: pressed again, engaged again on top (a new order), never disengaged
    await page.waitForTimeout(20);
    await engage.click();
    await expect.poll(async () => (await listedTarget(page, "t24"))!.engagedAt!).toBeGreaterThan(first);
    await expect(engage).toHaveAttribute("aria-pressed", "true");
    // taken back by hand at the XY pad: said by name
    await asDesk(page, "position.set", { fixtures: ["spot"], pan: 0.4, tilt: 0.6 });
    await expect(status).toHaveText("1 reprise à la main : Lyre");
    await asDesk(page, "position.releaseTop", { fixtures: ["spot"] });
    await expect(status).toHaveText("1 lyre suit");
    // the point in a closed no-aim zone: held where it is, with the reason
    await asDesk(page, "stage.zone.put", { zone: { id: "t24-pupitre", name: "Pupitre test", type: "floor", polygon: [[-1, 2], [1, 2], [1, 4], [-1, 4]], noAim: true } });
    try {
      await expect(status).toHaveText("1 tenue, vers une zone interdite (« Pupitre test ») : Lyre");
      await expect(pad.locator('.tp-head[data-state="held"] .tp-head-mark')).toHaveText("!");
      await page.screenshot({ path: "test-results/t24-pad-held.png" });
    } finally {
      await asDesk(page, "stage.zone.delete", { id: "t24-pupitre" });
    }
    await expect(status).toHaveText("1 lyre suit");
    await pad.getByTestId("target-disengage").click();
    await expect(engage).toHaveAttribute("aria-pressed", "false");
    await expect(status).toHaveText("Non engagée · 1 lyre");
  });
  expect(errors).toEqual([]);
});

test("target pad: under a hard lock the target still moves, the frozen head is listed (decision T-b)", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  await withTargetPad(page, async (pad) => {
    await pad.getByTestId("target-engage").click();
    await expect(pad.getByTestId("target-status")).toHaveText("1 lyre suit");
    await asDesk(page, "motion.freeze", { fixtures: ["spot"], level: "hard" });
    await expect(pad.getByTestId("target-status")).toHaveText("🔒🔒 1 figée par le verrou : Lyre");
    const plan = pad.getByRole("slider", { name: "Cible test, vue de dessus" });
    await plan.focus();
    await page.keyboard.press("Shift+ArrowRight");
    await expect.poll(async () => (await listedTarget(page, "t24"))!.point.x).toBe(1);
    await expect(pad.getByTestId("target-status")).toHaveText("🔒🔒 1 figée par le verrou : Lyre");
  });
  expect(errors).toEqual([]);
});

test("target pad: the widget's menu chooses its target; on a touch tablet and a phone its controls are 44 px", async ({ page, browser }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  // its own bounds and point: without them they are drawn from the stage (zones another test may leave behind), and the
  // tap at 85 % of the pad's width may not land east of x = 0.5
  await asDesk(page, "target.put", { target: { id: "t24-autre", name: "Autre cible", fixtures: ["spot"], bounds: T24_BOUNDS, point: { x: 0, y: 3, z: 1 } } });
  try {
    await withTargetPad(page, async (pad) => {
      await pad.locator(".target-pad-heading").click({ button: "right" });
      const menu = page.getByRole("dialog", { name: "Réglages du widget" });
      await menu.getByRole("combobox").first().selectOption("t24-autre");
      await expect(pad.locator(".target-pad-heading strong")).toHaveText("Autre cible");
      await page.keyboard.press("Escape");
      for (const [name, viewport] of [
        ["tablet", { width: 1180, height: 820 }],
        ["phone", { width: 390, height: 844 }],
      ] as const) {
        const ctx = await browser.newContext({ hasTouch: true, isMobile: name === "phone", viewport, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
        const touch = await ctx.newPage();
        const touchErrors = watchErrors(touch);
        await login(touch);
        const other = touch.getByTestId("target-pad");
        await other.scrollIntoViewIfNeeded();
        for (const control of [other.getByTestId("target-engage"), other.getByTestId("target-disengage")]) expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        expect((await other.locator(".target-z .track").boundingBox())!.width).toBeGreaterThanOrEqual(44);
        expect(await other.locator(".target-pad-plan").evaluate((el) => (globalThis as unknown as { getComputedStyle(e: unknown): { touchAction: string } }).getComputedStyle(el).touchAction)).toBe("none");
        expect(await touch.evaluate<boolean>("document.documentElement.scrollWidth <= window.innerWidth + 1")).toBe(true);
        // a finger moves the point: a tap, then a drag (the page does not scroll under it)
        const box = (await other.locator(".target-pad-plan").boundingBox())!;
        await touch.touchscreen.tap(box.x + box.width * 0.85, box.y + box.height * 0.5);
        await expect.poll(async () => (await listedTarget(touch, "t24-autre"))!.point.x).toBeGreaterThan(0.5);
        const cdp = await ctx.newCDPSession(touch);
        const scrollBefore = await touch.evaluate<number>("window.scrollY");
        const from = { x: Math.round(box.x + box.width * 0.8), y: Math.round(box.y + box.height * 0.5) };
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
        for (let i = 1; i <= 8; i++) await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x - Math.round((i * box.width * 0.6) / 8), y: from.y }] });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await expect.poll(async () => (await listedTarget(touch, "t24-autre"))!.point.x).toBeLessThan(-0.5);
        expect(await touch.evaluate<number>("window.scrollY")).toBe(scrollBefore);
        // the words keep their size: 12 px for the line and the position, 14 px for the name
        const size = (l: Locator) => l.evaluate((el) => parseFloat((globalThis as unknown as { getComputedStyle(e: unknown): { fontSize: string } }).getComputedStyle(el).fontSize));
        expect(await size(other.getByTestId("target-status"))).toBeGreaterThanOrEqual(12);
        expect(await size(other.locator(".target-pad-where"))).toBeGreaterThanOrEqual(12);
        expect(await size(other.locator(".target-pad-heading strong"))).toBeGreaterThanOrEqual(14);
        await touch.screenshot({ path: `test-results/t24-pad-${name}.png` });
        expect(touchErrors).toEqual([]);
        await ctx.close();
      }
    });
  } finally {
    await asDesk(page, "target.delete", { id: "t24-autre", force: true });
  }
  expect(errors).toEqual([]);
});

test("venue: « Cibles » creates, edits and deletes a target (asking when a look follows it); the plan draws it with its height", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const canvas = ((await api(page, "look.get", { id: "checker" })) as { canvas: string }).canvas;
  await openPage(page, "Lieu");
  const section = page.locator("#venue-targets");
  let id = "";
  try {
    await section.scrollIntoViewIfNeeded();
    await section.getByRole("button", { name: "+ Nouvelle cible" }).click();
    const form = section.getByRole("form", { name: "Nouvelle cible" });
    await form.getByLabel("Nom").fill("Chanteur test");
    await form.getByRole("checkbox", { name: "Lyre" }).check();
    // its own bounds, unticked: they start from the stage volume really used (the server's), not a made-up box
    const volume = (await asDesk(page, "target.volume")) as { min: Record<string, number>; max: Record<string, number> };
    await form.getByRole("checkbox", { name: "Volume de la scène" }).uncheck();
    await expect(form.getByRole("textbox", { name: "X max (m)" })).toHaveValue(String(volume.max.x));
    await expect(form.getByRole("textbox", { name: "Z max (m)" })).toHaveValue(String(volume.max.z));
    await expect(form.getByText("Sans bornes propres", { exact: false })).toHaveCount(0);
    // a bound that is not a number, or a minimum above its maximum: said at the field, which is marked invalid
    const xMin = form.getByRole("textbox", { name: "X min (m)" });
    const xMax = form.getByRole("textbox", { name: "X max (m)" });
    // where X max stands from X min (the page may scroll to the field in error)
    const gapOf = async () => {
      const [a, b] = [(await xMin.boundingBox())!, (await xMax.boundingBox())!];
      return { dx: b.x - a.x, dy: b.y - a.y };
    };
    const before = await gapOf();
    await xMin.fill("abc");
    await form.getByRole("button", { name: "Enregistrer" }).click();
    await expect(xMin).toHaveAttribute("aria-invalid", "true");
    await expect(form.locator(".target-bounds .error")).toHaveText("Un nombre en mètres");
    // the error under X min never moves X max
    expect(await gapOf()).toEqual(before);
    await expect(xMin).toBeFocused();
    await xMin.fill("99");
    await expect(form.locator(".target-bounds .error")).toHaveText("Au-dessus de son maximum");
    await form.screenshot({ path: "test-results/t24-venue-bounds-invalid.png" });
    await form.getByRole("checkbox", { name: "Volume de la scène" }).check();
    await form.getByRole("button", { name: "Enregistrer" }).click();
    await expect(form).toHaveCount(0);
    // the new target's form gone, « + Nouvelle cible » (what opened it) has the focus back
    await expect(section.getByRole("button", { name: "+ Nouvelle cible" })).toBeFocused();
    const row = section.locator(".target-row", { hasText: "Chanteur test" });
    await expect(row).toContainText("1 lyre");
    id = (await row.getAttribute("data-target"))!;
    expect((await asDesk(page, "target.list")) as { id: string; fixtures: string[] }[]).toContainEqual(expect.objectContaining({ id, fixtures: ["spot"] }));
    // on the plan: a reticle, named with its height
    const onPlan = page.locator("#venue-stage svg").locator(`[data-target="${id}"]`);
    await expect(onPlan).toHaveAttribute("aria-label", "Cible Chanteur test, à 1,5 m de haut");
    await expect(onPlan.locator(".plan-target-label")).toHaveText("Chanteur test · 1,5 m");
    // a target outside the zones widens the plan (D2): its reticle stays inside the drawing, from above and from the front
    await asDesk(page, "target.put", { target: { id: "t24-loin", name: "Loin", fixtures: ["spot"], bounds: { min: { x: -14, y: -2, z: 0 }, max: { x: 14, y: 14, z: 7 } }, point: { x: 12, y: 12, z: 6 } } });
    const far = page.locator("#venue-stage svg").locator('[data-target="t24-loin"] .plan-target');
    const plan = page.locator("#venue-stage svg:has([data-target])");
    for (const view of ["Dessus", "Face"]) {
      await page.locator("#venue-stage").getByRole("button", { name: view, exact: true }).click();
      await expect(far).toHaveCount(1);
      const [r, b] = [(await far.boundingBox())!, (await plan.boundingBox())!];
      expect(r.x).toBeGreaterThanOrEqual(b.x - 0.5);
      expect(r.y).toBeGreaterThanOrEqual(b.y - 0.5);
      expect(r.x + r.width).toBeLessThanOrEqual(b.x + b.width + 0.5);
      expect(r.y + r.height).toBeLessThanOrEqual(b.y + b.height + 0.5);
    }
    await page.locator("#venue-stage").getByRole("button", { name: "Dessus", exact: true }).click();
    await asDesk(page, "target.delete", { id: "t24-loin", force: true });
    // its own bounds: the stage volume unticked, Z up to 3 m
    await row.getByRole("button", { name: "Modifier la cible Chanteur test" }).click();
    const edit = section.locator("form.target-form");
    await edit.getByRole("checkbox", { name: "Volume de la scène" }).uncheck();
    await edit.getByRole("textbox", { name: "Z max (m)" }).fill("3");
    await edit.getByRole("button", { name: "Enregistrer" }).click();
    await expect(edit).toHaveCount(0);
    await expect.poll(async () => (await listedTarget(page, id))?.bounds?.max.z).toBe(3);
    await page.locator("#venue-stage").screenshot({ path: "test-results/t24-venue-plan.png" });
    await section.screenshot({ path: "test-results/t24-venue-targets.png" });
    // followed by a look: the question says so, and the delete is forced on yes
    await asDesk(page, "look.put", { look: { id: "t24-suit", name: "T24 suit", canvas, technique: { kind: "plat", color: "#00ff00" }, move: { shape: "fixe", at: { target: id } } } });
    let asked = "";
    onceDialog(page, (d) => {
      asked = d.message();
      void d.accept();
    });
    await row.getByRole("button", { name: "Supprimer Chanteur test" }).click();
    await expect(section.locator(".target-row", { hasText: "Chanteur test" })).toHaveCount(0);
    expect(asked).toContain("T24 suit");
    expect(await listedTarget(page, id)).toBeUndefined();
  } finally {
    await asDesk(page, "look.delete", { id: "t24-suit", force: true });
    if (id) await asDesk(page, "target.delete", { id, force: true });
  }
  expect(errors).toEqual([]);
});

test("look editor: the « Cible » centre of the shape picks a target and writes move.at.target", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const canvas = ((await api(page, "look.get", { id: "checker" })) as { canvas: string }).canvas;
  await asDesk(page, "target.put", { target: { id: "t24-look", name: "Cible du look", fixtures: ["spot"] } });
  await asDesk(page, "look.put", { look: { id: "t24-cercle", name: "T24 cercle", canvas, technique: { kind: "plat", color: "#00ff00" }, move: { shape: "cercle", size: { pan: 0.1, tilt: 0.1 } } } });
  try {
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier T24 cercle" }).click();
    const editor = page.locator(".look-editor");
    await expect(editor.getByTestId("move-aim-center")).toHaveAttribute("aria-checked", "true");
    await editor.getByTestId("move-aim-target").click();
    await expect(editor.getByTestId("move-aim-target")).toHaveAttribute("aria-checked", "true");
    await expect(editor.getByText("Centre pan", { exact: true })).toHaveCount(0);
    // the only target: picked at once, said « choisie » (not « en cours »: a look's target is a choice, not a mode)
    await expect(editor.getByRole("button", { name: /Cible du look/ })).toHaveAttribute("aria-current", "true");
    await expect(editor.getByRole("button", { name: /Cible du look/ })).toContainText("· choisie");
    await editor.getByRole("region", { name: "Cible suivie" }).getByRole("button", { name: /Cible du look/ }).click();
    await page.screenshot({ path: "test-results/t24-look-target.png" });
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect(((await api(page, "look.get", { id: "t24-cercle" })) as { move: { at?: { target: string } } }).move.at).toEqual({ target: "t24-look" });
    // back to the pan/tilt centre: the target is no longer followed
    await page.getByRole("button", { name: "Modifier T24 cercle" }).click();
    await expect(editor.getByTestId("move-aim-target")).toHaveAttribute("aria-checked", "true");
    await editor.getByTestId("move-aim-center").click();
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect(((await api(page, "look.get", { id: "t24-cercle" })) as { move: { at?: unknown } }).move.at).toBeUndefined();
  } finally {
    await asDesk(page, "look.delete", { id: "t24-cercle", force: true });
    await asDesk(page, "target.delete", { id: "t24-look", force: true });
  }
  expect(errors).toEqual([]);
});

test("target pad: without commands:position it is drawn and sends nothing; while arranging, its presses are the grid's", async ({ page, browser }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  await withTargetPad(page, async (pad) => {
    // arranging: « Engager » engages nothing, the widget is selected and can be dragged (nothing disabled)
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    const engage = pad.getByTestId("target-engage");
    await expect(engage).not.toHaveAttribute("disabled");
    await expect(engage).toHaveAttribute("aria-disabled", "true");
    await engage.click({ force: true });
    await expect(page.locator('.dgrid .cell[data-widget="t24-pad"]')).toHaveClass(/selected/);
    expect((await listedTarget(page, "t24"))!.engaged).toBe(false);
    await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
    // read only (no commands:position): drawn, nothing sent
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
    const reader = await ctx.newPage();
    const readerErrors = watchErrors(reader);
    const sent: string[] = [];
    reader.on("request", (r) => {
      if (/\/commands\/target\.(set|engage)$/.test(r.url())) sent.push(r.url());
    });
    await login(reader, "1357");
    const other = reader.getByTestId("target-pad");
    await other.scrollIntoViewIfNeeded();
    const plan = other.getByRole("slider", { name: "Cible test, vue de dessus" });
    await expect(plan).toHaveAttribute("aria-disabled", "true");
    const box = (await plan.boundingBox())!;
    await reader.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.5);
    await other.getByTestId("target-engage").click({ force: true });
    await reader.waitForTimeout(300);
    expect(sent).toEqual([]);
    expect((await listedTarget(page, "t24"))!).toMatchObject({ engaged: false, point: { x: 0, y: 3, z: 1 } });
    await expect(other.getByTestId("target-reticle")).toBeVisible();
    expect(readerErrors).toEqual([]);
    await ctx.close();
  });
  expect(errors).toEqual([]);
});

test("target pad: a write still on the wire when the widget changes target goes to the target it was made for", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  await asDesk(page, "target.put", { target: { id: "t24-b", name: "Cible B", fixtures: ["spot"], bounds: T24_BOUNDS, point: { x: 0, y: 3, z: 1 } } });
  try {
    await withTargetPad(page, async (pad) => {
      const bodies: { id: string; at: number }[] = [];
      // a slow link: each target.set takes 1.5 s, so the last point of the drag is still pending when the target changes
      await page.route("**/commands/target.set", async (route) => {
        bodies.push({ ...(route.request().postDataJSON() as { id: string }), at: Date.now() });
        await new Promise((r) => setTimeout(r, 1500));
        await route.continue();
      });
      const plan = pad.getByRole("slider", { name: "Cible test, vue de dessus" });
      const box = (await plan.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      for (let i = 1; i <= 6; i++) await page.mouse.move(box.x + box.width / 2 + i * (box.width / 30), box.y + box.height / 2);
      await page.mouse.up();
      // the widget now shows target B
      await pad.locator(".target-pad-heading").click({ button: "right" });
      await page.getByRole("dialog", { name: "Réglages du widget" }).getByRole("combobox").first().selectOption("t24-b");
      await expect(pad.locator(".target-pad-heading strong")).toHaveText("Cible B");
      const changedAt = Date.now();
      await page.keyboard.press("Escape");
      await expect.poll(async () => (await listedTarget(page, "t24"))!.point.x, { timeout: 10000 }).toBeGreaterThan(0.5);
      await page.waitForTimeout(1700);
      // not vacuous: a write of the old target left after the widget showed B, and still went to the old target
      expect(bodies.some((b) => b.id === "t24" && b.at > changedAt)).toBe(true);
      expect(bodies.map((b) => b.id)).not.toContain("t24-b");
      expect((await listedTarget(page, "t24-b"))!.point).toEqual({ x: 0, y: 3, z: 1 });
      await page.unroute("**/commands/target.set");
    });
  } finally {
    await asDesk(page, "target.delete", { id: "t24-b", force: true });
  }
  expect(errors).toEqual([]);
});

test("look editor: « Cible » with no target picked refuses to save and takes the focus to the list; the last pick comes back", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const canvas = ((await api(page, "look.get", { id: "checker" })) as { canvas: string }).canvas;
  await asDesk(page, "target.put", { target: { id: "t24-un", name: "Cible un", fixtures: ["spot"] } });
  await asDesk(page, "target.put", { target: { id: "t24-deux", name: "Cible deux", fixtures: ["spot"] } });
  await asDesk(page, "look.put", { look: { id: "t24-fixe", name: "T24 fixe", canvas, technique: { kind: "plat", color: "#00ff00" }, move: { shape: "fixe" } } });
  try {
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier T24 fixe" }).click();
    const editor = page.locator(".look-editor");
    await editor.getByTestId("move-aim-target").click();
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor.locator(".error", { hasText: "Choisir la cible suivie" })).toBeVisible();
    await expect(editor.locator(".move-aim-target :focus")).toHaveCount(1);
    expect(((await api(page, "look.get", { id: "t24-fixe" })) as { move: { at?: unknown } }).move.at).toBeUndefined();
    // picked, then Position, then Cible again: the same target, without picking it again
    await editor.getByRole("region", { name: "Cible suivie" }).getByRole("button", { name: /Cible deux/ }).click();
    await editor.getByTestId("move-aim-center").click();
    await editor.getByTestId("move-aim-target").click();
    await expect(editor.getByRole("button", { name: /Cible deux/ })).toHaveAttribute("aria-current", "true");
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect(((await api(page, "look.get", { id: "t24-fixe" })) as { move: { at?: unknown } }).move.at).toEqual({ target: "t24-deux" });
    // « Cible », then no movement at all: nothing to aim, the look saves without one
    await page.getByRole("button", { name: "Modifier T24 fixe" }).click();
    await expect(editor.getByTestId("move-aim-target")).toHaveAttribute("aria-checked", "true");
    await editor.getByRole("checkbox", { name: "Mouvement (lyres)" }).uncheck();
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect(((await api(page, "look.get", { id: "t24-fixe" })) as { move?: unknown }).move).toBeUndefined();
  } finally {
    await asDesk(page, "look.delete", { id: "t24-fixe", force: true });
    await asDesk(page, "target.delete", { id: "t24-un", force: true });
    await asDesk(page, "target.delete", { id: "t24-deux", force: true });
  }
  expect(errors).toEqual([]);
});

test("XY pad: a drag writes at most 25 times a second, the last point last (useThrottledSend)", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const pad = page.locator(".xy .pad").first();
  await expect(pad).toBeVisible();
  const writes = padWrites(page, "position.set");
  try {
    await dragAcrossPad(page, pad, 0.2, 0.8, 15);
    await expect(page.locator(".xy-position").first()).toHaveText("80 / 50");
    await expect.poll(() => writes.at(-1)?.body.pan).toBeCloseTo(0.8, 2);
    expectPadRate(writes);
    await page.getByRole("button", { name: "Rendre la main", exact: true }).first().click();
  } finally {
    await asDesk(page, "position.release", { fixtures: ["spot"] });
  }
  expect(errors).toEqual([]);
});

test("target pad: in English the line says why a head holds in English (the server's reason as data)", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  await withTargetPad(page, async (pad) => {
    await asDesk(page, "position.release", { fixtures: ["spot"] }); // manual ownership takes precedence over a target
    await asDesk(page, "target.engage", { id: "t24", on: true });
    await expect(pad.getByTestId("target-status")).toHaveText("1 lyre suit");
    await asDesk(page, "stage.zone.put", { zone: { id: "t24-desk", name: "Desk test", type: "floor", polygon: [[-1, 2], [1, 2], [1, 4], [-1, 4]], noAim: true } });
    try {
      await page.evaluate(() => localStorage.setItem("lang", "en"));
      await page.reload();
      await pad.scrollIntoViewIfNeeded();
      await expect(pad.getByTestId("target-status")).toHaveText("1 held, towards a no-aim zone (“Desk test”): Lyre");
      await page.screenshot({ path: "test-results/t24-pad-held-en.png" });
    } finally {
      await page.evaluate(() => localStorage.removeItem("lang"));
      await asDesk(page, "stage.zone.delete", { id: "t24-desk" });
    }
  });
  expect(errors).toEqual([]);
});

/** T32: the venue's only moving head placed on the stage (a point can be aimed at), put back by `done`. */
async function placedSpot(page: Page): Promise<{ done: () => Promise<void>; move: (x: number) => Promise<void> }> {
  type Fixture = { id: string; position?: { x: number; y: number; z: number } };
  const spot = ((await asDesk(page, "venue.fixture.list")) as Fixture[]).find((f) => f.id === "spot")!;
  const at = (x: number) => asDesk(page, "venue.fixture.put", { fixture: { ...spot, position: { x, y: 1, z: 4 }, mount: "hung" } });
  await at(0);
  return {
    move: async (x) => void (await at(x)),
    done: async () => {
      await asDesk(page, "motion.unfreeze");
      await asDesk(page, "position.home", {});
      await asDesk(page, "venue.fixture.put", { fixture: spot });
    },
  };
}
/** Opens the selected head's panel on the venue's plan (a click on the head's body, where nothing else covers it). */
async function spotPanel(page: Page): Promise<Locator> {
  await openPage(page, "Lieu");
  const body = page.locator('.stage-plan g.fixture[data-fixture="spot"] > g').first();
  await openFixturePanel(page, body, OFF_CENTRE);
  const panel = page.locator(".fixture-panel");
  await expect(panel).toBeVisible();
  return panel;
}
type ListedPosition = { id: string; name: string; color?: string; values: Record<string, { pan: number; tilt: number }>; stale: string[]; aim?: object };
const listedPositions = async (page: Page) => (await asDesk(page, "position.preset.list")) as ListedPosition[];
const spotHead = async (page: Page) => ((await asDesk(page, "position.list")) as { id: string; recalled?: string; sent: { pan: number; tilt: number } | null }[]).find((h) => h.id === "spot")!;

test("named positions: the fixture panel saves the pad's position, finds it by search and recalls it on the head (T32)", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page, "9999");
  const stage = await placedSpot(page);
  // enough positions on the head for the list to offer a search
  const seeds = Array.from({ length: 8 }, (_, i) => `t32-seed-${i}`);
  for (const [i, id] of seeds.entries()) await asDesk(page, "position.preset.put", { position: { id, name: `Contre-plongée ${i + 1}`, values: { spot: { pan: 0.1 * i, tilt: 0.5 } } } });
  try {
    const panel = await spotPanel(page);
    const pad = panel.locator(".xy .pad");
    await pad.scrollIntoViewIfNeeded();
    let box = (await pad.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.7, box.y + box.height * 0.3);
    await expect.poll(async () => Math.round(((await spotHead(page)).sent?.pan ?? 0) * 10)).toBe(7);
    await panel.getByRole("button", { name: "Enregistrer cette position…" }).click();
    const form = panel.getByRole("form", { name: "Enregistrer la position de « Lyre »" });
    await expect(form.getByRole("textbox", { name: "Nom" })).toBeFocused();
    // no name: said beside the button, nothing saved
    await form.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(form.getByRole("alert")).toHaveText("Donner un nom à la position");
    await form.getByRole("textbox", { name: "Nom" }).fill("Avant-scène T32");
    await expect(form.getByRole("radio", { name: "Cette lyre (Lyre)" })).toBeChecked();
    await form.getByRole("radio", { name: "vert" }).click();
    await page.screenshot({ path: "test-results/t32-panel-save-desktop.png" });
    await form.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText("« Avant-scène T32 » enregistrée");
    await expect(form).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "Enregistrer cette position…" })).toBeFocused();
    const saved = (await listedPositions(page)).find((p) => p.name === "Avant-scène T32")!;
    expect(saved.values.spot!.pan).toBeCloseTo(0.7, 1);
    expect(saved.values.spot!.tilt).toBeCloseTo(0.7, 1);
    expect(saved.color).toBe("#22c55e");
    // the pad elsewhere, then the position found by a search without accents, and recalled on this head
    await pad.scrollIntoViewIfNeeded();
    box = (await pad.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.8);
    await expect.poll(async () => Math.round(((await spotHead(page)).sent?.pan ?? 0) * 10)).toBe(2);
    const picker = panel.getByRole("region", { name: "Rappeler une position" });
    await picker.getByRole("searchbox", { name: "Rechercher" }).fill("avant scene");
    await expect(picker.locator(".search-list button")).toHaveCount(1);
    await picker.locator(".search-list button").click();
    await expect.poll(async () => (await spotHead(page)).recalled).toBe(saved.id);
    await expect.poll(async () => (await spotHead(page)).sent?.pan ?? 0, { timeout: 5000 }).toBeCloseTo(0.7, 1);
    await expect(picker.locator(".search-list button")).toContainText("· rappelée");
    await expect(picker.locator(".search-list button")).toHaveAttribute("aria-current", "true");
    await page.screenshot({ path: "test-results/t32-panel-recall-desktop.png" });
    // on a phone the form's controls are finger-sized and nothing spills sideways
    await page.setViewportSize({ width: 390, height: 844 });
    await panel.getByRole("button", { name: "Enregistrer cette position…" }).click();
    const phoneForm = panel.getByRole("form", { name: "Enregistrer la position de « Lyre »" });
    await phoneForm.getByRole("radio", { name: "Point de la scène (3D)" }).check();
    await expect(phoneForm.getByRole("textbox", { name: "X (m)" })).toBeVisible();
    for (const control of await phoneForm.locator("button, input:not([type=checkbox]):not([type=radio])").all()) expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate<boolean>("document.documentElement.scrollWidth <= window.innerWidth + 1")).toBe(true);
    await phoneForm.scrollIntoViewIfNeeded();
    await page.screenshot({ path: "test-results/t32-panel-save-phone.png" });
    await phoneForm.getByRole("textbox", { name: "Nom" }).press("Escape");
    await expect(phoneForm).toHaveCount(0);
    await expect(panel).toBeVisible();
  } finally {
    for (const p of await listedPositions(page)) if (p.id.startsWith("t32-") || p.name === "Avant-scène T32") await asDesk(page, "position.preset.delete", { id: p.id, force: true });
    await stage.done();
  }
  expect(errors).toEqual([]);
});

test("named positions: the Show page lists them, a stale one offers recompute, adjust by hand or keep; delete asks when used (T32)", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page, "9999");
  const stage = await placedSpot(page);
  const dash = ((await api(page, "dashboard.list")) as TestDashboard[])[0]!;
  try {
    await asDesk(page, "position.preset.save", { name: "Visée T32", point: { x: 0, y: 3, z: 0 }, pantilt: true, fixtures: ["spot"], color: "#3b82f6" });
    await asDesk(page, "position.preset.put", { position: { id: "t32-douche", name: "Douche T32", values: { spot: { pan: 0.5, tilt: 0.8 } } } });
    // the head moved on the stage: both are to review
    await stage.move(0.5);
    await openPage(page, "Show");
    const aimed = page.locator('.position-row[data-position="visee-t32"]');
    const douche = page.locator('.position-row[data-position="t32-douche"]');
    await expect(aimed.getByTestId("position-stale")).toHaveText("⚠ à revoir");
    await expect(douche.getByTestId("position-stale")).toHaveText("⚠ à revoir");
    await expect(douche.locator(".position-stale .warning")).toContainText("À revoir : Lyre");
    // without an aim point it cannot be recomputed: the button says why
    await expect(douche.getByRole("button", { name: "Recalculer" })).toBeDisabled();
    // each choice says what it does beside it, not only in a title
    await expect(douche.getByRole("button", { name: "Recalculer" })).toHaveAccessibleDescription("Recalculer : seulement pour une position enregistrée en visant un point.");
    await expect(douche.locator(".position-choice .hint")).toHaveCount(3);
    await expect(douche.locator(".position-choice .hint").nth(2)).toBeVisible();
    await douche.scrollIntoViewIfNeeded();
    await page.screenshot({ path: "test-results/t32-show-stale-desktop.png" });
    // 1. recompute from the point it aimed at
    await aimed.getByRole("button", { name: "Recalculer" }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText("Recalculée : Lyre");
    await expect(aimed.getByTestId("position-stale")).toHaveCount(0);
    // 2. keep as it is
    await douche.getByRole("button", { name: "Laisser telle quelle" }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText("Gardée telle quelle : Lyre");
    await expect(douche.getByTestId("position-stale")).toHaveCount(0);
    expect((await listedPositions(page)).find((p) => p.id === "t32-douche")!.values.spot).toEqual({ pan: 0.5, tilt: 0.8 });
    // 3. moved again: adjusted by hand, its head recalled and a pad to place it, then saved
    await stage.move(1);
    await expect(douche.getByTestId("position-stale")).toBeVisible();
    await douche.getByRole("button", { name: "Modifier à la main" }).click();
    await expect.poll(async () => (await spotHead(page)).recalled).toBe("t32-douche");
    await expect(douche.getByTestId("position-recalled")).toHaveText("● rappelée");
    const pad = douche.locator(".position-pads .xy .pad");
    await pad.scrollIntoViewIfNeeded();
    const box = (await pad.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.6);
    await expect.poll(async () => Math.round(((await spotHead(page)).sent?.pan ?? 0) * 10)).toBe(3);
    await expect(douche.getByTestId("position-adjusted")).toHaveText("Ajustées, seules enregistrées : Lyre");
    await page.screenshot({ path: "test-results/t32-show-by-hand-desktop.png" });
    await douche.getByRole("button", { name: "Enregistrer les lyres ajustées" }).click();
    // a success is said quietly (not in the lock's warning style), with the heads still held and how to let them go
    await expect(page.getByTestId("lock-toast")).toHaveText("« Douche T32 » réenregistrée : Lyre · Les lyres restent tenues à la main : « Rendre la main » sur la ligne de la position les libère.");
    await expect(page.getByTestId("lock-toast")).toHaveClass(/neutral/);
    await expect(douche.getByTestId("position-stale")).toHaveCount(0);
    await expect(douche.locator(".position-pads")).toHaveCount(0);
    expect((await listedPositions(page)).find((p) => p.id === "t32-douche")!.values.spot!.pan).toBeCloseTo(0.3, 1);
    // « Rendre la main » on its row while its head is held by hand (Q-B): the head lets go, the button goes
    await douche.getByRole("button", { name: "Rendre la main sur Douche T32" }).click();
    await expect.poll(async () => (await asDesk(page, "position.list") as { id: string; manual: unknown }[]).find((h) => h.id === "spot")!.manual).toBeNull();
    await expect(douche.getByRole("button", { name: "Rendre la main sur Douche T32" })).toHaveCount(0);
    // renamed and recoloured: nothing captured, the values stay
    await douche.getByRole("button", { name: "Modifier la position Douche T32" }).click();
    const edit = douche.getByRole("form", { name: "Modifier la position « Douche T32 »" });
    await edit.getByRole("textbox", { name: "Nom" }).fill("Douche bis T32");
    await edit.getByRole("radio", { name: "rouge" }).click();
    await edit.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(edit).toHaveCount(0);
    await expect(douche.locator("strong")).toHaveText("Douche bis T32");
    // Escape closes the form and hands the focus back to its « Modifier »
    await douche.getByRole("button", { name: "Modifier la position Douche bis T32" }).click();
    await douche.getByRole("form").getByRole("textbox", { name: "Nom" }).press("Escape");
    await expect(douche.getByRole("form")).toHaveCount(0);
    await expect(douche.getByRole("button", { name: "Modifier la position Douche bis T32" })).toBeFocused();
    const renamed = (await listedPositions(page)).find((p) => p.id === "t32-douche")!;
    expect(renamed.color).toBe("#ef4444");
    expect(renamed.values.spot!.pan).toBeCloseTo(0.3, 1);
    // used by a widget: deleting asks first, naming the use
    await api(page, "dashboard.put", { dashboard: { ...dash, widgets: [...dash.widgets, { id: "t32-w", kind: "position", target: "t32-douche", x: 0, y: 40, w: 2, h: 1 }] } });
    await douche.getByRole("button", { name: "Supprimer Douche bis T32" }).click();
    expect(await dismissQuestion(page)).toContain("dashboard « Principal »");
    expect((await listedPositions(page)).some((p) => p.id === "t32-douche")).toBe(true);
    onceDialog(page, (d) => void d.accept());
    await douche.getByRole("button", { name: "Supprimer Douche bis T32" }).click();
    await expect(douche).toHaveCount(0);
  } finally {
    await api(page, "dashboard.put", { dashboard: dash });
    for (const id of ["visee-t32", "t32-douche"]) await asDesk(page, "position.preset.delete", { id, force: true });
    await stage.done();
  }
  expect(errors).toEqual([]);
});

test("named positions: the Live widget recalls its position, lit while held, says the frozen heads; menu, MIDI and 44 px to the finger (T32)", async ({ page, browser }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const stage = await placedSpot(page);
  const dash = ((await api(page, "dashboard.list")) as TestDashboard[])[0]!;
  const bottom = dash.widgets.reduce((m, w) => Math.max(m, w.y + w.h), 0);
  await asDesk(page, "position.preset.put", { position: { id: "t32-w", name: "Face T32", color: "#a855f7", values: { spot: { pan: 0.3, tilt: 0.2 } } } });
  await api(page, "dashboard.put", { dashboard: { ...dash, widgets: [...dash.widgets, { id: "t32-pos", kind: "position", target: "t32-w", x: 0, y: bottom, w: 2, h: 1 }] } });
  try {
    await page.reload();
    const button = page.getByTestId("position-button");
    await button.scrollIntoViewIfNeeded();
    await expect(button).toHaveText("Face T32");
    // its colour, from the position
    await expect(button.locator("xpath=..")).toHaveClass(/tinted/);
    await button.click();
    await expect.poll(async () => (await spotHead(page)).recalled).toBe("t32-w");
    await expect(button).toHaveClass(/\bon\b/);
    await expect(button).toContainText("● rappelée");
    await expect.poll(async () => (await spotHead(page)).sent?.pan ?? 0, { timeout: 5000 }).toBeCloseTo(0.3, 1);
    await page.screenshot({ path: "test-results/t32-widget-desktop.png" });
    // « Rendre la main »: no longer held, no longer lit
    await asDesk(page, "position.releaseTop", { fixtures: ["spot"] });
    await expect(button).not.toHaveClass(/\bon\b/);
    // frozen hard: nothing moves, and the toast names the head left in place
    await asDesk(page, "motion.freeze", { level: "hard" });
    await button.click();
    await expect(page.getByTestId("lock-toast")).toHaveText("Figée par le verrou, laissée en place : Lyre");
    await asDesk(page, "motion.unfreeze");
    // its menu: the position chosen there, and MIDI like the other buttons
    await button.click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    await expect(menu.getByRole("heading")).toHaveText("Position nommée (lyres)");
    await expect(menu.getByRole("combobox").first()).toHaveValue("t32-w");
    await expect(menu.getByRole("button", { name: "Apprendre" })).toBeVisible();
    await page.keyboard.press("Escape");
    for (const [name, viewport] of [
      ["tablet", { width: 1180, height: 820 }],
      ["phone", { width: 390, height: 844 }],
    ] as const) {
      const ctx = await browser.newContext({ hasTouch: true, isMobile: name === "phone", viewport, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
      const touch = await ctx.newPage();
      const touchErrors = watchErrors(touch);
      await login(touch);
      const other = touch.getByTestId("position-button");
      await other.scrollIntoViewIfNeeded();
      expect((await other.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await other.tap();
      await expect(other).toHaveClass(/\bon\b/);
      expect(await touch.evaluate<boolean>("document.documentElement.scrollWidth <= window.innerWidth + 1")).toBe(true);
      await touch.screenshot({ path: `test-results/t32-widget-${name}.png` });
      await asDesk(touch, "position.releaseTop", { fixtures: ["spot"] });
      expect(touchErrors).toEqual([]);
      await ctx.close();
    }
  } finally {
    await api(page, "dashboard.put", { dashboard: dash });
    await asDesk(page, "position.preset.delete", { id: "t32-w", force: true });
    await stage.done();
  }
  // the recall refused under the hard lock is the one expected refusal
  expect(errors.filter((e) => !/status of 422 .*position\.preset\.go/.test(e))).toEqual([]);
});

test("look editor: « Position nommée » picks a position, says which heads it covers and writes move.at.position (T32)", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const canvas = ((await api(page, "look.get", { id: "checker" })) as { canvas: string }).canvas;
  await asDesk(page, "group.put", { group: { id: "t32-lyres", name: "Lyres T32", members: { fixtures: ["spot"] } } });
  await asDesk(page, "position.preset.put", { position: { id: "t32-look", name: "Contre T32", color: "#06b6d4", values: { spot: { pan: 0.4, tilt: 0.3 } } } });
  await asDesk(page, "position.preset.put", { position: { id: "t32-look-2", name: "Autre T32", values: { spot: { pan: 0.6, tilt: 0.3 } } } });
  await asDesk(page, "look.put", { look: { id: "t32-cercle", name: "T32 cercle", canvas, technique: { kind: "plat", color: "#00ff00" }, move: { shape: "cercle", group: "t32-lyres", size: { pan: 0.1, tilt: 0.1 } } } });
  try {
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier T32 cercle" }).click();
    const editor = page.locator(".look-editor");
    await expect(editor.getByTestId("move-aim-center")).toHaveAttribute("aria-checked", "true");
    await editor.getByTestId("move-aim-position").click();
    await expect(editor.getByTestId("move-aim-position")).toHaveAttribute("aria-checked", "true");
    await expect(editor.getByText("Centre pan", { exact: true })).toHaveCount(0);
    const list = editor.getByRole("region", { name: "Position suivie" });
    // two positions: none is chosen for the operator, and Save says so
    await expect(list.getByRole("button", { name: /Contre T32/ })).not.toHaveAttribute("aria-current", "true");
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor.getByText("Choisir la position suivie, ou revenir à « Position (pan / tilt) ».")).toBeVisible();
    await list.getByRole("button", { name: /Contre T32/ }).click();
    await expect(list.getByRole("button", { name: /Contre T32/ })).toHaveAttribute("aria-current", "true");
    await expect(list.getByRole("button", { name: /Contre T32/ })).toContainText("· choisie");
    await expect(editor.getByTestId("position-coverage")).toHaveText("Couvre la lyre du look.");
    await page.screenshot({ path: "test-results/t32-look-position-desktop.png" });
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect(((await api(page, "look.get", { id: "t32-cercle" })) as { move: { at?: object } }).move.at).toEqual({ position: "t32-look" });
    // the look follows the position: played, the head circles around its pan
    await asDesk(page, "look.go", { id: "t32-cercle" });
    await expect.poll(async () => Math.abs(((await spotHead(page)).sent?.pan ?? 0) - 0.4), { timeout: 5000 }).toBeLessThan(0.12);
    await asDesk(page, "look.stop", { id: "t32-cercle" });
    // a position that covers none of its heads: said as a warning
    await asDesk(page, "group.put", { group: { id: "t32-lyres", name: "Lyres T32", members: { fixtures: [] } } });
    await page.getByRole("button", { name: "Modifier T32 cercle" }).click();
    await expect(editor.getByTestId("move-aim-position")).toHaveAttribute("aria-checked", "true");
    await expect(editor.getByTestId("position-coverage")).toHaveText("Le look ne bouge aucune lyre (son groupe est vide ou inconnu) : la position n'a rien à placer.");
    // back to the pan/tilt centre
    await editor.getByTestId("move-aim-center").click();
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect(((await api(page, "look.get", { id: "t32-cercle" })) as { move: { at?: unknown } }).move.at).toBeUndefined();
  } finally {
    await asDesk(page, "look.delete", { id: "t32-cercle", force: true });
    for (const id of ["t32-look", "t32-look-2"]) await asDesk(page, "position.preset.delete", { id, force: true });
    await asDesk(page, "group.delete", { id: "t32-lyres", force: true });
    await asDesk(page, "position.home", {});
  }
  expect(errors).toEqual([]);
});

/**
 * T32, review 1: two more moving heads beside « spot » (« Lyre B », « Lyre C », the same test model), all three placed
 * on the stage; `move` moves one (its positions go stale), `done` removes the two and puts « spot » back.
 */
async function threeHeads(page: Page): Promise<{ done: () => Promise<void>; move: (id: string, x: number) => Promise<void> }> {
  type Fixture = { id: string; name: string; manufacturer: string; model: string; mode: string; universe: number; address: number };
  const spot = ((await asDesk(page, "venue.fixture.list")) as Fixture[]).find((f) => f.id === "spot")!;
  const fixtures: Record<string, Fixture> = {
    spot,
    "spot-b": { id: "spot-b", name: "Lyre B", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 20 },
    "spot-c": { id: "spot-c", name: "Lyre C", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 40 },
  };
  const at = (id: string, x: number) => asDesk(page, "venue.fixture.put", { fixture: { ...fixtures[id], position: { x, y: 1, z: 4 }, mount: "hung" } });
  for (const [id, x] of [["spot", 0], ["spot-b", -2], ["spot-c", 2]] as const) await at(id, x);
  return {
    move: async (id, x) => void (await at(id, x)),
    done: async () => {
      await asDesk(page, "motion.unfreeze");
      await asDesk(page, "position.home", {});
      for (const id of ["spot-b", "spot-c"]) await asDesk(page, "venue.fixture.delete", { id, force: true });
      await asDesk(page, "venue.fixture.put", { fixture: spot });
    },
  };
}
type HeadRow = { id: string; recalled?: string; manual: { pan: number; tilt: number } | null; sent: { pan: number; tilt: number } | null };
const headRow = async (page: Page, id: string) => ((await asDesk(page, "position.list")) as HeadRow[]).find((h) => h.id === id)!;

test("named positions with three heads: « Plusieurs lyres », « rappelée 1/3 », a pad per head, only the adjusted heads saved, « Rendre la main » (T32, Q-A, Q-B)", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page, "9999");
  const stage = await threeHeads(page);
  try {
    // the panel's form: a point starts empty, never at 0/0/0; « Plusieurs lyres » ticks the heads covered
    const panel = await spotPanel(page);
    await panel.getByRole("button", { name: "Enregistrer cette position…" }).click();
    const form = panel.getByRole("form", { name: "Enregistrer la position de « Lyre »" });
    await form.getByRole("radio", { name: "Point de la scène (3D)" }).check();
    for (const axis of ["X (m)", "Y (m)", "Z (m)"]) await expect(form.getByRole("textbox", { name: axis })).toHaveValue("");
    await form.getByRole("radio", { name: "Pan / tilt (ce qu'on voit)" }).check();
    await form.getByRole("textbox", { name: "Nom" }).fill("Trio T32");
    await expect(form.getByRole("radio", { name: "Toutes les lyres (3)" })).toBeVisible();
    await form.getByRole("radio", { name: "Plusieurs lyres" }).check();
    await expect(form.getByRole("checkbox", { name: "Lyre", exact: true })).toBeChecked();
    await form.getByRole("checkbox", { name: "Lyre B" }).check();
    await form.getByRole("checkbox", { name: "Lyre C" }).check();
    await form.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText("« Trio T32 » enregistrée");
    await expect(page.getByTestId("lock-toast")).toHaveClass(/neutral/);
    const trio = (await listedPositions(page)).find((p) => p.name === "Trio T32")!;
    expect(Object.keys(trio.values).sort()).toEqual(["spot", "spot-b", "spot-c"]);
    await asDesk(page, "position.preset.put", { position: { id: "trio-t32", name: "Trio T32", values: { spot: { pan: 0.5, tilt: 0.5 }, "spot-b": { pan: 0.5, tilt: 0.5 }, "spot-c": { pan: 0.5, tilt: 0.5 } } } });
    await asDesk(page, "position.preset.put", { position: { id: "t32-duo", name: "Duo T32", values: { spot: { pan: 0.4, tilt: 0.5 }, "spot-b": { pan: 0.4, tilt: 0.5 } } } });

    await openPage(page, "Show");
    const row = page.locator('.position-row[data-position="trio-t32"]');
    await expect(row.locator(".position-line small").first()).toHaveText("3 lyres");
    // one head of three holds it: « rappelée 1/3 », then all of them
    await asDesk(page, "position.preset.go", { id: "trio-t32", fixtures: ["spot"] });
    await expect(row.getByTestId("position-recalled")).toHaveText("● rappelée 1/3");
    await row.getByRole("button", { name: "Rappeler Trio T32" }).click();
    await expect(row.getByTestId("position-recalled")).toHaveText("● rappelée");
    // a head the position does not cover is said by its name in the toast (the request asks for Lyre C too)
    await page.route("**/commands/position.preset.go", (route) => route.continue({ postData: JSON.stringify({ ...(route.request().postDataJSON() as object), fixtures: ["spot", "spot-c"] }) }));
    await page.locator('.position-row[data-position="t32-duo"]').getByRole("button", { name: "Rappeler Duo T32" }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText("« Duo T32 » ne couvre pas : Lyre C");
    await page.unroute("**/commands/position.preset.go");

    // Q-A: B and C moved on the stage (to review); Lyre held elsewhere by hand, at another place
    await stage.move("spot-b", -3);
    await stage.move("spot-c", 3);
    await asDesk(page, "position.set", { fixtures: ["spot"], pan: 0.9, tilt: 0.5 });
    await expect(row.getByTestId("position-stale")).toBeVisible();
    await expect(row.locator(".position-stale .warning")).toContainText("À revoir : Lyre B, Lyre C");
    await row.getByRole("button", { name: "Modifier à la main" }).click();
    const pads = row.locator(".position-pads");
    await expect(pads.getByRole("slider")).toHaveCount(2);
    await expect(row.getByTestId("position-adjusted")).toHaveText("Aucune lyre ajustée pour l'instant.");
    // nothing touched yet: refused, said
    await row.getByRole("button", { name: "Enregistrer les lyres ajustées" }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText("Aucune lyre ajustée : en bouger une au pad avant d'enregistrer.");
    await expect(page.getByTestId("lock-toast")).not.toHaveClass(/neutral/);
    const padB = pads.getByRole("slider", { name: "Lyre B" });
    await padB.scrollIntoViewIfNeeded();
    const box = (await padB.boundingBox())!;
    await page.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.5);
    await expect.poll(async () => Math.round(((await headRow(page, "spot-b")).sent?.pan ?? 0) * 10)).toBe(2);
    await expect(row.getByTestId("position-adjusted")).toHaveText("Ajustées, seules enregistrées : Lyre B");
    await page.screenshot({ path: "test-results/t32-three-by-hand-desktop.png" });
    await row.getByRole("button", { name: "Enregistrer les lyres ajustées" }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText("« Trio T32 » réenregistrée : Lyre B · Les lyres restent tenues à la main : « Rendre la main » sur la ligne de la position les libère.");
    const after = (await listedPositions(page)).find((p) => p.id === "trio-t32")!;
    expect(after.values["spot-b"]!.pan).toBeCloseTo(0.2, 1);
    // Lyre C, recalled but not touched, and Lyre, held elsewhere by hand, keep their value
    expect(after.values["spot-c"]).toEqual({ pan: 0.5, tilt: 0.5 });
    expect(after.values.spot).toEqual({ pan: 0.5, tilt: 0.5 });
    expect(after.stale).toEqual(["spot-c"]);
    // Q-B: closing the panel says the heads stay held, and how to let them go
    await row.getByRole("button", { name: "Modifier à la main" }).click();
    await expect(pads.getByRole("slider")).toHaveCount(1);
    await row.locator(".position-by-hand").getByRole("button", { name: "Fermer" }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText("Les lyres restent tenues à la main : « Rendre la main » sur la ligne de la position les libère.");
    await expect(row.getByRole("button", { name: "Modifier à la main" })).toBeFocused();
    // review 2: a head touched then handed back to its pad is no longer adjusted: not saved, refused when it was the only one
    await row.getByRole("button", { name: "Modifier à la main" }).click();
    const padC = pads.getByRole("slider", { name: "Lyre C" });
    await padC.scrollIntoViewIfNeeded();
    const boxC = (await padC.boundingBox())!;
    await page.mouse.click(boxC.x + boxC.width * 0.7, boxC.y + boxC.height * 0.5);
    await expect(row.getByTestId("position-adjusted")).toHaveText("Ajustées, seules enregistrées : Lyre C");
    await expect.poll(async () => Math.round(((await headRow(page, "spot-c")).manual?.pan ?? 0) * 10)).toBe(7);
    await asDesk(page, "position.releaseTop", { fixtures: ["spot-c"] });
    await expect.poll(async () => (await headRow(page, "spot-c")).manual).toBeNull();
    await expect(row.getByTestId("position-adjusted")).toHaveText("Aucune lyre ajustée pour l'instant.");
    await row.getByRole("button", { name: "Enregistrer les lyres ajustées" }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText("Aucune lyre ajustée : en bouger une au pad avant d'enregistrer.");
    expect((await listedPositions(page)).find((p) => p.id === "trio-t32")!.values["spot-c"]).toEqual({ pan: 0.5, tilt: 0.5 });
    // touched again and saved: the last head to review is done, the choices go, the focus goes to « Rappeler »
    await padC.focus();
    await page.keyboard.press("ArrowRight");
    await expect(row.getByTestId("position-adjusted")).toHaveText("Ajustées, seules enregistrées : Lyre C");
    await expect.poll(async () => (await headRow(page, "spot-c")).manual).not.toBeNull();
    await row.getByRole("button", { name: "Enregistrer les lyres ajustées" }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText(/^« Trio T32 » réenregistrée : Lyre C/);
    await expect(row.getByTestId("position-stale")).toHaveCount(0);
    await expect(row.getByRole("button", { name: "Rappeler Trio T32" })).toBeFocused();
    await row.getByRole("button", { name: "Rendre la main sur Trio T32" }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText(/^Main rendue : /);
    for (const id of ["spot", "spot-b", "spot-c"]) await expect.poll(async () => (await headRow(page, id)).manual).toBeNull();
    await expect(row.getByRole("button", { name: "Rendre la main sur Trio T32" })).toHaveCount(0);
    // decision of 2026-11-16: a head recalled to Duo is handed back on Duo's row only, not on Trio's that covers it too
    const duo = page.locator('.position-row[data-position="t32-duo"]');
    await asDesk(page, "position.preset.go", { id: "t32-duo" });
    await expect(duo.getByRole("button", { name: "Rendre la main sur Duo T32" })).toBeVisible();
    await expect(row.getByRole("button", { name: "Rendre la main sur Trio T32" })).toHaveCount(0);
    // a head set at a pad without a recall: on every row covering it (Trio here), and that row frees it alone
    await asDesk(page, "position.set", { fixtures: ["spot-c"], pan: 0.3, tilt: 0.5 });
    await row.getByRole("button", { name: "Rendre la main sur Trio T32" }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText("Main rendue : Lyre C");
    await expect.poll(async () => (await headRow(page, "spot-c")).manual).toBeNull();
    for (const id of ["spot", "spot-b"]) expect((await headRow(page, id)).recalled).toBe("t32-duo");
    await expect(row.getByRole("button", { name: "Rendre la main sur Trio T32" })).toHaveCount(0);
    await duo.getByRole("button", { name: "Rendre la main sur Duo T32" }).click();
    for (const id of ["spot", "spot-b"]) await expect.poll(async () => (await headRow(page, id)).manual).toBeNull();
    await page.screenshot({ path: "test-results/t32-three-show-desktop.png" });
  } finally {
    for (const p of await listedPositions(page)) if (["trio-t32", "t32-duo"].includes(p.id) || p.name === "Trio T32") await asDesk(page, "position.preset.delete", { id: p.id, force: true });
    await stage.done();
  }
  expect(errors).toEqual([]);
});

test("named positions: a role without the rights sees the button greyed with its reason; in English; the widget's colour auto or none (T32)", async ({ page, browser }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const dash = ((await api(page, "dashboard.list")) as TestDashboard[])[0]!;
  const bottom = dash.widgets.reduce((m, w) => Math.max(m, w.y + w.h), 0);
  const long = "Contre-jour très long pour une cellule T32";
  const stage = await threeHeads(page);
  // opened at once: whatever fails from here, « Lyre B » and « Lyre C » are removed
  try {
    await asDesk(page, "position.preset.put", { position: { id: "t32-r", name: long, color: "#3b82f6", values: { spot: { pan: 0.3, tilt: 0.2 }, "spot-b": { pan: 0.3, tilt: 0.2 }, "spot-c": { pan: 0.3, tilt: 0.2 } } } });
    await api(page, "dashboard.put", { dashboard: { ...dash, widgets: [...dash.widgets, { id: "t32-r-w", kind: "position", target: "t32-r", x: 0, y: bottom, w: 1, h: 1 }] } });
    await page.reload();
    const button = page.getByTestId("position-button");
    await button.scrollIntoViewIfNeeded();
    // a cut name is whole in the title and for screen readers
    await expect(button).toHaveAttribute("title", new RegExp(`^${long} — `));
    await expect(button).toHaveAccessibleName(long);
    // one head of three holds it
    await asDesk(page, "position.preset.go", { id: "t32-r", fixtures: ["spot"] });
    await expect(button).toContainText("● rappelée 1/3");
    await expect(button).toHaveAccessibleName(`${long} · rappelée 1/3`);
    await asDesk(page, "position.releaseTop", { fixtures: ["spot"] });
    // its colour: the position's by default (« auto »), none on demand, auto again
    const cell = button.locator("xpath=..");
    await expect(cell).toHaveClass(/tinted/);
    await button.click({ button: "right" });
    const menu = page.getByRole("dialog", { name: "Réglages du widget" });
    await expect(menu.getByRole("radio", { name: "Auto : la couleur de sa position" })).toHaveAttribute("aria-checked", "true");
    await menu.getByRole("radio", { name: "Sans couleur" }).click();
    await expect(cell).not.toHaveClass(/tinted/);
    await menu.getByRole("radio", { name: "Auto : la couleur de sa position" }).click();
    await expect(cell).toHaveClass(/tinted/);
    await page.keyboard.press("Escape");

    // a role without commands:position nor show:write: greyed, the reason written on it, nothing recalled
    const ctx = await browser.newContext({ viewport: { width: 1180, height: 820 }, baseURL: `http://127.0.0.1:${PORT}`, locale: "fr-FR" });
    const reader = await ctx.newPage();
    const readerErrors = watchErrors(reader);
    await login(reader, "1357");
    const greyed = reader.getByTestId("position-button");
    await greyed.scrollIntoViewIfNeeded();
    await expect(greyed).toBeDisabled();
    await expect(greyed.locator(".position-no-right")).toHaveText("droit requis");
    await greyed.click({ force: true });
    await reader.waitForTimeout(300);
    expect((await headRow(page, "spot")).recalled).toBeUndefined();
    await reader.screenshot({ path: "test-results/t32-widget-no-right.png" });
    expect(readerErrors).toEqual([]);
    await ctx.close();

    // in English: the Show page's row and choices, the widget's state
    await stage.move("spot-c", 3);
    await page.evaluate(() => localStorage.setItem("lang", "en"));
    await page.reload();
    await openPage(page, "Show");
    const row = page.locator('.position-row[data-position="t32-r"]');
    await expect(row.locator(".position-line small").first()).toHaveText("3 heads");
    await expect(row.getByTestId("position-stale")).toHaveText("⚠ to review");
    await expect(row.locator(".position-stale .warning")).toContainText("To review: Lyre C");
    for (const name of ["Recompute", "Adjust by hand", "Keep as it is"]) await expect(row.getByRole("button", { name, exact: true })).toBeVisible();
    await expect(row.getByRole("button", { name: "Recompute" })).toHaveAccessibleDescription("Recompute: only for a position saved by aiming at a point.");
    await row.getByRole("button", { name: `Recall ${long}` }).click();
    await expect(row.getByTestId("position-recalled")).toHaveText("● recalled");
    await expect(row.getByRole("button", { name: `Hand back ${long}` })).toBeVisible();
    await row.getByRole("button", { name: "Keep as it is" }).click();
    await expect(page.getByTestId("lock-toast")).toHaveText("Kept as it is: Lyre C");
    await page.screenshot({ path: "test-results/t32-show-en.png" });
  } finally {
    await page.evaluate(() => localStorage.removeItem("lang"));
    await api(page, "dashboard.put", { dashboard: dash });
    await asDesk(page, "position.preset.delete", { id: "t32-r", force: true });
    await stage.done();
  }
  expect(errors).toEqual([]);
});

test("dashboards: « A » in a multiple selection says what it colours: a position's, a look's, or neutral for a mix (T32, review 2)", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const dash = ((await api(page, "dashboard.list")) as TestDashboard[])[0]!;
  const bottom = dash.widgets.reduce((m, w) => Math.max(m, w.y + w.h), 0);
  const look = dash.widgets.find((w) => w.kind === "look")!;
  try {
    await asDesk(page, "position.preset.put", { position: { id: "t32-a", name: "Auto T32", color: "#3b82f6", values: { spot: { pan: 0.3, tilt: 0.2 } } } });
    const added = [0, 1].map((x) => ({ id: `t32-a-${x}`, kind: "position", target: "t32-a", x: x * 2, y: bottom, w: 2, h: 1 }));
    await api(page, "dashboard.put", { dashboard: { ...dash, widgets: [...dash.widgets, ...added] } });
    await page.reload();
    await page.getByRole("button", { name: "Modifier la disposition" }).click();
    const cell = (id: string) => page.locator(`.dgrid .cell[data-widget="${id}"]`);
    const panel = page.locator(".dashboards .editor.many");
    await cell("t32-a-0").scrollIntoViewIfNeeded();
    await cell("t32-a-0").click();
    await cell("t32-a-1").click({ modifiers: ["ControlOrMeta"] });
    await expect(panel).toContainText("2 widgets sélectionnés");
    await expect(panel.locator("button.swatch.auto")).toHaveAccessibleName("Auto : la couleur de sa position");
    await cell(look.id).scrollIntoViewIfNeeded();
    await cell(look.id).click({ modifiers: ["ControlOrMeta"] });
    await expect(panel).toContainText("3 widgets sélectionnés");
    await expect(panel.locator("button.swatch.auto")).toHaveAccessibleName("Auto : la couleur de ce que le bouton commande");
    await page.keyboard.press("Escape");
  } finally {
    await api(page, "dashboard.put", { dashboard: dash });
    await asDesk(page, "position.preset.delete", { id: "t32-a", force: true });
  }
  expect(errors).toEqual([]);
});

test("look editor: a position covering 2 of 3 heads says which; Cible ↔ Position nommée keeps both choices (T32)", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const stage = await threeHeads(page);
  // opened at once: whatever fails from here, « Lyre B » and « Lyre C » are removed
  try {
    const canvas = ((await api(page, "look.get", { id: "checker" })) as { canvas: string }).canvas;
    await asDesk(page, "group.put", { group: { id: "t32-trio", name: "Trio T32", members: { fixtures: ["spot", "spot-b", "spot-c"] } } });
    await asDesk(page, "position.preset.put", { position: { id: "t32-duo", name: "Duo T32", values: { spot: { pan: 0.4, tilt: 0.3 }, "spot-b": { pan: 0.4, tilt: 0.3 } } } });
    await asDesk(page, "position.preset.put", { position: { id: "t32-autre", name: "Autre T32", values: { spot: { pan: 0.6, tilt: 0.3 } } } });
    await asDesk(page, "target.put", { target: { id: "t32-cible", name: "Cible T32", fixtures: ["spot"], bounds: T24_BOUNDS, point: { x: 0, y: 3, z: 1 } } });
    await asDesk(page, "look.put", { look: { id: "t32-trio-look", name: "T32 trio", canvas, technique: { kind: "plat", color: "#00ff00" }, move: { shape: "cercle", group: "t32-trio", size: { pan: 0.1, tilt: 0.1 } } } });
    await openPage(page, "Show");
    await page.getByRole("button", { name: "Modifier T32 trio" }).click();
    const editor = page.locator(".look-editor");
    await editor.getByTestId("move-aim-position").click();
    const positions = editor.getByRole("region", { name: "Position suivie" });
    await positions.getByRole("button", { name: /Duo T32/ }).click();
    // in the look's order (its group's heads by their place on the stage, left to right)
    await expect(editor.getByTestId("position-coverage")).toHaveText("Couvre 2 des 3 lyres du look : Lyre B, Lyre. Non couvertes, laissées à la couche du dessous : Lyre C.");
    await page.screenshot({ path: "test-results/t32-look-cover-some.png" });
    // to « Cible », a target picked, and back: each keeps its choice
    await editor.getByTestId("move-aim-target").click();
    await editor.getByRole("region", { name: "Cible suivie" }).getByRole("button", { name: /Cible T32/ }).click();
    await editor.getByTestId("move-aim-position").click();
    await expect(positions.getByRole("button", { name: /Duo T32/ })).toHaveAttribute("aria-current", "true");
    await editor.getByTestId("move-aim-target").click();
    await expect(editor.getByRole("region", { name: "Cible suivie" }).getByRole("button", { name: /Cible T32/ })).toHaveAttribute("aria-current", "true");
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect(((await api(page, "look.get", { id: "t32-trio-look" })) as { move: { at?: object } }).move.at).toEqual({ target: "t32-cible" });
    // opened again on its target: « Position nommée » finds no position chosen until one is picked, then saves it
    await page.getByRole("button", { name: "Modifier T32 trio" }).click();
    await expect(editor.getByTestId("move-aim-target")).toHaveAttribute("aria-checked", "true");
    await editor.getByTestId("move-aim-position").click();
    await positions.getByRole("button", { name: /Duo T32/ }).click();
    await editor.getByTestId("move-aim-target").click();
    await editor.getByTestId("move-aim-position").click();
    await expect(positions.getByRole("button", { name: /Duo T32/ })).toHaveAttribute("aria-current", "true");
    await editor.getByRole("button", { name: "Enregistrer", exact: true }).click();
    await expect(editor).toHaveCount(0);
    expect(((await api(page, "look.get", { id: "t32-trio-look" })) as { move: { at?: object } }).move.at).toEqual({ position: "t32-duo" });
  } finally {
    await asDesk(page, "look.delete", { id: "t32-trio-look", force: true });
    for (const id of ["t32-duo", "t32-autre"]) await asDesk(page, "position.preset.delete", { id, force: true });
    await asDesk(page, "target.delete", { id: "t32-cible", force: true });
    await asDesk(page, "group.delete", { id: "t32-trio", force: true });
    await stage.done();
  }
  expect(errors).toEqual([]);
});

// T45 review: a screen reads again on what the server says a command changes
type Dash45 = { id: string; widgets: { id: string; kind: string; x: number; y: number; w: number; h: number; target?: string }[] };

test("renaming the open show reloads it: the colours widget lets go of a colour applied by hand", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const fixtures = (await asDesk(page, "venue.fixture.list")) as { id: string; model: string }[];
  const bars = fixtures.filter((f) => /Bar 4/.test(f.model)).slice(0, 2).map((f) => f.id);
  const settings = (await asDesk(page, "show.settings")) as { name: string };
  const dash = ((await asDesk(page, "dashboard.list")) as Dash45[])[0]!;
  await asDesk(page, "group.put", { group: { id: "t45-face", name: "Face T45", members: { fixtures: bars } } });
  await asDesk(page, "colour.preset.put", { preset: { id: "t45-vert", name: "Vert T45", color: "#00ff00" }, favorite: true });
  try {
    const bottom = dash.widgets.reduce((m, w) => Math.max(m, w.y + w.h), 0);
    await asDesk(page, "dashboard.put", { dashboard: { ...dash, widgets: [...dash.widgets, { id: "t45-colours", kind: "colours", target: "t45-face", x: 0, y: bottom, w: 6, h: 2 }] } });
    await page.reload();
    const widget = page.getByTestId("colours-widget");
    await widget.scrollIntoViewIfNeeded();
    const apply = widget.getByRole("button", { name: /Appliquer Vert T45/ });
    await apply.click();
    await expect(apply).toHaveAttribute("aria-pressed", "true");
    await asDesk(page, "show.rename", { name: `${settings.name} T45` });
    await expect(apply).toHaveAttribute("aria-pressed", "false");
    await expect(widget.getByRole("button", { name: "Rendre la couleur · Face T45" })).toBeDisabled();
  } finally {
    await asDesk(page, "show.rename", { name: settings.name });
    await asDesk(page, "dashboard.put", { dashboard: dash });
    await asDesk(page, "colour.preset.delete", { id: "t45-vert", scope: "show", force: true });
    await asDesk(page, "group.delete", { id: "t45-face", force: true });
  }
  // nothing left behind for the next specs (the colour favourites of colours.spec.ts)
  expect(((await asDesk(page, "colour.preset.list")) as { presets: { id: string }[] }).presets.some((p) => p.id === "t45-vert")).toBe(false);
  expect(errors).toEqual([]);
});

test("a fixture set not installed through show.settings.set is unticked on the Venue page at once", async ({ page }) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const f = ((await asDesk(page, "venue.fixture.list")) as { id: string; name: string }[])[0]!;
  await openPage(page, "Lieu");
  const box = page.locator(`input[type=checkbox][aria-label^="Installé"][aria-label$="${f.name}"]`).first();
  await expect(box).toBeChecked();
  try {
    await asDesk(page, "show.settings.set", { absentFixtures: [f.id] });
    await expect(box).not.toBeChecked();
  } finally {
    await asDesk(page, "show.settings.set", { absentFixtures: [] });
  }
  await expect(box).toBeChecked();
  expect(errors).toEqual([]);
});

test.describe("Show, Songs and Notes review", () => {
  const phone = { width: 390, height: 844 };
  const open = async (page: Page, name: string) => {
    await login(page);
    await openPage(page, name, true);
  };
  const editSong = async (page: Page) => {
    await open(page, "Chants");
    await page.getByRole("button", { name: "Modifier Chant test" }).click();
    return page.locator(".song-editor");
  };
  const note = async (page: Page) => {
    await open(page, "Notes");
    return page.locator(".note-group li").filter({ has: page.locator("strong", { hasText: /^checker$/ }) });
  };

  async function publishSongState(page: Page, data: object) {
    await page.routeWebSocket(/\/api\/ws/, (socket) => {
      const server = socket.connectToServer();
      server.onMessage((wire) => {
        socket.send(wire);
        if (typeof wire !== "string") return;
        const message = JSON.parse(wire) as { t: string; topic?: string };
        if (message.t === "ack" && message.topic === "light:song") {
          socket.send(JSON.stringify({ t: "evt", topic: message.topic, data }));
        }
      });
    });
  }

  test("all songs can be shown and a setlist created while another is active", async ({ page }) => {
    await publishSongState(page, { follow: true, setlist: "trial" });
    await page.route("**/commands/setlist.list", (route) => route.fulfill({ json: { result: [{ id: "trial", name: "Setlist test", songs: [] }] } }));
    await open(page, "Chants");
    const selector = page.getByLabel("Setlist", { exact: true });
    await expect(selector).toHaveValue("trial");
    await expect(page.locator("section.song")).toHaveCount(0);
    await page.getByRole("button", { name: "+ Nouvelle setlist" }).click();
    await expect(page.locator(".setlist-editor").getByLabel("Nom")).toHaveValue("");
    await page.locator(".setlist-editor").getByRole("button", { name: "Fermer" }).click();
    await selector.selectOption({ label: "Tous les chants" });
    await expect(selector).toHaveValue("");
    await expect(page.getByRole("heading", { name: /Chant test/ })).toBeVisible();
  });

  test("the active song cue reaches 4.5 to 1 contrast", async ({ page }) => {
    await publishSongState(page, { follow: true, song: "chant", section: "intro" });
    await open(page, "Chants");
    const cue = page.locator(".song .look.on .cue");
    await expect(cue).toHaveText("début");
    expect(await contrastOf(cue)).toBeGreaterThanOrEqual(4.5);
  });

  test("song sections and timeline actions fit a phone without horizontal scrolling", async ({ page }) => {
    await page.setViewportSize(phone);
    const editor = await editSong(page);
    await editor.getByRole("button", { name: "+ Action" }).click();
    for (const table of await editor.locator("table.sections").all()) {
      expect(await table.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
  });

  test("section controls, fields and the board close button have specific names", async ({ page }) => {
    const editor = await editSong(page);
    for (const name of ["Monter la section Intro", "Descendre la section Intro", "Supprimer la section Intro"]) {
      await expect(editor.getByRole("button", { name })).toBeVisible();
    }
    await expect(editor.getByRole("textbox", { name: "Repère · Intro" })).toHaveValue("début");
    await expect(editor.getByRole("textbox", { name: "Idée · Intro" })).toBeVisible();
    await editor.getByRole("button", { name: "Fermer" }).click();
    await page.getByRole("button", { name: "Planche Chant test" }).click();
    await page.getByRole("button", { name: "Fermer la planche" }).click();
    await expect(page.locator(".board")).toHaveCount(0);
  });

  /** Runs `body` on the editor of a song of its own, with sections and no action: Chant test may carry actions other tests added. */
  const withMarkerSong = async (page: Page, body: (editor: Locator) => Promise<void>) => {
    await login(page);
    await api(page, "song.put", { song: { id: "ui-markers", title: "Chant marqueurs", bpm: 100, sections: [{ id: "intro", name: "Intro", look: "checker" }, { id: "refrain", name: "Refrain", look: "palette" }] } });
    try {
      await openPage(page, "Chants", true);
      await page.getByRole("button", { name: "Modifier Chant marqueurs" }).click();
      await body(page.locator(".song-editor"));
    } finally {
      await api(page, "song.delete", { id: "ui-markers" }).catch(() => undefined);
    }
  };

  test("a timeline marker exposes the translated action and its position on focus", async ({ page }) => {
    await withMarkerSong(page, async (editor) => {
      await editor.getByRole("button", { name: "+ Action" }).click();
      await editor.getByRole("button", { name: "+ Action" }).click();
      const rows = editor.locator("table.cues tbody tr");
      await rows.first().getByRole("spinbutton", { name: /^mesure/i }).fill("2");
      await rows.last().getByRole("spinbutton", { name: /^mesure/i }).fill("3");
      const markers = editor.locator(".cue-mark");
      const [first, last] = [markers.first(), markers.last()];
      // one tab stop for the whole timeline; the arrow keys walk the markers
      await expect(markers).toHaveCount(2);
      await expect(first).toHaveAttribute("tabindex", "0");
      await expect(last).toHaveAttribute("tabindex", "-1");
      const table = editor.locator("table.sections").first();
      const pageTop = () => table.evaluate((el) => el.getBoundingClientRect().y + window.scrollY);
      const top = await pageTop();
      await first.focus();
      await expect(editor.getByText("Flash de groupe · mesure 2.1", { exact: true })).toBeVisible();
      expect(await pageTop()).toBe(top); // the caption does not push the table down
      await page.keyboard.press("ArrowRight");
      await expect(last).toBeFocused();
      await expect(editor.getByText("Flash de groupe · mesure 3.1", { exact: true })).toBeVisible();
      await expect(last).toHaveAttribute("tabindex", "0");
      await page.keyboard.press("ArrowLeft");
      await expect(first).toBeFocused();
      await page.keyboard.press("Home");
      await expect(first).toBeFocused();
      await page.keyboard.press("End");
      await expect(last).toBeFocused();
      // Tab leaves the timeline for the next control, whichever marker has the focus
      await page.keyboard.press("Tab");
      await expect(editor.locator(".timeline").locator(":focus")).toHaveCount(0);
    });
  });

  test("a focused marker leaves the first letter of the first block readable", async ({ page }) => {
    await withMarkerSong(page, async (editor) => {
      await editor.getByRole("button", { name: "+ Action" }).click();
      await editor.locator("table.cues tbody tr").first().getByRole("spinbutton", { name: /^mesure/i }).fill("1");
      const marker = editor.locator(".cue-mark").first();
      await marker.focus();
      const block = editor.locator(".timeline .block").first();
      const text = await block.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getBoundingClientRect().left;
      });
      const mark = (await marker.boundingBox())!;
      expect(text).toBeGreaterThanOrEqual(mark.x + mark.width + 2); // the outline is 2 px wide
    });
  });

  for (const [label, viewport, touch] of [["desktop", { width: 1440, height: 900 }, false], ["tablet", { width: 1024, height: 768 }, true], ["phone", phone, true]] as const) {
    test.describe(`at ${label} size`, () => {
      test.use({ viewport, isMobile: touch, hasTouch: touch });
      const size = async (control: Locator) => {
        await control.scrollIntoViewIfNeeded();
        await expect(control).toBeVisible();
        return (await control.boundingBox())!;
      };

      test("nested folders keep each look on one line, its name beside its edit button", async ({ page }) => {
        await login(page);
        const ids = ["checker", "palette"];
        const saved = new Map<string, { tags: string[] }>();
        for (const id of ids) saved.set(id, (await api(page, "look.get", { id })) as { tags: string[] });
        try {
          for (const [id, folder] of [["checker", "Essai"], ["palette", "Essai/Sous/Fond"]] as const) {
            await api(page, "look.put", { look: { ...saved.get(id), tags: [...saved.get(id)!.tags, `dossier:${folder}`] } });
          }
          await openPage(page, "Show", true);
          await expect(page.locator("table.look-list")).toHaveClass(/folder-list/);
          for (const id of ids) {
            const row = page.getByRole("row").filter({ has: page.getByRole("button", { name: `Modifier ${id}`, exact: true }) });
            const r = await size(row.locator("td").first()); // the look's own cell: on a phone the other columns wrap below it
            const heading = await size(row.locator(".look-heading"));
            const look = await size(row.locator("button.look"));
            const edit = await size(row.getByRole("button", { name: `Modifier ${id}`, exact: true }));
            const grip = await row.locator(".look-heading > .grip").evaluate((el) => {
              const b = el.getBoundingClientRect();
              return { x: b.x, y: b.y, width: b.width, height: b.height };
            });
            // the cell is its heading and its padding: the folder grip adds no line of its own
            expect(r.height - heading.height, `${id} row`).toBeLessThanOrEqual(16);
            expect(heading.y - r.y, `${id} top`).toBeLessThanOrEqual(10);
            // the name and the pencil share one line; the grip sits left of the name, on that line, close to it
            expect(Math.abs(look.y + look.height / 2 - (edit.y + edit.height / 2)), `${id} pencil`).toBeLessThanOrEqual(2);
            expect(grip.x + grip.width, `${id} grip`).toBeLessThanOrEqual(look.x + 1);
            expect(grip.y + grip.height / 2).toBeGreaterThanOrEqual(look.y);
            expect(grip.y + grip.height / 2).toBeLessThanOrEqual(look.y + look.height);
            expect(look.x - (grip.x + grip.width), `${id} gap`).toBeLessThanOrEqual(16);
          }
        } finally {
          for (const id of ids) await api(page, "look.put", { look: saved.get(id) });
        }
      });
    });
  }

  test.describe("touch targets", () => {
    for (const [label, viewport] of [["tablet", { width: 1024, height: 768 }], ["phone", phone]] as const) {
      test.describe(label, () => {
        test.use({ viewport, isMobile: true, hasTouch: true });

        test("every icon and row button of Show, Songs and Notes is 44 pixels", async ({ page }) => {
          await page.route("**/commands/snapshot.list", (route) => route.fulfill({ json: { result: [{ id: "trial", name: "Instantané test", looks: [], groups: {}, faders: {} }] } }));
          await login(page);
          await api(page, "fader.put", { fader: { id: "ui-touch-fader", name: "Fader tactile", channels: [{ fixture: "spot", offset: 0 }], level: 0 } });
          const check = async (control: Locator) => {
            await control.scrollIntoViewIfNeeded();
            await expect(control).toBeVisible();
            const { width, height } = (await control.boundingBox())!;
            const what = `${(await control.getAttribute("aria-label")) ?? (await control.textContent())}: ${Math.round(width)}x${Math.round(height)}`;
            expect(Math.min(width, height), what).toBeGreaterThanOrEqual(44);
          };
          try {
            await openPage(page, "Show", true);
            for (const name of ["Modifier Master", "Modifier Sections", "Modifier Fader tactile", "Modifier checker"]) await check(page.getByRole("button", { name, exact: true }));
            const snapshot = page.locator(".snapshots tr").filter({ hasText: "Instantané test" });
            for (const button of await snapshot.getByRole("button").all()) await check(button);

            await openPage(page, "Chants", true);
            for (const name of ["Lecture Chant test", "MIDI Chant test", "Planche Chant test", "Modifier Chant test"]) await check(page.getByRole("button", { name, exact: true }));
            await page.getByRole("button", { name: "Planche Chant test", exact: true }).click();
            await check(page.getByRole("button", { name: "Fermer la planche", exact: true }));

            await openPage(page, "Notes", true);
            const row = page.locator(".note-group li").filter({ has: page.locator("strong", { hasText: /^checker$/ }) });
            await check(row.getByRole("button", { name: /^note de test/ })); // the only way to open a note
            await row.getByRole("button", { name: /^note de test/ }).click();
            await check(row.getByRole("button", { name: "Enregistrer", exact: true }));
            await check(row.getByRole("button", { name: "Annuler", exact: true }));
          } finally {
            await api(page, "fader.delete", { id: "ui-touch-fader", force: true }).catch(() => undefined);
          }
        });

        test("the song title is 44 pixels high to the touch", async ({ page }) => {
          await login(page);
          await openPage(page, "Chants", true);
          const title = page.locator("section.song", { hasText: "Chant test" }).locator("h2 button.song-name").first();
          await title.scrollIntoViewIfNeeded();
          expect((await title.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        });

        test("a touch beside the song header buttons does not select the song", async ({ page }) => {
          const selected: string[] = [];
          await page.route("**/commands/song.select", (route) => {
            selected.push((route.request().postDataJSON() as { id: string }).id);
            return route.fulfill({ json: { result: { song: "chant" } } });
          });
          await login(page);
          await openPage(page, "Chants", true);
          const header = page.locator("section.song", { hasText: "Chant test" }).locator("h2").first();
          await header.scrollIntoViewIfNeeded();
          const box = (await header.boundingBox())!;
          await page.touchscreen.tap(box.x + box.width - 3, box.y + box.height / 2);
          expect(selected).toEqual([]);
          await header.locator(".song-name").tap();
          await expect.poll(() => selected).toEqual(["chant"]);
        });
      });
    }
  });

  test.describe("touch layout", () => {
    test.use({ viewport: phone, isMobile: true, hasTouch: true });

    test("look edit and group limits fit a phone without horizontal scrolling", async ({ page }) => {
      await open(page, "Show");
      for (const control of [page.getByRole("button", { name: "Modifier checker" }), page.getByLabel("Limites du DCA Master")]) {
        await expect(control).toBeVisible();
        expect(await control.evaluate((el) => {
          const table = el.closest("table")!;
          return table.scrollWidth - table.clientWidth;
        })).toBeLessThanOrEqual(1);
        const bounds = (await control.boundingBox())!;
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(phone.width);
      }
    });

    test("on a phone a look's edit button sits beside its name and a group's limits take their own line", async ({ page }) => {
      await open(page, "Show");
      const rowOf = (name: string) => page.getByRole("row").filter({ has: page.getByRole("button", { name: `Modifier ${name}`, exact: true }) });
      const look = (await rowOf("checker").locator("button.look").boundingBox())!;
      const pencil = (await rowOf("checker").getByRole("button", { name: "Modifier checker", exact: true }).boundingBox())!;
      expect(Math.abs(look.y + look.height / 2 - (pencil.y + pencil.height / 2))).toBeLessThanOrEqual(2);
      expect(pencil.x).toBeGreaterThanOrEqual(look.x + look.width - 1);
      const master = rowOf("Master");
      const heading = (await master.getByRole("button", { name: "Modifier Master", exact: true }).boundingBox())!;
      const limits = (await master.locator("td.group-limits").boundingBox())!;
      const row = (await master.boundingBox())!;
      expect(limits.y).toBeGreaterThanOrEqual(heading.y + heading.height - 1); // below the name and its DCA read-out
      expect(limits.width).toBeGreaterThanOrEqual(row.width * 0.9); // a line of its own
    });

    test("a stacked row draws one line under it, not one more under each value", async ({ page }) => {
      await page.route("**/commands/snapshot.list", (route) => route.fulfill({ json: { result: [{ id: "trial", name: "Instantané test", looks: [], groups: {}, faders: {} }] } }));
      await open(page, "Show");
      for (const table of ["table.look-list", "table.group-list", "table.snapshot-list"]) {
        const lines = await page.locator(`${table} tbody tr`).first().evaluate((tr) => ({
          row: getComputedStyle(tr).borderBottomWidth,
          cells: [...tr.children].map((td) => getComputedStyle(td).borderBottomWidth),
        }));
        expect(lines, table).toEqual({ row: "1px", cells: lines.cells.map(() => "0px") });
      }
    });

    test("the reviewed edit and delete buttons meet the 44 pixel touch target", async ({ page }) => {
      await open(page, "Show");
      const check = async (button: Locator) => {
        await expect(button).toBeVisible();
        const { width, height } = (await button.boundingBox())!;
        expect(Math.min(width, height)).toBeGreaterThanOrEqual(44);
      };
      await check(page.getByRole("button", { name: "Modifier checker" }));
      await openPage(page, "Chants", true);
      const edit = page.getByRole("button", { name: "Modifier Chant test" });
      await check(edit);
      await edit.click();
      await check(page.locator("table.sections tbody tr").first().getByText("✕", { exact: true }));
    });
  });

  test("Show counts projectors in French", async ({ page }) => {
    await open(page, "Show");
    await expect(page.getByRole("row").filter({ has: page.getByRole("button", { name: "Modifier Master", exact: true }) })).toContainText("2 projecteurs");
  });

  test("snapshot recall confirms the named replacement and reports its outcome inline", async ({ page }) => {
    await page.route("**/commands/snapshot.list", (route) => route.fulfill({ json: { result: [{ id: "trial", name: "Instantané test", looks: [], groups: {}, faders: {} }] } }));
    let recalls = 0;
    await page.route("**/commands/snapshot.recall", (route) => {
      recalls++;
      return recalls === 1
        ? route.fulfill({ json: { result: { looks: [], skipped: ["absent"] } } })
        : route.fulfill({ status: 500, json: { error: "Rappel refusé" } });
    });
    await open(page, "Show");
    const row = page.locator(".snapshots tr").filter({ hasText: "Instantané test" });
    const recall = row.getByRole("button", { name: "Rappeler", exact: true });
    const confirmRecall = async (accept: boolean) => {
      let asked = "";
      onceDialog(page, (dialog) => {
        asked = dialog.message();
        return accept ? dialog.accept() : dialog.dismiss();
      });
      await recall.click();
      await expect.poll(() => asked).toMatch(/Rappeler «\s*Instantané test\s*».*état courant sera remplacé/s);
      await expect(page.locator(".ask-confirm")).toHaveCount(0);
    };
    await confirmRecall(false);
    expect(recalls).toBe(0);
    await confirmRecall(true);
    await expect(row.getByRole("status")).toContainText(/Instantané test.*absent/s);
    await confirmRecall(true);
    await expect(row.getByRole("status")).toContainText("Rappel refusé");
  });

  test("the delete button of the song editor reaches 4.5 to 1 contrast", async ({ page }) => {
    const editor = await editSong(page);
    expect(await contrastOf(editor.locator("button.ghost.danger"))).toBeGreaterThanOrEqual(4.5);
  });

  test("group summaries use the singular for one look, one sub-group and one projector", async ({ page }) => {
    await login(page);
    const created = ["ui-one-leaf", "ui-one-parent"];
    try {
      await api(page, "group.put", { group: { id: "ui-one-leaf", name: "Feuille unique", members: { looks: ["checker"] } } });
      await api(page, "group.put", { group: { id: "ui-one-parent", name: "Parent unique", members: { groups: ["ui-one-leaf"] } } });
      await openPage(page, "Show", true);
      const row = (name: string) => page.getByRole("row").filter({ has: page.getByRole("button", { name: `Modifier ${name}`, exact: true }) });
      await expect(row("Feuille unique")).toContainText(/1 look(?!s)/);
      await expect(row("Parent unique")).toContainText(/1 sous-groupe(?!s)/);
    } finally {
      for (const id of created.reverse()) await api(page, "group.delete", { id, force: true }).catch(() => undefined);
    }
  });

  test("a group driving one channel fader says 1 fader, not 1 faders", async ({ page }) => {
    await login(page);
    try {
      await api(page, "group.put", { group: { id: "ui-one-fader", name: "Un seul fader", master: { level: 1 }, members: {} } });
      await api(page, "fader.put", { fader: { id: "ui-one-fader-f", name: "Fader seul", channels: [{ fixture: "spot", offset: 0 }], level: 0, dca: "ui-one-fader" } });
      await openPage(page, "Show", true);
      const row = page.getByRole("row").filter({ has: page.getByRole("button", { name: "Modifier Un seul fader", exact: true }) });
      await expect(row).toContainText(/1 fader(?!s)/);
    } finally {
      await api(page, "fader.delete", { id: "ui-one-fader-f", force: true }).catch(() => undefined);
      await api(page, "group.delete", { id: "ui-one-fader", force: true }).catch(() => undefined);
    }
  });

  test("the song title is a button: Tab reaches it and Enter selects the song", async ({ page }) => {
    const selected: string[] = [];
    await page.route("**/commands/song.select", (route) => {
      selected.push((route.request().postDataJSON() as { id: string }).id);
      return route.fulfill({ json: { result: { song: "chant" } } });
    });
    await open(page, "Chants");
    const section = page.locator("section.song", { hasText: "Chant test" });
    const title = section.locator("h2 button.song-name").first();
    await section.getByRole("button", { name: "Lecture Chant test", exact: true }).focus();
    await page.keyboard.press("Shift+Tab");
    await expect(title).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(() => selected).toEqual(["chant"]);
  });

  test("a note saved out of the search takes the focus back to the search field", async ({ page }) => {
    await open(page, "Notes");
    await api(page, "notes.set", { collection: "looks", id: "checker", notes: "répétition générale" });
    try {
      const search = page.getByRole("searchbox");
      await search.fill("répétition");
      const row = page.locator(".note-group li").filter({ has: page.locator("strong", { hasText: /^checker$/ }) });
      await row.getByRole("button", { name: /^répétition/ }).click();
      await row.getByRole("textbox").fill("concert");
      await row.getByRole("button", { name: "Enregistrer", exact: true }).click();
      await expect(row).toHaveCount(0);
      await expect(search).toBeFocused();
    } finally {
      await api(page, "notes.set", { collection: "looks", id: "checker", notes: "note de test" });
    }
  });

  test("another note opened while the search refreshes keeps its focus", async ({ page }) => {
    await open(page, "Notes");
    await api(page, "notes.set", { collection: "looks", id: "checker", notes: "répétition générale" });
    await api(page, "notes.set", { collection: "looks", id: "palette", notes: "répétition du soir" });
    try {
      const search = page.getByRole("searchbox");
      await search.fill("répétition");
      const rowOf = (name: string) => page.locator(".note-group li").filter({ has: page.locator("strong", { hasText: new RegExp(`^${name}$`) }) });
      const a = rowOf("checker");
      const b = rowOf("palette");
      await expect(b).toHaveCount(1);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route("**/commands/notes.search", async (route) => { await held; await route.continue(); }, { times: 1 });
      await a.getByRole("button", { name: /^répétition/ }).click();
      await a.getByRole("textbox").fill("concert");
      await Promise.all([page.waitForResponse("**/commands/notes.set"), a.getByRole("button", { name: "Enregistrer", exact: true }).click()]);
      // saved with the focus on its row; the search that follows is held: meanwhile, the other note is opened
      await b.getByRole("button", { name: /^répétition/ }).click();
      const bText = b.getByRole("textbox");
      await expect(bText).toBeFocused();
      release();
      await expect(a).toHaveCount(0);
      await expect(bText).toBeFocused();
    } finally {
      await api(page, "notes.set", { collection: "looks", id: "checker", notes: "note de test" });
      await api(page, "notes.set", { collection: "looks", id: "palette", notes: "" });
    }
  });

  test("snapshot recall keeps the keyboard focus on its button while it works", async ({ page }) => {
    await page.route("**/commands/snapshot.list", (route) => route.fulfill({ json: { result: [{ id: "trial", name: "Instantané test", looks: [], groups: {}, faders: {} }] } }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/commands/snapshot.recall", async (route) => {
      await gate;
      await route.fulfill({ json: { result: { looks: [], skipped: [] } } });
    });
    onDialog(page, (dialog) => dialog.accept());
    await open(page, "Show");
    const recall = page.locator(".snapshots tr").filter({ hasText: "Instantané test" }).getByRole("button", { name: "Rappeler", exact: true });
    await recall.focus();
    await page.keyboard.press("Enter");
    await expect(recall).toHaveAttribute("aria-busy", "true");
    await expect(recall).toBeFocused();
    release();
    await expect(recall).toHaveAttribute("aria-busy", "false");
    await expect(recall).toBeFocused();
  });

  test("an opened note puts the caret after its text", async ({ page }) => {
    const row = await note(page);
    await row.getByRole("button", { name: /^note de test/ }).click();
    const box = row.getByRole("textbox");
    await expect(box).toBeFocused();
    expect(await box.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd, el.value.length > 0])).toEqual([await box.evaluate((el: HTMLTextAreaElement) => el.value.length), await box.evaluate((el: HTMLTextAreaElement) => el.value.length), true]);
  });

  test("coming back to Chants shows the stage setlist again", async ({ page }) => {
    // nothing is published on the topic: only the read at mount can bring the state (and the server is not touched)
    await page.route("**/commands/song.state", (route) => route.fulfill({ json: { result: { follow: true, setlist: "trial", song: "chant" } } }));
    await page.route("**/commands/setlist.list", (route) => route.fulfill({ json: { result: [{ id: "trial", name: "Setlist test", songs: ["chant"] }] } }));
    await open(page, "Chants");
    await expect(page.getByLabel("Setlist", { exact: true })).toHaveValue("trial");
    await expect(page.locator("section.song.current")).toHaveCount(1);
    await openPage(page, "Show", true);
    await openPage(page, "Chants", true);
    await expect(page.getByLabel("Setlist", { exact: true })).toHaveValue("trial");
    await expect(page.locator("section.song.current")).toHaveCount(1);
    await page.getByLabel("Setlist", { exact: true }).selectOption({ label: "Tous les chants" });
    await expect(page.getByText("Setlist en régie : Setlist test", { exact: true })).toBeVisible();
  });

  test("with all songs shown, the stage setlist the controls act on is named", async ({ page }) => {
    await publishSongState(page, { follow: true, setlist: "trial" });
    await page.route("**/commands/setlist.list", (route) => route.fulfill({ json: { result: [{ id: "trial", name: "Setlist test", songs: ["chant"] }] } }));
    await open(page, "Chants");
    const named = page.getByText("Setlist en régie : Setlist test", { exact: true });
    await expect(page.getByLabel("Setlist", { exact: true })).toHaveValue("trial"); // the simulated state has arrived
    await expect(named).toHaveCount(0); // the selector says it
    await page.getByLabel("Setlist", { exact: true }).selectOption({ label: "Tous les chants" });
    await expect(named).toBeVisible();
  });

  test("keyboard editing focuses the note field and restores focus after save", async ({ page }) => {
    await page.route("**/commands/notes.set", (route) => route.fulfill({ json: { result: { notes: "note de test enregistrée" } } }));
    const row = await note(page);
    const button = row.getByRole("button", { name: /^note de test/ });
    await button.press("Enter");
    await expect(row.getByRole("textbox")).toBeFocused();
    await row.getByRole("button", { name: "Enregistrer" }).click();
    await expect(button).toBeFocused();
  });

  test("Escape and Cancel discard the note draft and restore focus", async ({ page }) => {
    const row = await note(page);
    const button = row.getByRole("button", { name: /^note de test/ });
    const textbox = row.getByRole("textbox");
    for (const cancel of [() => textbox.press("Escape"), () => row.getByRole("button", { name: "Annuler" }).click()]) {
      await button.press("Enter");
      await expect(textbox).toHaveValue(/^note de test/);
      await textbox.fill("Brouillon");
      await cancel();
      await expect(textbox).toHaveCount(0);
      await expect(button).toBeFocused();
    }
  });

  type SetlistRow = { id: string; name: string; songs: string[] };
  const stageSetlist = async (d: Desk) => ((await d.call("song.state")) as { setlist?: string }).setlist;
  /** Setlists made by a test: put, and at the end nothing on the stage and none of them left (they stay in « Récemment supprimés »). */
  const makeSetlists = async (desk: Desk, restore: Restore, setlists: { id: string; name: string }[]) => {
    restore("test setlists removed, none on the stage", async (d) => {
      await d.call("setlist.select", { id: "" });
      for (const { id } of setlists) await d.call("setlist.delete", { id });
      const left = ((await d.call("setlist.list")) as SetlistRow[]).map((s) => s.id);
      expect(left.filter((id) => setlists.some((s) => s.id === id))).toEqual([]);
      expect(await stageSetlist(d)).toBe(undefined);
    });
    for (const s of setlists) await desk.call("setlist.put", { setlist: { ...s, songs: [] } });
  };
  const setlistRow = (page: Page, name: string) => page.locator("section.setlist-list li", { hasText: name });

  test("« Retirer la setlist de la régie » puts the stage back to none, says so and keeps the focus on the selector", async ({ page, desk, restore }) => {
    await makeSetlists(desk, restore, [{ id: "ui-none", name: "Setlist à quitter" }]);
    await desk.call("setlist.select", { id: "ui-none" });
    await login(page);
    await openPage(page, "Chants", true);
    const selector = page.getByLabel("Setlist", { exact: true });
    await expect(selector).toHaveValue("ui-none");
    // not a choice of the selector (it would pass for « Tous les chants »): a button of its own
    await expect(selector.locator("option", { hasText: "Aucune setlist" })).toHaveCount(0);
    await page.getByRole("button", { name: "Retirer la setlist de la régie" }).click();
    await expect.poll(() => stageSetlist(desk)).toBe(undefined);
    await expect(selector).toHaveValue("");
    await expect(selector).toBeFocused();
    await expect(page.getByRole("status").filter({ hasText: "Plus de setlist en régie." })).toBeVisible();
    await expect(page.getByRole("button", { name: "Retirer la setlist de la régie" })).toHaveCount(0);
  });

  test("deleting a setlist that is not on the stage leaves the stage alone, with no setlist.select", async ({ page, desk, restore }) => {
    await makeSetlists(desk, restore, [{ id: "ui-keep", name: "Setlist en régie" }, { id: "ui-del", name: "Setlist à supprimer" }]);
    await desk.call("setlist.select", { id: "ui-keep" });
    await login(page);
    const selected: string[] = [];
    page.on("request", (r) => { if (r.url().includes("/commands/setlist.select")) selected.push(r.postData() ?? ""); });
    await openPage(page, "Chants", true);
    selected.length = 0;
    const selector = page.getByLabel("Setlist", { exact: true });
    const ask = page.locator(".ask-confirm");
    const del = page.getByRole("button", { name: "Supprimer la setlist « Setlist à supprimer »" });
    // the stage's row says so in one word, not by repeating its name
    await expect(setlistRow(page, "Setlist en régie")).toContainText("en régie");
    await expect(setlistRow(page, "Setlist en régie")).not.toContainText("Setlist en régie : ");
    await del.click();
    await expect(ask).toContainText("Setlist à supprimer");
    await expect(ask).toContainText("elle reste dans « Récemment supprimés »");
    await expect(ask).not.toContainText("C'est la setlist en régie");
    // « Annuler » : nothing is deleted
    await ask.getByRole("button", { name: "Annuler" }).click();
    await expect(ask).toHaveCount(0);
    await expect(selector.locator("option[value=ui-del]")).toHaveCount(1);
    await del.click();
    await pressYes(ask.getByRole("button", { name: "Supprimer", exact: true }));
    await expect(selector.locator("option[value=ui-del]")).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: "Setlist « Setlist à supprimer » supprimée." })).toBeVisible();
    expect(await stageSetlist(desk)).toBe("ui-keep");
    await expect(selector).toHaveValue("ui-keep");
    expect(selected).toEqual([]);
  });

  test("deleting the stage setlist warns, goes back to none, and comes back from « Récemment supprimés » (not on the stage)", async ({ page, desk, restore }) => {
    await makeSetlists(desk, restore, [{ id: "ui-stage", name: "Setlist de régie" }]);
    await desk.call("setlist.select", { id: "ui-stage" });
    await login(page);
    await openPage(page, "Chants", true);
    const selector = page.getByLabel("Setlist", { exact: true });
    const ask = page.locator(".ask-confirm");
    await page.getByRole("button", { name: "Supprimer la setlist « Setlist de régie »" }).click();
    await expect(ask).toContainText("C'est la setlist en régie : la régie repassera à « aucune setlist ».");
    await pressYes(ask.getByRole("button", { name: "Supprimer", exact: true }));
    await expect(selector.locator("option[value=ui-stage]")).toHaveCount(0);
    await expect.poll(() => stageSetlist(desk)).toBe(undefined);
    await expect(selector).toHaveValue("");
    // the bin, at the bottom of the page in a section, gives it back: in the list, not on the stage
    const bin = page.locator("section details.recently-deleted");
    await bin.locator("summary").click();
    await bin.locator("li", { hasText: "Setlist de régie" }).getByRole("button", { name: "Restaurer" }).click();
    await pressYes(ask.getByRole("button", { name: "Confirmer" }));
    await expect(selector.locator("option[value=ui-stage]")).toHaveCount(1);
    expect(await stageSetlist(desk)).toBe(undefined);
  });

  test("a setlist deleted while its editor is open closes the editor, so a save cannot bring it back", async ({ page, desk, restore }) => {
    await makeSetlists(desk, restore, [{ id: "ui-gone", name: "Setlist disparue" }, { id: "ui-gone2", name: "Setlist retirée d'ici" }]);
    await login(page);
    await openPage(page, "Chants", true);
    const editor = page.locator(".setlist-editor");
    // deleted by another client
    await page.getByRole("button", { name: "Modifier la setlist « Setlist disparue »" }).click();
    await expect(editor).toBeVisible();
    await desk.call("setlist.delete", { id: "ui-gone" });
    await expect(editor).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: "Setlist « Setlist disparue » supprimée : son éditeur est fermé." })).toBeVisible();
    expect(((await desk.call("setlist.list")) as SetlistRow[]).map((s) => s.id)).not.toContain("ui-gone");
    // deleted from the list while it is open
    await page.getByRole("button", { name: "Modifier la setlist « Setlist retirée d'ici »" }).click();
    await expect(editor).toBeVisible();
    await page.getByRole("button", { name: "Supprimer la setlist « Setlist retirée d'ici »" }).click();
    await pressYes(page.locator(".ask-confirm").getByRole("button", { name: "Supprimer", exact: true }));
    await expect(editor).toHaveCount(0);
    expect(((await desk.call("setlist.list")) as SetlistRow[]).map((s) => s.id)).not.toContain("ui-gone2");
  });

  test("the pencil of a row brings its editor into view on its name, and asks before dropping a modified draft", async ({ page, desk, restore }) => {
    await makeSetlists(desk, restore, [{ id: "ui-edit-a", name: "Brouillon A" }, { id: "ui-edit-b", name: "Brouillon B" }]);
    await login(page);
    await page.setViewportSize({ width: 390, height: 500 });
    await openPage(page, "Chants", true);
    const editor = page.locator(".setlist-editor");
    const name = editor.getByLabel("Nom");
    await page.getByRole("button", { name: "Modifier la setlist « Brouillon A »" }).click();
    await expect(editor).toBeInViewport();
    await expect(name).toBeFocused();
    await expect(name).toHaveValue("Brouillon A");
    // an untouched draft is replaced without a question
    await page.getByRole("button", { name: "Modifier la setlist « Brouillon B »" }).click();
    await expect(name).toHaveValue("Brouillon B");
    // a modified one is not: « Annuler » keeps it, « Abandonner » drops it
    await name.fill("Brouillon B modifié");
    const ask = page.locator(".ask-confirm");
    await page.getByRole("button", { name: "Modifier la setlist « Brouillon A »" }).click();
    await expect(ask).toContainText("Abandonner les modifications de la setlist « Brouillon B modifié » ?");
    await ask.getByRole("button", { name: "Annuler" }).click();
    await expect(name).toHaveValue("Brouillon B modifié");
    await page.getByRole("button", { name: "Modifier la setlist « Brouillon A »" }).click();
    await pressYes(ask.getByRole("button", { name: "Abandonner" }));
    await expect(name).toHaveValue("Brouillon A");
    await expect(name).toBeFocused();
  });

  test("after a delete from the list the focus goes to the next row, else the previous, else the section title", async ({ page, desk, restore }) => {
    const mine = [{ id: "ui-foc-a", name: "Foc A" }, { id: "ui-foc-b", name: "Foc B" }, { id: "ui-foc-c", name: "Foc C" }];
    await makeSetlists(desk, restore, mine);
    await login(page);
    // only these three are listed: the shared server may hold the setlists of other specs
    await page.route("**/commands/setlist.list", async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { result: SetlistRow[] };
      await route.fulfill({ response, json: { ...body, result: body.result.filter((s) => mine.some((m) => m.id === s.id)) } });
    });
    await openPage(page, "Chants", true);
    const list = page.locator("section.setlist-list");
    const rowButton = (id: string) => page.locator(`[data-setlist="${id}"] button`).first();
    const remove = async (name: string) => {
      await page.getByRole("button", { name: `Supprimer la setlist « ${name} »` }).click();
      await pressYes(page.locator(".ask-confirm").getByRole("button", { name: "Supprimer", exact: true }));
    };
    const order = (await Promise.all(mine.map((m) => rowButton(m.id).evaluate((b) => Array.from(b.closest("ul")!.children).indexOf(b.closest("li")!))))).map((index, i) => ({ index, ...mine[i]! })).sort((a, b) => a.index - b.index);
    const [first, second, third] = order as [(typeof order)[number], (typeof order)[number], (typeof order)[number]];
    await remove(second.name);
    await expect(rowButton(third.id)).toBeFocused(); // the next row, not the previous one
    await remove(third.name);
    await expect(rowButton(first.id)).toBeFocused(); // nothing after it: the previous one
    await remove(first.name);
    await expect(list.getByRole("heading", { name: "Setlists" })).toBeFocused(); // none left: the title
  });

  test("a status or an error of the last action does not outlive the next one", async ({ page, desk, restore }) => {
    await makeSetlists(desk, restore, [{ id: "ui-msg-a", name: "Message A" }, { id: "ui-msg-b", name: "Message B" }]);
    await desk.call("setlist.select", { id: "ui-msg-b" });
    await login(page);
    await openPage(page, "Chants", true);
    const ask = page.locator(".ask-confirm");
    const sure = () => pressYes(ask.getByRole("button", { name: "Supprimer", exact: true }));
    // a refused delete shows an error ...
    let refuse = true;
    await page.route("**/commands/setlist.delete", (route) => (refuse ? route.fulfill({ status: 500, json: { error: "refus d'essai" } }) : route.continue()));
    await page.getByRole("button", { name: "Supprimer la setlist « Message A »" }).click();
    await sure();
    await expect(page.getByRole("alert").filter({ hasText: "refus d'essai" })).toBeVisible();
    // ... which the next try that works takes away, with the status of the first one
    refuse = false;
    await page.getByRole("button", { name: "Supprimer la setlist « Message A »" }).click();
    await sure();
    await expect(page.getByRole("alert").filter({ hasText: "refus d'essai" })).toHaveCount(0);
    const status = page.locator(".songs .bar").getByRole("status");
    await expect(status).toContainText("Setlist « Message A » supprimée.");
    // the next action clears the status before its own
    await page.route("**/commands/setlist.select", (route) => route.fulfill({ status: 500, json: { error: "refus de retrait" } }));
    await page.getByRole("button", { name: "Retirer la setlist de la régie" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "refus de retrait" })).toBeVisible();
    await expect(status).not.toContainText("Message A");
  });

  test("the list of setlists has no bullets, aligned rows and finger-sized buttons on a phone", async ({ page, desk, restore }) => {
    await makeSetlists(desk, restore, [{ id: "ui-css-a", name: "Mise en page A" }]);
    await login(page);
    await page.setViewportSize({ width: 375, height: 800 });
    await openPage(page, "Chants", true);
    const list = page.locator("section.setlist-list");
    await expect(list.locator("ul")).toHaveCSS("list-style-type", "none");
    const row = setlistRow(page, "Mise en page A");
    for (const button of await row.getByRole("button").all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const [edit, remove] = await Promise.all([row.getByRole("button", { name: /Modifier/ }).boundingBox(), row.getByRole("button", { name: /Supprimer/ }).boundingBox()]);
    expect(Math.abs(edit!.y + edit!.height / 2 - (remove!.y + remove!.height / 2))).toBeLessThan(2); // on one line, centred together
    expect(remove!.x + remove!.width).toBeLessThanOrEqual(375);
  });

  test("saving an editor whose setlist another client deleted is refused by the server: the editor closes and says so, nothing is recreated", async ({ page, desk, restore }) => {
    await makeSetlists(desk, restore, [{ id: "ui-race", name: "Setlist disputée" }]);
    await login(page);
    await openPage(page, "Chants", true);
    // the page keeps listing it, as if the news of the delete had not reached it yet
    const before = (await desk.call("setlist.list")) as SetlistRow[];
    await page.route("**/commands/setlist.list", (route) => route.fulfill({ json: { ok: true, result: before } }));
    const editor = page.locator(".setlist-editor");
    await page.getByRole("button", { name: "Modifier la setlist « Setlist disputée »" }).click();
    await editor.getByLabel("Nom").fill("Setlist disputée, modifiée");
    await desk.call("setlist.delete", { id: "ui-race" });
    await editor.getByRole("button", { name: "Enregistrer" }).click();
    await expect(editor).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: "Setlist « Setlist disputée » supprimée : son éditeur est fermé." })).toBeVisible();
    expect(((await desk.call("setlist.list")) as SetlistRow[]).map((s) => s.id)).not.toContain("ui-race");
  });

  test("a late list that shows a setlist deleted, read before it was restored, does not close its editor", async ({ page, desk, restore }) => {
    await makeSetlists(desk, restore, [{ id: "ui-late", name: "Setlist rendue" }]);
    await login(page);
    await openPage(page, "Chants", true);
    const editor = page.locator(".setlist-editor");
    await page.getByRole("button", { name: "Modifier la setlist « Setlist rendue »" }).click();
    await expect(editor).toBeVisible();
    // the first list read after the delete is answered late, after the restore
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reads = 0;
    await page.route("**/commands/setlist.list", async (route) => {
      if (++reads !== 1) return route.continue();
      const response = await route.fetch(); // what the server says now: without it
      await gate;
      await route.fulfill({ response });
    });
    await desk.call("setlist.delete", { id: "ui-late" });
    await expect.poll(() => reads).toBe(1);
    const gone = ((await desk.call("history.deleted", { collection: "setlists" })) as { id: string; stamp: string }[]).find((x) => x.id === "ui-late")!;
    await desk.call("history.restore", { collection: "setlists", id: "ui-late", stamp: gone.stamp });
    release();
    await expect.poll(() => reads).toBeGreaterThanOrEqual(2);
    await expect(page.getByRole("button", { name: "Modifier la setlist « Setlist rendue »" })).toBeVisible();
    await expect(editor).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "son éditeur est fermé" })).toHaveCount(0);
  });

  test("a new setlist draft thrown away does not come back in the next one", async ({ page, desk }) => {
    await login(page);
    await openPage(page, "Chants", true);
    const editor = page.locator(".setlist-editor");
    const add = page.getByRole("button", { name: "+ Nouvelle setlist" });
    await add.click();
    await editor.getByLabel("Nom").fill("Brouillon rejeté");
    await add.click();
    await pressYes(page.locator(".ask-confirm").getByRole("button", { name: "Abandonner" }));
    await expect(editor.getByLabel("Nom")).toHaveValue("");
    await expect(editor.getByLabel("Nom")).toBeFocused();
    expect(((await desk.call("setlist.list")) as SetlistRow[]).map((s) => s.name)).not.toContain("Brouillon rejeté");
  });

  test("deleting a setlist leaves the songs filter as the user chose it", async ({ page, desk, restore }) => {
    await makeSetlists(desk, restore, [{ id: "ui-filter-a", name: "Filtre A" }, { id: "ui-filter-b", name: "Filtre B" }]);
    await desk.call("setlist.select", { id: "ui-filter-a" });
    await login(page);
    await openPage(page, "Chants", true);
    const selector = page.getByLabel("Setlist", { exact: true });
    await selector.selectOption({ label: "Tous les chants" });
    await expect(selector).toHaveValue("");
    await page.getByRole("button", { name: "Supprimer la setlist « Filtre B »" }).click();
    await pressYes(page.locator(".ask-confirm").getByRole("button", { name: "Supprimer", exact: true }));
    await expect(selector.locator("option[value=ui-filter-b]")).toHaveCount(0);
    await expect(selector).toHaveValue(""); // still « Tous les chants »
    expect(await stageSetlist(desk)).toBe("ui-filter-a");
  });

  test("the pencil of the setlist already open brings its editor back into view on its name, draft kept", async ({ page, desk, restore }) => {
    await makeSetlists(desk, restore, [{ id: "ui-again", name: "Déjà ouverte" }]);
    await login(page);
    await page.setViewportSize({ width: 390, height: 320 });
    await openPage(page, "Chants", true);
    const editor = page.locator(".setlist-editor");
    const name = editor.getByLabel("Nom");
    const pencil = page.getByRole("button", { name: "Modifier la setlist « Déjà ouverte »" });
    await pencil.click();
    await name.fill("Déjà ouverte, brouillon");
    // out of view, and the focus elsewhere
    await page.locator("section.setlist-list").scrollIntoViewIfNeeded();
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await expect(editor).not.toBeInViewport();
    await pencil.click();
    await expect(editor).toBeInViewport();
    await expect(name).toBeFocused();
    await expect(name).toHaveValue("Déjà ouverte, brouillon");
    await expect(page.locator(".ask-confirm")).toHaveCount(0);
  });

  test("selecting an empty setlist keeps it chosen in the selector", async ({ page, desk, restore }) => {
    await makeSetlists(desk, restore, [{ id: "ui-empty", name: "Setlist vide d'essai" }]);
    await login(page);
    await openPage(page, "Chants", true);
    const selector = page.getByLabel("Setlist", { exact: true });
    await expect(selector.locator("option[value=ui-empty]")).toHaveCount(1);
    await selector.selectOption("ui-empty");
    await expect(selector).toHaveValue("ui-empty");
    await expect(page.locator("section.song")).toHaveCount(0);
    expect(await stageSetlist(desk)).toBe("ui-empty");
    // the teardown above takes it off the stage and out of the list, and checks it
  });
});

// ---- writes and reads that overtake each other, and typed names said as typed

test("manual calibration: nothing is aimed, measured nor applied while a write of the correction pad is on its way", async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await login(page);
  const spot = await calSetup(page);
  const aims = calCalls(page, "position.aim");
  const corrections = calCalls(page, "calibration.correct");
  let open: () => void = () => undefined;
  try {
    const box = await calOpenManual(page);
    const pad = box.locator(".calibration-pad .xy .pad");
    const aim = box.getByRole("button", { name: "Viser de nouveau" });
    const measure = box.getByRole("button", { name: "Mesurer l'écart" });
    const apply = box.getByRole("button", { name: "Appliquer" });
    await expect.poll(() => calManual(page)).not.toBeNull();
    await pad.focus();
    const center = (await calManual(page))!;
    await pad.press("ArrowRight");
    await expect.poll(async () => (await calManual(page))!.pan).not.toBe(center.pan);
    await page.waitForTimeout(1200); // the page has read the head back: the gap measured now is not stale
    await measure.click();
    await expect(apply).toBeEnabled();
    const gate = new Promise<void>((resolve) => { open = resolve; });
    await page.route("**/api/plugins/light/commands/position.set", async (route) => {
      await gate;
      await route.continue();
    });
    const wrote = page.waitForRequest("**/api/plugins/light/commands/position.set");
    await pad.press("ArrowRight");
    await wrote;
    const before = { aims: aims(), corrections: corrections() };
    for (const button of [apply, measure, aim]) {
      await expect(button).toBeDisabled();
      await button.dispatchEvent("click"); // aria-disabled: a finger presses it anyway
    }
    await page.waitForTimeout(300);
    expect({ aims: aims(), corrections: corrections() }).toEqual(before);
    // another height, another mark: the pad goes away with its write still out, and the buttons come back once it lands
    await box.getByLabel("Hauteur z (m)").fill("0,5");
    await expect(box.locator(".calibration-pad")).toHaveCount(0);
    const first = box.getByRole("button", { name: "Viser le repère" });
    await expect(first).toBeDisabled();
    open();
    await expect(first).toBeEnabled();
  } finally {
    open();
    await page.unrouteAll({ behavior: "wait" });
    await calRestore(page, spot);
  }
});

test("motion heads: a first read of a pad's heads that failed on the server is tried again", async ({ page }) => {
  await login(page);
  await openPage(page, "Réglages");
  await expect(page.locator(".xy")).toHaveCount(0);
  let down = true;
  let failed = 0;
  let answered = 0;
  // every read fails as behind a proxy while the page settles; the link stays up and no command is sent
  await page.route("**/api/plugins/light/commands/position.list", async (route) => {
    if (down) {
      failed++;
      await route.fulfill({ status: 502, contentType: "text/plain", body: "bad gateway" });
      return;
    }
    answered++;
    await route.continue();
  });
  try {
    await openPage(page, "Live");
    const xy = page.locator(".cell .xy").first();
    await expect(xy).toBeVisible();
    await expect.poll(() => failed).toBeGreaterThan(0);
    await page.waitForTimeout(1500);
    await expect(xy.getByTestId("xy-sent-dot")).toHaveCount(0);
    down = false;
    await expect(xy.getByTestId("xy-sent-dot").first()).toBeVisible({ timeout: 6000 });
    expect(answered).toBeGreaterThan(0);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("motion lock: a read of the state made before a freeze never writes over it", async ({ page }) => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let held = 0;
  let delivered = 0;
  // every read of the state is answered by the server at once (before the freeze) and delivered late
  await page.route("**/api/plugins/light/state", async (route) => {
    const response = await route.fetch();
    held++;
    await gate;
    await route.fulfill({ response });
    delivered++;
  });
  const main = page.getByTestId("motion-lock-bar").locator(".motion-lock-main");
  try {
    await login(page);
    await expect.poll(() => held).toBeGreaterThan(0);
    await page.waitForTimeout(1500); // the live link is up and its topics taken
    await asDesk(page, "motion.freeze", { level: "soft" });
    await expect(main).toHaveText("🔒 Figées"); // heard on the topic, no read delivered yet
    // the server says a change again within a second (its periodic look at the state): after that the topic stays silent
    await page.waitForTimeout(2000);
    expect(delivered).toBe(0);
    const stale = held;
    release();
    await expect.poll(() => delivered).toBeGreaterThanOrEqual(stale);
    await page.waitForTimeout(500);
    await expect(main).toHaveText("🔒 Figées");
  } finally {
    release();
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await asDesk(page, "motion.unfreeze");
  }
});

/** A name holding what String.replace reads as « the placeholder » and « what follows it » when given as a string. */
const ODD_NAME = "Prix $& $'";

test("a folder is named as typed in the question that disbands it", async ({ page }) => {
  await login(page);
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  await api(page, "look.put", { look: folderLook("odd-folder", "Look rangé", [`dossier:${ODD_NAME}`], canvas) });
  try {
    await openPage(page, "Show", true);
    await page.locator("tr.group-row", { hasText: "Prix" }).click({ button: "right" });
    await page.getByRole("dialog", { name: "Dossier", exact: true }).getByRole("button", { name: "Dissoudre" }).click();
    await expect(page.locator(".ask-confirm")).toContainText(`le dossier « ${ODD_NAME} » et`);
  } finally {
    await api(page, "look.delete", { id: "odd-folder", force: true });
  }
});

test("live: a channel fader's ranges are named after the fader as typed", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await api(page, "venue.fixture.put", { fixture: modePar() });
  await api(page, "fader.put", { fader: { id: "odd-fader", name: ODD_NAME, channels: [{ fixture: "mode-par", offset: 4 }], level: 0.2 } });
  await api(page, "dashboard.put", { dashboard: { id: "odd-live", name: "Noms", columns: 12, widgets: [{ id: "odd", kind: "channel-fader", target: "odd-fader", x: 0, y: 0, w: 3, h: 4 }] } });
  try {
    await page.reload();
    await page.locator(".dash-top .bar .tab", { hasText: "Noms" }).click();
    await expect(page.locator('[data-widget="odd"] ol.range-ladder')).toHaveAttribute("aria-label", `Plages de ${ODD_NAME}`);
  } finally {
    await api(page, "dashboard.delete", { id: "odd-live", force: true });
    await api(page, "fader.delete", { id: "odd-fader", force: true });
    await api(page, "venue.fixture.delete", { id: "mode-par", force: true });
  }
});

test("venue: the patch form names the appareil in the way as typed", async ({ page }) => {
  await login(page);
  await api(page, "venue.fixture.put", { fixture: modePar({ id: "odd-par", name: ODD_NAME, address: 300 }) });
  try {
    await openPage(page, "Lieu");
    const form = page.locator("section", { has: page.getByRole("heading", { name: "Ajouter un appareil" }) });
    await form.getByRole("searchbox", { name: "Rechercher", exact: true }).fill("Mode Par");
    await form.getByRole("combobox", { name: "Définition" }).selectOption("Test|Mode Par");
    await form.getByRole("region", { name: "Mode", exact: true }).getByRole("button", { name: /^6 Channel/ }).click();
    await form.getByRole("spinbutton", { name: "Univers" }).fill("2");
    await form.getByRole("spinbutton", { name: "Adresse" }).fill("300");
    await expect(form.locator("#add-fixture-state")).toContainText(ODD_NAME);
  } finally {
    await api(page, "venue.fixture.delete", { id: "odd-par", force: true });
  }
});

test("venue plan: the panel names the look holding a channel higher as typed", async ({ page }) => {
  await login(page, "9999");
  await api(page, "venue.fixture.put", { fixture: modePar({ position: { x: 2, y: 1, z: 4 } }) });
  const canvas = ((await api(page, "venue.canvas.list")) as { id: string }[])[0]!.id;
  await api(page, "look.put", { look: { id: "odd-hold", name: ODD_NAME, canvas, technique: { kind: "plat", color: "#000000" }, channels: { targets: [{ fixture: "mode-par", offset: 4 }], steps: [[230]] } } });
  try {
    await openPage(page, "Lieu");
    await page.evaluate('document.querySelector(".stage-plan")?.scrollIntoView({ block: "center" })');
    const body = page.locator('.stage-plan g.fixture[data-fixture="mode-par"]').first();
    await openFixturePanel(page, body);
    const panel = page.locator(".fixture-panel");
    await api(page, "look.go", { id: "odd-hold" });
    await panel.getByRole("button", { name: /^Program : / }).click();
    await page.getByRole("dialog", { name: /^Program — / }).getByRole("button", { name: /^Auto 1/ }).click();
    await expect(panel.getByRole("status").filter({ hasText: "plus haut" })).toContainText(`« ${ODD_NAME} » tient ce canal`);
  } finally {
    await api(page, "look.stop", { id: "odd-hold" });
    await api(page, "look.delete", { id: "odd-hold", force: true });
    for (const f of (await api(page, "fader.list")) as { id: string; channels: { fixture: string }[] }[]) if (f.channels.some((c) => c.fixture === "mode-par")) await api(page, "fader.delete", { id: f.id, force: true });
    await api(page, "venue.fixture.delete", { id: "mode-par", force: true });
  }
});
