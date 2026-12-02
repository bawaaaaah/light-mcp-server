import { expect } from "chai";
import type { Server } from "node:http";
import { format } from "node:util";
import express from "express";
import { errorHandler, HttpError } from "../src/core/http-errors.js";

/**
 * The gateway's error handler: a request the parsers refused keeps its 4xx and says only a generic sentence; neither
 * the answer nor the log carries the raw body, which may hold a password or the master token (T57 review).
 */
describe("error handler: refused requests are answered, never logged with their body", () => {
  const secret = "secret-du-corps-de-requete";
  let server: Server;
  let base: string;
  let logged: string[];
  const methods = ["log", "info", "warn", "error", "debug"] as const;
  const saved = methods.map((m) => [m, console[m].bind(console)] as const);

  /** Errors as body-parser and raw-body raise them: a status, often `expose`, `type` and the raw `body`. */
  const raised: Record<string, () => unknown> = {
    parse: () => Object.assign(new SyntaxError("Unexpected end of JSON input"), { status: 400, statusCode: 400, expose: true, type: "entity.parse.failed", body: `{"password":"${secret}` }),
    parameters: () => Object.assign(new Error("too many parameters"), { status: 413, statusCode: 413, expose: true, type: "parameters.too.many", body: `token=${secret}` }),
    size: () => Object.assign(new Error("request size did not match content length"), { status: 400, expose: true, type: "request.size.invalid", body: secret }),
    statusCodeOnly: () => Object.assign(new Error("unsupported charset"), { statusCode: 415, expose: true, body: secret }),
    internal: () => Object.assign(new Error("boom"), { status: 400 }),
    http: () => new HttpError(403, "droit requis"),
  };

  before(async () => {
    const app = express();
    for (const [name, make] of Object.entries(raised)) app.get(`/${name}`, (_req, _res, next) => next(make()));
    app.use(errorHandler());
    server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    base = `http://127.0.0.1:${address.port}/`;
  });
  after(async () => { await new Promise((resolve) => server.close(resolve)); });
  beforeEach(() => {
    logged = [];
    for (const m of methods) console[m] = (...args: unknown[]) => void logged.push(format(...args));
  });
  afterEach(() => { for (const [m, fn] of saved) console[m] = fn; });

  it("keeps each parser refusal's status, with a generic message, and logs nothing", async () => {
    const answers: Record<string, number> = {};
    for (const name of ["parse", "parameters", "size", "statusCodeOnly"]) {
      const res = await fetch(base + name);
      answers[name] = res.status;
      expect(await res.text(), name).to.not.contain(secret);
    }
    expect(answers).to.deep.equal({ parse: 400, parameters: 413, size: 400, statusCodeOnly: 415 });
    expect(logged).to.deep.equal([]);
  });

  it("still logs an unexpected error (500) and answers an HttpError as such", async () => {
    expect((await fetch(base + "internal")).status).to.equal(500);
    expect(logged.length).to.equal(1);
    const http = await fetch(base + "http");
    expect(http.status).to.equal(403);
    expect(await http.json()).to.deep.equal({ error: "droit requis" });
  });
});
