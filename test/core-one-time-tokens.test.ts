import { expect } from "chai";
import { AuthService } from "../src/core/auth.js";
import { OneTimeTokens } from "../src/core/one-time-tokens.js";

describe("one-time tokens (WebSocket tickets, served downloads)", () => {
  let now = 0;
  beforeEach(() => { now = 1_000_000; });

  it("answers a token once: the second use finds nothing", () => {
    const tokens = new OneTimeTokens<string>(30_000, () => now);
    const token = tokens.issue("file");
    expect(tokens.consume(token)).to.equal("file");
    expect(tokens.consume(token)).to.equal(undefined);
  });

  it("answers until its last millisecond, never after, and a late try still uses it up", () => {
    const tokens = new OneTimeTokens<string>(30_000, () => now);
    const onTime = tokens.issue("a");
    const late = tokens.issue("b");
    now += 30_000;
    expect(tokens.consume(onTime)).to.equal("a");
    now += 1;
    expect(tokens.consume(late)).to.equal(undefined);
    now -= 1; // even if the clock went back, the expired try used it up
    expect(tokens.consume(late)).to.equal(undefined);
  });

  it("knows no token it did not issue, and issues a distinct random one each time", () => {
    const tokens = new OneTimeTokens<string>(30_000, () => now);
    const issued = new Set(Array.from({ length: 50 }, () => tokens.issue("x")));
    expect(issued.size).to.equal(50);
    for (const token of issued) expect(token).to.match(/^[A-Za-z0-9_-]{32}$/);
    expect(tokens.consume("not-issued")).to.equal(undefined);
  });

  it("keeps at most `max` waiting, letting the oldest go first", () => {
    const tokens = new OneTimeTokens<string>(30_000, () => now, 2);
    const first = tokens.issue("1");
    const second = tokens.issue("2");
    const third = tokens.issue("3");
    expect(tokens.size).to.equal(2);
    expect(tokens.consume(first)).to.equal(undefined);
    expect(tokens.consume(second)).to.equal("2");
    expect(tokens.consume(third)).to.equal("3");
  });

  it("lets the expired ones go on sweep and on the next issue, keeping the valid ones", () => {
    const tokens = new OneTimeTokens<string>(30_000, () => now);
    tokens.issue("old");
    now += 20_000;
    const fresh = tokens.issue("fresh");
    now += 15_000;
    tokens.sweep();
    expect(tokens.size).to.equal(1);
    expect(tokens.consume(fresh)).to.equal("fresh");
    tokens.issue("x");
    now += 31_000;
    tokens.issue("y");
    expect(tokens.size).to.equal(1);
  });

  it("is the WebSocket tickets' store: single use, 30 s on the service's clock", () => {
    const auth = new AuthService("master", undefined, () => now);
    const ticket = auth.issueStreamTicket("master");
    expect(auth.consumeStreamTicket(ticket)).to.equal("master");
    expect(auth.consumeStreamTicket(ticket)).to.equal(undefined);
    const late = auth.issueStreamTicket("master");
    now += 30_001;
    expect(auth.consumeStreamTicket(late)).to.equal(undefined);
  });
});
