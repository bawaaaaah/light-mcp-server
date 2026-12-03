import { expect } from "chai";
import type { Server } from "node:http";
import express from "express";
import { OneTimeTokens } from "../../../src/core/one-time-tokens.js";
import { DOWNLOAD_REPLAY_MS, REFUSED_DOWNLOAD_NAME, registerDownloadRoute, type PreparedDownload } from "../../../src/plugins/light/commands/download-commands.js";

/**
 * The public download route on its own (T57): a real Express app on loopback, the store on a hand-run clock. The app
 * trusts X-Forwarded-For so a test can play another address (the gateway does so behind its configured proxies).
 */
describe("served download route (T57)", () => {
  let now = 0;
  let tokens: OneTimeTokens<PreparedDownload>;
  let server: Server;
  let base: string;
  /** What the route asked to run later: run by hand, on the test's clock. */
  let scheduled: { fn: () => void; ms: number }[];

  before(async () => {
    const app = express();
    app.set("trust proxy", true);
    const router = express.Router();
    // the route keeps its store: this one hands each call to the test's current store
    const current = {
      redeem: (token: string, client: string, replayMs: number) => tokens.redeem(token, client, replayMs),
      revoke: (token: string) => tokens.revoke(token),
      sweep: () => tokens.sweep(),
    } as OneTimeTokens<PreparedDownload>;
    registerDownloadRoute(router, current, DOWNLOAD_REPLAY_MS, (fn, ms) => void scheduled.push({ fn, ms }));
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
    scheduled = [];
  });

  const prepared = (over: Partial<PreparedDownload> = {}): PreparedDownload => ({
    name: "Chant d’été.mid", type: "audio/midi", bytes: new Uint8Array([0x4d, 0x54, 0x68, 0x64]), allowed: () => true, ...over,
  });
  /** A GET as a given browser (User-Agent) from a given address (X-Forwarded-For). */
  const get = (token: string, client: { ua?: string; ip?: string } = {}) =>
    fetch(base + token, { headers: { "user-agent": client.ua ?? "browser A", "x-forwarded-for": client.ip ?? "192.0.2.1" } });
  /** A refusal is a download of its own: its own name, whatever name the page gave the link. */
  const expectRefusal = async (res: Response, status: number, token: string) => {
    expect(res.status).to.equal(status);
    expect(res.headers.get("content-disposition")).to.equal(`attachment; filename=${REFUSED_DOWNLOAD_NAME}`);
    expect(res.headers.get("content-type")).to.equal("text/plain; charset=utf-8");
    expect(res.headers.get("cache-control")).to.equal("no-store");
    expect(await res.text()).to.not.contain(token);
  };

  it("hands the file as an attachment: RFC 6266 names, its type, no-store, no referrer", async () => {
    const res = await get(tokens.issue(prepared()));
    expect(res.status).to.equal(200);
    expect(res.headers.get("content-disposition")).to.equal(`attachment; filename="Chant d??t?.mid"; filename*=UTF-8''Chant%20d%E2%80%99%C3%A9t%C3%A9.mid`);
    expect(res.headers.get("content-type")).to.equal("audio/midi");
    expect(res.headers.get("cache-control")).to.equal("no-store");
    expect(res.headers.get("referrer-policy")).to.equal("no-referrer");
    expect([...new Uint8Array(await res.arrayBuffer())]).to.deep.equal([0x4d, 0x54, 0x68, 0x64]);
  });

  it("names a .lightshow archive as such, with the type it was prepared with (not guessed from the extension)", async () => {
    const res = await get(tokens.issue(prepared({ name: "spectacle.lightshow", type: "application/octet-stream" })));
    // a printable ASCII name: filename alone. Adding filename* only for what filename cannot carry is the rule of the
    // content-disposition serializer behind res.attachment(), not one RFC 6266 sets
    expect(res.headers.get("content-disposition")).to.equal("attachment; filename=spectacle.lightshow");
    expect(res.headers.get("content-type")).to.equal("application/octet-stream");
  });

  it("adds filename* to an ASCII name holding a %xx sequence, which a reader could decode (serializer rule)", async () => {
    const res = await get(tokens.issue(prepared({ name: "a%20b.mid" })));
    expect(res.headers.get("content-disposition")).to.equal("attachment; filename=a%20b.mid; filename*=UTF-8''a%2520b.mid");
  });

  it("keeps a whole title that holds a slash or a backslash (not only its last part)", async () => {
    const res = await get(tokens.issue(prepared({ name: "Medley A / B\\C.mid" })));
    expect(res.headers.get("content-disposition")).to.equal(`attachment; filename="Medley A - B-C.mid"`);
  });

  it("serves the same client again for 60 s after its first GET, then refuses it with 410", async () => {
    const token = tokens.issue(prepared());
    now += 30_000; // the last millisecond before the first use
    expect((await get(token)).status).to.equal(200);
    now += DOWNLOAD_REPLAY_MS;
    const again = await get(token);
    expect(again.status).to.equal(200);
    expect([...new Uint8Array(await again.arrayBuffer())]).to.deep.equal([0x4d, 0x54, 0x68, 0x64]);
    now += 1;
    await expectRefusal(await get(token), 410, token);
  });

  it("refuses another browser or another address with 410 once a client read the link, and still serves the first", async () => {
    const token = tokens.issue(prepared());
    expect((await get(token)).status).to.equal(200);
    await expectRefusal(await get(token, { ua: "browser B" }), 410, token);
    await expectRefusal(await get(token, { ip: "192.0.2.2" }), 410, token);
    expect((await get(token)).status).to.equal(200);
  });

  it("refuses a link never read past its 30 s with 410, the refusal saved under its own name", async () => {
    const late = tokens.issue(prepared());
    now += 30_001;
    await expectRefusal(await get(late), 410, late);
  });

  it("refuses an unknown token with 410, saying so", async () => {
    const res = await get("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
    expect(res.status).to.equal(410);
    expect(await res.text()).to.match(/expiré, déjà utilisé ou inconnu/);
  });

  it("refuses with 403 once the session that asked lost the right (or signed out), and the token goes", async () => {
    let allowed = true;
    const token = tokens.issue(prepared({ allowed: () => allowed }));
    expect((await get(token)).status).to.equal(200);
    allowed = false;
    await expectRefusal(await get(token), 403, token);
    allowed = true;
    expect((await get(token)).status).to.equal(410);
  });

  it("lets a file read late go when its window closes, without any further request", async () => {
    const token = tokens.issue(prepared());
    now += 29_000; // read late in its 30 s: its window ends 60 s after this first GET, not after the issue
    expect((await get(token)).status).to.equal(200);
    expect((await get(token)).status).to.equal(200);
    expect(scheduled.map((s) => s.ms)).to.deep.equal([DOWNLOAD_REPLAY_MS + 1000]);
    now += DOWNLOAD_REPLAY_MS + 1000;
    scheduled[0]!.fn();
    expect(tokens.size).to.equal(0);
  });

  it("answers HEAD 405 without binding the token to anyone", async () => {
    const token = tokens.issue(prepared());
    const head = await fetch(base + token, { method: "HEAD", headers: { "user-agent": "browser B" } });
    expect(head.status).to.equal(405);
    expect(head.headers.get("allow")).to.equal("GET");
    expect((await get(token)).status).to.equal(200);
  });
});
