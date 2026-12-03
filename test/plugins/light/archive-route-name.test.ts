import express from "express";
import { once } from "node:events";
import type { Server } from "node:http";
import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { errorHandler } from "../../../src/core/http-errors.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";

/** `GET /archive` (Bearer) and the download link name the same archive the same way, whatever the show id holds. */
describe("archive download name", () => {
  let dataRoot: string;
  let server: Server;
  let base: string;

  before(async () => {
    dataRoot = join(mkdtempSync(join(tmpdir(), "light-archive-name-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    copyFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), join(dataRoot, "fixtures", "bar4.qxf"));
    const cfg: Record<string, unknown> = { show: "concert\\final", discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    const plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    const app = express();
    const router = express.Router();
    plugin.registerHttpRoutes(router);
    const publicRouter = express.Router();
    plugin.registerPublicHttpRoutes(publicRouter);
    app.use("/api/plugins/light/public", publicRouter);
    app.use("/api/plugins/light", router);
    app.use(errorHandler());
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("TCP listener expected");
    base = `http://127.0.0.1:${address.port}`;
    prepare = async () => (await plugin.commands.invoke("export.download", { kind: "show" }, { origin: "ui", caller: "test", can: () => true })) as { url: string };
  });
  let prepare: () => Promise<{ url: string }>;

  after(async () => {
    server?.close();
    await once(server, "close");
    rmSync(dirname(dataRoot), { recursive: true, force: true });
  });

  it("turns a backslash of the show id into a dash on both routes, not keeping only its last part", async () => {
    const bearer = await fetch(`${base}/api/plugins/light/archive`);
    expect(bearer.status).to.equal(200);
    expect(bearer.headers.get("content-disposition")).to.equal("attachment; filename=concert-final.lightshow");
    await bearer.arrayBuffer();
    const link = await fetch(base + (await prepare()).url);
    expect(link.status).to.equal(200);
    expect(link.headers.get("content-disposition")).to.equal(bearer.headers.get("content-disposition"));
    await link.arrayBuffer();
  });
});
