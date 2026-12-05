import { expect } from "chai";
import type { AddressInfo } from "node:net";
import { AuthService } from "../src/core/auth.js";
import { EventBus } from "../src/core/event-bus.js";
import { Gateway } from "../src/core/gateway.js";
import type { HttpError } from "../src/core/http-errors.js";

/**
 * A PIN belongs to one user: changing one's own tells whether another account has it (docs/architecture.md,
 * « Authentification et rôles »). The tries are counted like wrong PINs at sign-in.
 */
describe("changing one's own PIN", () => {
  let now = 0;
  let auth: AuthService;
  let current: Map<string, string>;
  beforeEach(async () => {
    now = 1_000_000;
    current = new Map([["regisseur", "1234"], ["benevole", "5678"]]);
    auth = new AuthService("master", undefined, () => now);
    await auth.setPin("regisseur", "1234");
    await auth.setPin("benevole", "5678");
  });

  const status = async (promise: Promise<unknown>): Promise<number> => {
    try { await promise; return 204; } catch (error) { return (error as HttpError).status; }
  };
  /** Gives the account's current PIN, as the interface does. */
  const change = async (pin: string | null, user = "benevole", client = "a"): Promise<number> => {
    const answer = await status(auth.setOwnSecret(user, "pin", pin, client, current.get(user)));
    if (answer === 204) pin === null ? current.delete(user) : current.set(user, pin);
    return answer;
  };

  it("stops a sweep after five tries, whether the PINs tried are free or taken", async () => {
    const seen: number[] = [];
    for (const pin of ["2000", "2001", "1234", "2002", "2003", "2004", "1234", "2005"]) seen.push(await change(pin));
    expect(seen).to.deep.equal([204, 204, 409, 204, 204, 429, 429, 429]);
  });

  it("counts by account and by address, whatever else is done meanwhile", async () => {
    for (let i = 0; i < 5; i++) expect(await change("1234")).to.equal(409);
    expect(await change("3000", "benevole", "other-address")).to.equal(429);
    expect(await change("3000", "regisseur", "a")).to.equal(429);
    // signing in with one's own PIN gives no new tries, and the tries close no sign-in
    expect(auth.login("5678", "benevole", "a").user.id).to.equal("benevole");
    expect(await change("3000")).to.equal(429);
    expect(await change("3000", "regisseur", "other-address")).to.equal(204);
  });

  it("gives the tries back after a minute; removing a PIN and a badly written one take none", async () => {
    for (let i = 0; i < 8; i++) expect(await change("12")).to.equal(400);
    for (let i = 0; i < 5; i++) expect(await change("1234")).to.equal(409);
    expect(await change(null)).to.equal(204);
    expect(await change("3000")).to.equal(429);
    now += 60_000;
    expect(await change("3000")).to.equal(204);
  });

  it("keeps a PIN unique", async () => {
    expect(await change("1234")).to.equal(409);
    expect(auth.login("1234").user.id).to.equal("regisseur");
  });

  it("is limited on PUT /api/auth/me/pin", async () => {
    const gateway = new Gateway({ plugins: [], eventBus: new EventBus(), auth, port: 0 });
    const server = gateway.app.listen(0, "127.0.0.1");
    await new Promise<void>((ok) => server.once("listening", () => ok()));
    try {
      const { token } = auth.login("5678", "benevole");
      const seen: number[] = [];
      for (let i = 0; i < 6; i++) {
        const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/auth/me/pin`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ pin: "1234", current: "5678" }) });
        seen.push(res.status);
      }
      expect(seen).to.deep.equal([409, 409, 409, 409, 409, 429]);
    } finally {
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
    }
  });
});
