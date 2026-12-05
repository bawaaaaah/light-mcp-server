import { expect } from "chai";
import type { AddressInfo } from "node:net";
import { AuthService } from "../src/core/auth.js";
import { EventBus } from "../src/core/event-bus.js";
import { Gateway } from "../src/core/gateway.js";
import type { HttpError } from "../src/core/http-errors.js";

// test values only
const PASSWORD = "mot-de-passe-de-test";
const OTHER = "autre-valeur-de-test";

const settled = async (promise: Promise<unknown>): Promise<number> => {
  try {
    await promise;
    return 204;
  } catch (error) {
    return (error as HttpError).status;
  }
};
const status = (fn: () => unknown): number => {
  try {
    fn();
    return 200;
  } catch (error) {
    return (error as HttpError).status;
  }
};

/** Changing or removing one's own secret asks for the old one (docs/architecture.md, « Authentification et rôles »). */
describe("one's own secret: the old one is asked", () => {
  let now = 0;
  let auth: AuthService;
  beforeEach(async () => {
    now = 1_000_000;
    auth = new AuthService("master", undefined, () => now);
    await auth.setPin("regisseur", "1234");
    await auth.setPin("benevole", "5678");
    await auth.setPassword("lecture", PASSWORD);
  });
  const own = (user: string, kind: "pin" | "password", value: string | null, current?: string, client = "a") =>
    settled(auth.setOwnSecret(user, kind, value, client, current));

  it("refuses a change or a removal without it, or with a wrong one, and keeps the secret", async () => {
    expect(await own("benevole", "pin", "2468")).to.equal(400);
    expect(await own("benevole", "pin", null)).to.equal(400);
    expect(await own("benevole", "pin", "2468", "0000")).to.equal(403);
    expect(await own("benevole", "password", OTHER, PASSWORD)).to.equal(403); // someone else's secret
    expect(await own("benevole", "pin", null, "1234")).to.equal(403);
    expect(auth.login("5678", "benevole").user.id).to.equal("benevole");
  });

  it("accepts the old one, whichever kind the account holds, to change kind or remove", async () => {
    expect(await own("benevole", "password", OTHER, "5678")).to.equal(204);
    expect(await own("benevole", "pin", "2468", OTHER)).to.equal(204);
    expect(await own("benevole", "pin", null, "2468")).to.equal(204);
    expect(auth.userById("benevole")).to.include({ hasPin: false, hasPassword: false });
  });

  it("lets an account without a secret (keys only) set one, and never asks an administrator for another's", async () => {
    const user = await auth.addUser({ name: "Clé seule", role: "lecture" });
    expect(await own(user.id, "pin", "2468")).to.equal(204);
    expect(await own(user.id, "pin", "3579")).to.equal(400); // it has one now
    await auth.setPin("benevole", "9753");
    await auth.setPassword("benevole", OTHER);
    expect(auth.loginWithPassword(OTHER, "benevole").user.id).to.equal("benevole");
  });

  it("refuses to remove the kind the account does not hold, instead of answering as done", async () => {
    expect(await own("benevole", "password", null, "0000")).to.equal(403); // the old secret first
    expect(await own("benevole", "password", null, "5678")).to.equal(409);
    expect(await own("lecture", "pin", null, PASSWORD)).to.equal(409);
    expect(auth.userById("benevole")).to.include({ hasPin: true });
    expect(auth.userById("lecture")).to.include({ hasPassword: true });
  });

  it("never says whether a PIN is taken before the old secret is proven", async () => {
    expect(await own("benevole", "pin", "1234", "0000")).to.equal(403);
    expect(await own("benevole", "pin", "1234")).to.equal(400);
    expect(await own("benevole", "pin", "1234", "5678")).to.equal(409);
  });

  it("limits the guesses at the old secret, removal included, even the right one past the limit", async () => {
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) seen.push(await own("benevole", "pin", null, "0000"));
    expect(seen).to.deep.equal([403, 403, 403, 403, 403, 429]);
    expect(await own("benevole", "pin", null, "5678")).to.equal(429);
    expect(await own("benevole", "pin", null, "5678", "other-address")).to.equal(429); // by account too
    now += 60_000;
    expect(await own("benevole", "pin", null, "5678")).to.equal(204);
  });

  it("spends the sign-in's tries of the address: no new guesses by going from one door to the other", async () => {
    for (let i = 0; i < 3; i++) expect(status(() => auth.login("0000", "benevole", "a"))).to.equal(401);
    for (let i = 0; i < 2; i++) expect(await own("benevole", "pin", "2468", "0000")).to.equal(403);
    expect(status(() => auth.login("5678", "benevole", "a"))).to.equal(429);
    expect(await own("benevole", "pin", "2468", "5678")).to.equal(429);
  });

  it("a right old secret gives back the failures aimed at that account only", async () => {
    for (let i = 0; i < 2; i++) expect(status(() => auth.login("0000", "regisseur", "a"))).to.equal(401);
    for (let i = 0; i < 2; i++) expect(status(() => auth.login("0000", "benevole", "a"))).to.equal(401);
    expect(await own("benevole", "password", OTHER, "5678")).to.equal(204);
    // two left aimed at the other account: three more, then closed
    const seen = [0, 1, 2, 3].map(() => status(() => auth.login("0000", "regisseur", "a")));
    expect(seen).to.deep.equal([401, 401, 401, 429]);
  });

  it("keeps the open sessions", async () => {
    const { token } = auth.login("5678", "benevole");
    expect(await own("benevole", "pin", "2468", "5678")).to.equal(204);
    expect(auth.userOf(token)?.id).to.equal("benevole");
  });

  it("asks it over HTTP, on one's own account by the administrator's route too, not for another's nor with the master token", async () => {
    await auth.setPin("admin", "9999");
    const gateway = new Gateway({ plugins: [], eventBus: new EventBus(), auth, port: 0 });
    const server = gateway.app.listen(0, "127.0.0.1");
    await new Promise<void>((ok) => server.once("listening", () => ok()));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const put = async (path: string, body: unknown, token: string) =>
        (await fetch(`${base}${path}`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) })).status;
      const mine = auth.login("5678", "benevole").token;
      expect(await put("/api/auth/me/pin", { pin: "2468" }, mine)).to.equal(400);
      expect(await put("/api/auth/me/pin", { pin: "2468", current: "0000" }, mine)).to.equal(403);
      expect(await put("/api/auth/me/pin", { pin: "2468", current: "5678" }, mine)).to.equal(204);
      const boss = auth.login("9999", "admin").token;
      expect(await put("/api/auth/users/admin/pin", { pin: "8642" }, boss)).to.equal(400);
      expect(await put("/api/auth/users/admin/pin", { pin: "" }, boss)).to.equal(400);
      expect(await put("/api/auth/users/admin/password", { password: OTHER, current: "0000" }, boss)).to.equal(403);
      expect(await put("/api/auth/users/admin/pin", { pin: "8642", current: "9999" }, boss)).to.equal(204);
      expect(await put("/api/auth/users/benevole/pin", { pin: "3579" }, boss)).to.equal(204);
      expect(await put("/api/auth/users/admin/pin", { pin: "7531" }, "master")).to.equal(204);
    } finally {
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
    }
  });
});
