import { expect } from "chai";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { EventBus } from "../src/core/event-bus.js";
import type { AuthMiddleware } from "../src/core/auth.js";
import type { McpPlugin } from "../src/core/plugin.js";
import { lossyCeiling, TokenBucket, WsHub } from "../src/core/ws-hub.js";

describe("Web MIDI rate changes", () => {
  it("never refills the idle interval retroactively at a faster rate", () => {
    const slow = { ratePerSecond: 1, burst: 1 };
    const fast = { ratePerSecond: 2000, burst: 4000 };
    const bucket = new TokenBucket(slow, 0);
    expect(bucket.take(slow, 0)).to.equal(true);
    expect(bucket.take(fast, 5000)).to.equal(true);
    expect(bucket.take(fast, 5000)).to.equal(false);
    expect(bucket.take(fast, 5000.5)).to.equal(true);
  });
});

/**
 * The hub's connections as plugins see them (docs/architecture.md, « WebSocket »): each one's id in its « hello », its
 * close said to the plugins, a browser's reconnection that lets its previous connection go at once (the same credential
 * only), and nothing said when the server stops.
 */
describe("WebSocket hub: live connections", () => {
  let server: Server;
  let hub: WsHub;
  const closed: string[] = [];
  /** A ticket is « credential:n »: what it authenticates with. */
  const auth = { consumeStreamTicket: (ticket: string) => ticket.split(":")[0], isValidCredential: () => true } as unknown as AuthMiddleware;
  const dropped: string[] = [];
  const handled: unknown[] = [];
  let limits: { ratePerSecond: number; burst: number; uncappedFlood?: boolean } = { ratePerSecond: 400, burst: 800 };
  /** The hub's clock: real unless a test holds it still. */
  let frozen: number | undefined;
  const plugin = {
    id: "test",
    liveTopics: () => ({}),
    liveConnectionClosed: (id: string) => void closed.push(id),
    liveLossyLimits: () => limits,
    liveLossyRoutes: () => ["commands/midi.in"],
    liveRequestDropped: (route: string) => void dropped.push(route),
  } as unknown as McpPlugin;

  beforeEach(async () => {
    limits = { ratePerSecond: 400, burst: 800 };
    closed.length = 0;
    dropped.length = 0;
    handled.length = 0;
    frozen = undefined;
    hub = new WsHub({ plugins: [plugin], eventBus: new EventBus(), auth, heartbeatIntervalMs: 60_000, now: () => frozen ?? performance.now(), handleRequest: async (req) => (handled.push(req.body), { status: 200, body: { ok: true } }) });
    server = createServer();
    server.on("upgrade", (req, socket, head) => hub.handleUpgrade(req, socket, head));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  });
  afterEach(async () => {
    await hub.close();
    await new Promise((r) => server.close(r));
  });

  /** Opens a control connection; resolves with its socket and its « hello ». */
  const open = (credential: string, previous?: string, channel = "control") =>
    new Promise<{ ws: WebSocket; hello: { connection: string; resumed?: string } }>((resolve, reject) => {
      const port = (server.address() as AddressInfo).port;
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/ws?ticket=${credential}:1${previous ? `&previous=${previous}` : ""}`, `light.${channel}.v1.json`);
      ws.once("message", (raw: Buffer) => resolve({ ws, hello: JSON.parse(raw.toString()) as { connection: string; resumed?: string } }));
      ws.once("error", reject);
    });
  const until = async (ok: () => boolean, tries = 100) => {
    for (let i = 0; i < tries && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(ok()).to.equal(true);
  };

  it("gives each connection its id, and says when one closes", async () => {
    const a = await open("token-a");
    expect(a.hello.connection).to.match(/^[0-9a-f-]{36}$/);
    a.ws.close();
    await until(() => closed.length === 1);
    expect(closed).to.deep.equal([a.hello.connection]);
  });

  it("a reconnection of the same credential lets its previous connection go at once", async () => {
    const old = await open("token-a");
    const next = await open("token-a", old.hello.connection);
    expect(next.hello.resumed).to.equal(old.hello.connection);
    expect(closed).to.deep.equal([old.hello.connection]); // now, not at the next heartbeat
    next.ws.close();
  });

  it("refuses another credential's previous id: that connection stays", async () => {
    const theirs = await open("token-a");
    const mine = await open("token-b", theirs.hello.connection);
    expect(mine.hello.resumed).to.equal(undefined);
    await new Promise((r) => setTimeout(r, 50));
    expect(closed).to.deep.equal([]);
    expect(theirs.ws.readyState).to.equal(WebSocket.OPEN);
    theirs.ws.close();
    mine.ws.close();
  });

  it("says nothing when the server stops: what the connections relayed stays as it is", async () => {
    await open("token-a");
    await open("token-b");
    await hub.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(closed).to.deep.equal([]);
  });

  it("refuses a previous id from another channel of the same credential", async () => {
    const stream = await open("token-a", undefined, "stream");
    const control = await open("token-a", stream.hello.connection);
    expect(control.hello.resumed).to.equal(undefined);
    expect(stream.ws.readyState).to.equal(WebSocket.OPEN);
    stream.ws.close();
    control.ws.close();
  });

  /** Sends n midi.in requests over `ws`, `gapMs` apart; resolves with the statuses answered. */
  const flood = (ws: WebSocket, n: number, gapMs: number) =>
    new Promise<number[]>((resolve) => {
      const statuses: number[] = [];
      ws.on("message", (raw: Buffer) => {
        const msg = JSON.parse(raw.toString()) as { t: string; status?: number };
        if (msg.t === "res") statuses.push(msg.status!);
        if (statuses.length === n) resolve(statuses);
      });
      let i = 0;
      const next = () => {
        ws.send(JSON.stringify({ t: "req", id: i + 1, method: "POST", path: "/api/plugins/test/commands/midi.in", body: { value: i === n - 1 ? "rest" : i } }));
        if (++i < n) setTimeout(next, gapMs);
      };
      next();
    });

  it("applies an edited burst to an open connection and starts each new connection with its own credit", async () => {
    frozen = 0; // the burst changes between requests without earning another token
    const first = await open("token-a");
    expect(await flood(first.ws, 1, 0)).to.deep.equal([200]);
    limits = { ratePerSecond: 1, burst: 1 };
    expect(await flood(first.ws, 2, 0)).to.deep.equal([200, 429]);
    const second = await open("token-b");
    expect(await flood(second.ws, 2, 0)).to.deep.equal([200, 429]);
    first.ws.close();
    second.ws.close();
  });

  it("a sustained Web MIDI flow (200/s for 5 s) closes nothing, and its last value arrives", async function () {
    this.timeout(15_000);
    const tab = await open("token-a");
    const statuses = await flood(tab.ws, 1000, 5);
    expect(tab.ws.readyState).to.equal(WebSocket.OPEN);
    expect(statuses.every((s) => s === 200)).to.equal(true);
    expect(handled.at(-1)).to.deep.equal({ value: "rest" });
    tab.ws.close();
  });

  it("past its own rate a Web MIDI message is dropped (429) and said, the connection kept; the common rate untouched", async () => {
    frozen = performance.now(); // a slow machine would otherwise earn back, while it reads, all the flood spends
    const tab = await open("token-a");
    const statuses = await flood(tab.ws, 2000, 0);
    expect(statuses.filter((s) => s === 429).length).to.be.greaterThan(0);
    expect(dropped.length).to.equal(statuses.filter((s) => s === 429).length);
    expect(dropped[0]).to.equal("commands/midi.in");
    expect(tab.ws.readyState).to.equal(WebSocket.OPEN);
    // another request still answers: the flood spent nothing of the common bucket
    const answered = new Promise<number>((ok) => tab.ws.on("message", (raw: Buffer) => {
      const msg = JSON.parse(raw.toString()) as { t: string; id?: number; status?: number };
      if (msg.t === "res" && msg.id === 99999) ok(msg.status!);
    }));
    tab.ws.send(JSON.stringify({ t: "req", id: 99999, method: "POST", path: "/api/plugins/test/commands/other", body: {} }));
    expect(await answered).to.equal(200);
    tab.ws.close();
  });

  /** The hub either closes during the flood or answers the ping queued behind its last frame. */
  const floodOutcome = (ws: WebSocket, frame: (i: number) => string, n: number) =>
    new Promise<number | "pong">((resolve) => {
      const onClose = (code: number) => { ws.off("pong", onPong); resolve(code); };
      const onPong = () => { ws.off("close", onClose); resolve("pong"); };
      ws.once("close", onClose);
      ws.once("pong", onPong);
      for (let i = 0; i < n; i++) ws.send(frame(i));
      ws.ping();
    });

  it("any other request past the common rate closes the connection (4429)", async () => {
    frozen = 0;
    const tab = await open("token-a");
    const code = await floodOutcome(tab.ws, (i) => JSON.stringify({ t: "req", id: i + 1, method: "POST", path: "/api/plugins/test/commands/other", body: {} }), 400);
    expect(code).to.equal(4429);
  });

  it("invalid messages spend the common rate too: a flood of them closes (4429)", async () => {
    frozen = 0;
    const tab = await open("token-a");
    const code = await floodOutcome(tab.ws, () => JSON.stringify({ t: "nonsense" }), 400);
    expect(code).to.equal(4429);
  });

  it("the lossy rate is the control channel's only: a stream connection flooding that path is closed (4429)", async () => {
    frozen = 0;
    const stream = await open("token-a", undefined, "stream");
    const code = await floodOutcome(stream.ws, (i) => JSON.stringify({ t: "req", id: i + 1, method: "POST", path: "/api/plugins/test/commands/midi.in", body: {} }), 200);
    expect(code).to.equal(4429);
    expect(dropped).to.deep.equal([]);
  });

  const midi = (i: number) => JSON.stringify({ t: "req", id: i + 1, method: "POST", path: "/api/plugins/test/commands/midi.in", body: {} });

  it("a lossy flood far past its rate closes the connection (4429), its drops counted until then", async () => {
    frozen = performance.now();
    const tab = await open("token-a");
    expect(await floodOutcome(tab.ws, midi, 9000)).to.equal(4429);
    expect(dropped).to.have.length(8000 - limits.burst); // up to the ceiling's reserve, then nothing more is served
  });

  it("with the ceiling lifted a flood is only dropped, on an open connection too, until it is set again", async () => {
    frozen = performance.now();
    const tab = await open("token-a");
    expect(await flood(tab.ws, 1, 0)).to.deep.equal([200]);
    limits = { ratePerSecond: 400, burst: 800, uncappedFlood: true };
    expect(await floodOutcome(tab.ws, midi, 9000)).to.equal("pong");
    expect(tab.ws.readyState).to.equal(WebSocket.OPEN); // the ceiling's reserve is 8000
    expect(dropped).to.have.length(9000 - (limits.burst - 1));
    limits = { ratePerSecond: 400, burst: 800 };
    expect(await floodOutcome(tab.ws, midi, 9000)).to.equal(4429);
  });

  it("the ceiling stays far above a lowered rate: a page sending more than an administrator allows is only dropped", async () => {
    limits = { ratePerSecond: 1, burst: 1 };
    frozen = performance.now();
    const tab = await open("token-a");
    expect(await floodOutcome(tab.ws, midi, 4000)).to.equal("pong");
    expect(tab.ws.readyState).to.equal(WebSocket.OPEN);
    expect(dropped).to.have.length(3999);
    tab.ws.close();
  });
});

describe("the ceiling of a lossy route", () => {
  it("never closes a flow sustained for a minute at the highest rate that can be set, nor a page's fastest window", () => {
    for (const [limits, perSecond] of [[{ ratePerSecond: 2000, burst: 4000 }, 4000], [{ ratePerSecond: 1, burst: 1 }, 2000]] as const) {
      const ceiling = lossyCeiling(limits);
      const bucket = new TokenBucket(ceiling, 0);
      for (let i = 0; i < 60 * perSecond; i++) expect(bucket.take(ceiling, (i * 1000) / perSecond)).to.equal(true);
    }
  });
});
