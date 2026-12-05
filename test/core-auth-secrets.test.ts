import { expect } from "chai";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthService, signedInView } from "../src/core/auth.js";
import { ConfigStore } from "../src/core/config-store.js";
import { EventBus } from "../src/core/event-bus.js";
import { Gateway } from "../src/core/gateway.js";
import type { HttpError } from "../src/core/http-errors.js";
import { PasskeyService, type StoredPasskey } from "../src/core/passkeys.js";

const status = (fn: () => unknown): number => {
  try {
    fn();
    return 200;
  } catch (error) {
    return (error as HttpError).status;
  }
};
const settled = async (promise: Promise<unknown>): Promise<number> => {
  try {
    await promise;
    return 204;
  } catch (error) {
    return (error as HttpError).status;
  }
};
// test values only
const PASSWORD = "mot-de-passe-de-test";
const OTHER = "autre-valeur-de-test";

/** A success gives back the tries spent on the account signed into, never those spent on another one. */
describe("failed sign-ins and the account they target", () => {
  let now = 0;
  let auth: AuthService;
  beforeEach(async () => {
    now = 1_000_000;
    auth = new AuthService("master", undefined, () => now);
    await auth.setPin("regisseur", "1234");
    await auth.setPin("benevole", "5678");
  });

  it("does not let one's own PIN buy new guesses at someone else's", () => {
    const seen: number[] = [];
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 4; i++) seen.push(status(() => auth.login("0000", "regisseur", "a")));
      seen.push(status(() => auth.login("5678", "benevole", "a")));
    }
    expect(seen.slice(0, 7)).to.deep.equal([401, 401, 401, 401, 200, 401, 429]);
    expect(seen.slice(7).every((s) => s === 429)).to.equal(true);
  });
});

describe("failed sign-ins: what a success gives back", () => {
  let auth: AuthService;
  beforeEach(async () => {
    auth = new AuthService("master", undefined, () => 1_000_000);
    await auth.setPin("regisseur", "1234");
    await auth.setPassword("benevole", PASSWORD);
  });

  it("nothing of the tries aimed at no account: a PIN alone could be anyone's", () => {
    for (let i = 0; i < 4; i++) expect(status(() => auth.login("0000", undefined, "a"))).to.equal(401);
    auth.login("1234", "regisseur", "a");
    expect(status(() => auth.login("0000", "no-such-user", "a"))).to.equal(401);
    expect(status(() => auth.login("1234", "regisseur", "a"))).to.equal(429);
  });

  it("works across kinds: a password signed in with buys nothing against a PIN", () => {
    for (let i = 0; i < 4; i++) expect(status(() => auth.login("0000", "regisseur", "a"))).to.equal(401);
    auth.loginWithPassword(PASSWORD, "benevole", "a");
    expect(status(() => auth.login("0000", "regisseur", "a"))).to.equal(401);
    expect(status(() => auth.loginWithPassword(PASSWORD, "benevole", "a"))).to.equal(429);
    expect(auth.loginWithPassword(PASSWORD, "benevole", "b").user.id).to.equal("benevole");
  });

  it("locks the address that fails, never the account for the others", () => {
    for (let i = 0; i < 5; i++) expect(status(() => auth.loginWithPassword(OTHER, "benevole", "attacker"))).to.equal(401);
    expect(status(() => auth.loginWithPassword(OTHER, "benevole", "attacker"))).to.equal(429);
    expect(auth.loginWithPassword(PASSWORD, "benevole", "tablet").user.id).to.equal("benevole");
    expect(auth.login("1234", "regisseur", "tablet").user.id).to.equal("regisseur");
  });
});

