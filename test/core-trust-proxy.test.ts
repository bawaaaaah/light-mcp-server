import { expect } from "chai";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthService } from "../src/core/auth.js";
import { ConfigStore } from "../src/core/config-store.js";
import { EventBus } from "../src/core/event-bus.js";
import { Gateway } from "../src/core/gateway.js";

/**
 * `server.trustProxy`: a count of proxies, or the proxies' own addresses. With addresses, only a request coming from
 * one of them may name its client (X-Forwarded-For): a peer reaching the port directly keeps its own address. The
 * download links bind their reader by this address (T57).
 */
describe("server.trustProxy: a count, or the proxies' addresses", () => {
  const read = async (trustProxy: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "light-trust-"));
    writeFileSync(join(dir, "config.json"), JSON.stringify({ version: 1, server: { trustProxy }, plugins: {} }));
    const store = new ConfigStore({ filePath: join(dir, "config.json") });
    await store.load();
    return store.getServerTrustProxy();
  };

  it("keeps a count from 1 to 10, as before", async () => {
    expect(await read(1)).to.equal(1);
    expect(await read(0)).to.equal(undefined);
    expect(await read(11)).to.equal(undefined);
    expect(await read(true)).to.equal(undefined);
  });

  it("keeps addresses and CIDR networks, IPv4 and IPv6, and drops a list with one bad entry", async () => {
    expect(await read("127.0.0.1")).to.deep.equal(["127.0.0.1"]);
    expect(await read(["127.0.0.1", "10.0.0.0/8", "::1", "fd00::/8"])).to.deep.equal(["127.0.0.1", "10.0.0.0/8", "::1", "fd00::/8"]);
    for (const bad of [["10.0.0.0/33"], ["0.0.0.0/0"], ["::/0"], "::/0", ["127.0.0.1", "proxy.local"], ["::1/129"], ["10.0.0.0/8/1"], [], ["loopback"]]) expect(await read(bad), JSON.stringify(bad)).to.equal(undefined);
  });

  it("makes the gateway trust only those addresses", () => {
    const gateway = new Gateway({ plugins: [], eventBus: new EventBus(), auth: new AuthService("master"), port: 0, trustProxy: ["192.0.2.10"] });
    const trusted = gateway.app.get("trust proxy fn") as (address: string, hop: number) => boolean;
    expect(trusted("192.0.2.10", 0)).to.equal(true);
    expect(trusted("192.0.2.11", 0)).to.equal(false);
  });
});
