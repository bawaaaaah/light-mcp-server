import { expect } from "chai";
import type { Server } from "node:http";
import express from "express";
import { OneTimeTokens } from "../../../src/core/one-time-tokens.js";
import { registerDownloadRoute, type PreparedDownload } from "../../../src/plugins/light/commands/download-commands.js";

/** The public download route on its own (T57): a real Express app on loopback, the store on a hand-run clock. */
describe("served download route (T57)", () => {
  let now = 0;
  let tokens: OneTimeTokens<PreparedDownload>;
  let server: Server;
  let base: string;
  /** Whatever the server wrote to the console while a test ran: a token must never be in it. */
  let logged: string[];
  const consoleMethods = ["log", "info", "warn", "error", "debug"] as const;
  const saved = new Map<string, (...args: unknown[]) => void>();

  before(async () => {
    const app = express();
    const router = express.Router();
    registerDownloadRoute(router, { consume: (token) => tokens.consume(token) } as OneTimeTokens<PreparedDownload>);
    app.use("/api/plugins/light/public", router);
    server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    base = `http://127.0.0.1:${address.port}/api/plugins/light/public/download/`;
  });
  after(async () => { await new Promise((resolve) => server.close(resolve)); });

  beforeEach(() => {
    now = 1_000_000;
    tokens = new OneTimeTokens<PreparedDownload>(30_000, () => now);
    logged = [];
    for (const m of consoleMethods) {
      saved.set(m, console[m].bind(console));
      console[m] = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
    }
  });
  afterEach(() => { for (const m of consoleMethods) console[m] = saved.get(m)!; });

  const prepared = (over: Partial<PreparedDownload> = {}): PreparedDownload => ({
    name: "Chant d’été.mid", type: "audio/midi", bytes: new Uint8Array([0x4d, 0x54, 0x68, 0x64]), allowed: () => true, ...over,
  });

  it("hands the file once as an attachment: RFC 6266 names, its type, no-store, no referrer", async () => {
    const token = tokens.issue(prepared());
    const res = await fetch(base + token);
    expect(res.status).to.equal(200);
    expect(res.headers.get("content-disposition")).to.equal(`attachment; filename="Chant d??t?.mid"; filename*=UTF-8''Chant%20d%E2%80%99%C3%A9t%C3%A9.mid`);
    expect(res.headers.get("content-type")).to.equal("audio/midi");
    expect(res.headers.get("cache-control")).to.equal("no-store");
    expect(res.headers.get("referrer-policy")).to.equal("no-referrer");
    expect([...new Uint8Array(await res.arrayBuffer())]).to.deep.equal([0x4d, 0x54, 0x68, 0x64]);
  });

  it("names a .lightshow archive as such, typed as a ZIP (not guessed from the extension)", async () => {
    const res = await fetch(base + tokens.issue(prepared({ name: "spectacle.lightshow", type: "application/zip" })));
    expect(res.headers.get("content-disposition")).to.equal("attachment; filename=spectacle.lightshow");
    expect(res.headers.get("content-type")).to.equal("application/zip");
  });

  it("keeps a whole title that holds a slash or a backslash (not only its last part)", async () => {
    const res = await fetch(base + tokens.issue(prepared({ name: "Medley A / B\\C.mid" })));
    expect(res.headers.get("content-disposition")).to.equal(`attachment; filename="Medley A - B-C.mid"`);
  });

  it("refuses a used token with 410, and says so without repeating it", async () => {
    const token = tokens.issue(prepared());
    expect((await fetch(base + token)).status).to.equal(200);
    const again = await fetch(base + token);
    expect(again.status).to.equal(410);
    expect(again.headers.get("cache-control")).to.equal("no-store");
    const text = await again.text();
    expect(text).to.match(/expiré, déjà utilisé ou inconnu/);
    expect(text).to.not.contain(token);
  });

  it("refuses an expired token with 410, valid until its 30th second", async () => {
    const onTime = tokens.issue(prepared());
    const late = tokens.issue(prepared());
    now += 30_000;
    expect((await fetch(base + onTime)).status).to.equal(200);
    now += 1;
    expect((await fetch(base + late)).status).to.equal(410);
  });

  it("refuses an unknown token with 410", async () => {
    expect((await fetch(base + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")).status).to.equal(410);
  });

  it("refuses with 403 once the session that asked lost the right (or signed out), and the token is spent", async () => {
    let allowed = true;
    const token = tokens.issue(prepared({ allowed: () => allowed }));
    allowed = false;
    const res = await fetch(base + token);
    expect(res.status).to.equal(403);
    expect(await res.text()).to.not.contain(token);
    allowed = true;
    expect((await fetch(base + token)).status).to.equal(410);
  });

  it("answers HEAD 405 without using the token up", async () => {
    const token = tokens.issue(prepared());
    const head = await fetch(base + token, { method: "HEAD" });
    expect(head.status).to.equal(405);
    expect(head.headers.get("allow")).to.equal("GET");
    expect((await fetch(base + token)).status).to.equal(200);
  });

  it("logs nothing of a token, served or refused", async () => {
    const served = tokens.issue(prepared());
    await fetch(base + served);
    await fetch(base + served);
    const refused = tokens.issue(prepared({ allowed: () => false }));
    await fetch(base + refused);
    for (const line of logged) {
      expect(line).to.not.contain(served);
      expect(line).to.not.contain(refused);
    }
  });
});