describe("PIN or password", () => {
  const configured = async () => {
    const file = join(mkdtempSync(join(tmpdir(), "light-secrets-")), "config.json");
    writeFileSync(file, JSON.stringify({ version: 1, server: { authToken: "master" }, plugins: {} }));
    const store = new ConfigStore({ filePath: file });
    await store.load();
    return { file, store };
  };

  it("keeps one of the two per account, hashed, across a restart", async () => {
    const { file, store } = await configured();
    const auth = new AuthService("master", store);
    const user = await auth.addUser({ name: "Operator", role: "regisseur", pin: "4321" });
    expect(user).to.include({ hasPin: true, hasPassword: false });
    await auth.setPassword(user.id, PASSWORD);
    expect(auth.userById(user.id)).to.include({ hasPin: false, hasPassword: true });
    expect(status(() => auth.login("4321", user.id))).to.equal(401);
    const saved = readFileSync(file, "utf8");
    expect(saved).to.not.include(PASSWORD).and.not.include("pinHash");
    expect(saved).to.match(/"passwordHash": ?"scrypt:/);
    const again = new AuthService("master", store);
    const session = again.loginWithPassword(PASSWORD, user.id);
    expect(signedInView(session.role, session.user).user).to.deep.equal({ id: user.id, name: "Operator", secret: "password" });
    expect(again.loginUsers()).to.deep.equal([{ id: user.id, name: "Operator", secret: "password" }]);
    await again.setPin(user.id, "4321");
    expect(again.userById(user.id)).to.include({ hasPin: true, hasPassword: false });
    expect(status(() => again.loginWithPassword(PASSWORD, user.id))).to.equal(401);
    // removing the kind an account does not have leaves the other
    await again.setPassword(user.id, null);
    expect(again.userById(user.id)).to.include({ hasPin: true });
    await again.setPin(user.id, null);
    expect(again.loginUsers()).to.deep.equal([]);
  });

  it("bounds a password to 8..128 characters, whatever its composition", async () => {
    const auth = new AuthService("master");
    const { id } = await auth.addUser({ name: "Operator", role: "regisseur" });
    for (const bad of ["court77", "x".repeat(129), "x".repeat(100_000)]) expect(await settled(auth.setPassword(id, bad))).to.equal(400);
    expect(await settled(auth.setPassword(id, "x".repeat(128)))).to.equal(204);
    expect(await settled(auth.setPassword(id, "é".repeat(8)))).to.equal(204);
    expect(auth.loginWithPassword("é".normalize("NFD").repeat(8), id).user.id).to.equal(id);
    expect(await settled(auth.addUser({ name: "Both", role: "regisseur", pin: "4321", password: PASSWORD }))).to.equal(400);
    expect(auth.users()).to.have.length(1);
    // a refused secret leaves no half-made user behind
    expect(await settled(auth.setPassword("lecture", "court77"))).to.equal(400);
    expect(auth.userById("lecture")).to.equal(undefined);
  });

  it("asks no uniqueness of a password, and never matches one sent as a PIN", async () => {
    const auth = new AuthService("master");
    await auth.setPassword("regisseur", "12345678");
    expect(await settled(auth.setPassword("benevole", "12345678"))).to.equal(204);
    expect(await settled(auth.setPin("lecture", "12345678"))).to.equal(204);
    expect(auth.login("12345678").user.id).to.equal("lecture");
    expect(status(() => auth.login("12345678", "regisseur"))).to.equal(401);
    expect(status(() => auth.loginWithPassword("12345678", "lecture"))).to.equal(401);
    expect(status(() => auth.loginWithPassword("12345678", "no-such-user"))).to.equal(401);
  });

  it("counts every change of one's own secret, of either kind, in the same tries", async () => {
    const auth = new AuthService("master", undefined, () => 1_000_000);
    await auth.setPin("regisseur", "1234");
    await auth.setPassword("lecture", PASSWORD);
    await auth.setPin("benevole", "5678");
    for (let i = 0; i < 6; i++) expect(await settled(auth.setOwnSecret("benevole", "password", "court77", "a", "5678"))).to.equal(400);
    expect(await settled(auth.setOwnSecret("benevole", "password", PASSWORD, "a", "5678"))).to.equal(204); // someone else's: nothing shows
    for (let i = 0; i < 4; i++) expect(await settled(auth.setOwnSecret("benevole", "pin", "1234", "a", PASSWORD))).to.equal(409);
    expect(await settled(auth.setOwnSecret("benevole", "password", OTHER, "a", PASSWORD))).to.equal(429);
    expect(await settled(auth.setOwnSecret("benevole", "pin", "2468", "b", PASSWORD))).to.equal(429);
    expect(auth.loginWithPassword(PASSWORD, "benevole", "a").user.id).to.equal("benevole");
  });

  it("leaves the security keys of an account as they are", async () => {
    const auth = new AuthService("master");
    const keys = new PasskeyService(undefined, undefined);
    const key: StoredPasskey = { id: "test-key", userId: "regisseur", publicKey: "AA", counter: 0, name: "Test", rpId: "localhost", createdAt: "2026-01-01T00:00:00.000Z" };
    await auth.setPin("regisseur", "1234");
    keys.loadInstallationCredentials([key]);
    expect(keys.count("regisseur")).to.equal(1);
    await auth.setPassword("regisseur", PASSWORD);
    expect(keys.count("regisseur")).to.equal(1);
    expect(auth.openSession("regisseur").user).to.include({ hasPassword: true });
  });

  it("signs in and changes secrets over HTTP, without ever answering or logging one", async () => {
    const auth = new AuthService("master");
    await auth.setPin("regisseur", "1234");
    const gateway = new Gateway({ plugins: [], eventBus: new EventBus(), auth, port: 0 });
    const server = gateway.app.listen(0, "127.0.0.1");
    await new Promise<void>((ok) => server.once("listening", () => ok()));
    const logged: unknown[] = [];
    const real = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = (...args: unknown[]) => void logged.push(...args);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const send = async (method: string, path: string, body: unknown, bearer = "master") => {
        const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
        return { status: res.status, text: await res.text() };
      };
      expect((await send("PUT", "/api/auth/users/regisseur/password", { password: PASSWORD })).status).to.equal(204);
      expect((await send("POST", "/api/auth/login", { password: PASSWORD })).status).to.equal(400);
      expect((await send("POST", "/api/auth/login", { pin: "1234", password: PASSWORD, user: "regisseur" })).status).to.equal(400);
      expect((await send("POST", "/api/auth/login", { pin: PASSWORD, user: "regisseur" })).status).to.equal(401);
      const signedIn = await send("POST", "/api/auth/login", { password: PASSWORD, user: "regisseur" });
      expect(signedIn.status).to.equal(200);
      const { token } = JSON.parse(signedIn.text) as { token: string };
      expect((await send("PUT", "/api/auth/me/password", { password: OTHER, current: PASSWORD }, token)).status).to.equal(204);
      expect((await send("PUT", "/api/auth/me/pin", { pin: "2468", current: OTHER }, token)).status).to.equal(204);
      expect(auth.userById("regisseur")).to.include({ hasPin: true, hasPassword: false });
      const made = await send("POST", "/api/auth/users", { name: "Operator", role: "regisseur", password: PASSWORD });
      expect(made.status).to.equal(201);
      const listed = await send("GET", "/api/auth/users", undefined);
      const unreadable = await send("POST", "/api/auth/login", `{"password":"${PASSWORD}"`);
      expect(unreadable.status).to.equal(400);
      for (const text of [signedIn.text, made.text, listed.text, unreadable.text]) expect(text).to.not.include(PASSWORD).and.not.include("scrypt:");
      expect(logged.map(String).join(" ")).to.not.include(PASSWORD);
    } finally {
      Object.assign(console, real);
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
    }
  });
});
