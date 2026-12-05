import { expect } from "chai";
import { AuthService } from "../src/core/auth.js";
import { OneTimeTokens, OneTimeTokensFull } from "../src/core/one-time-tokens.js";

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

  it("at the cap, lets used tokens go first (oldest first), then refuses rather than take an unread one", () => {
    const tokens = new OneTimeTokens<string>(30_000, () => now, { max: 3 });
    const a = tokens.issue("a", "x");
    const b = tokens.issue("b", "y");
    const c = tokens.issue("c", "z");
    tokens.redeem(c, "client", 60_000);
    tokens.redeem(b, "client", 60_000);
    // full: the used ones go, oldest first (b was issued before c)
    const d = tokens.issue("d", "w");
    expect(tokens.redeem(b, "client", 60_000)).to.equal(undefined);
    expect(tokens.redeem(c, "client", 60_000)?.value).to.equal("c");
    const e = tokens.issue("e", "v");
    expect(tokens.redeem(c, "client", 60_000)).to.equal(undefined);
    // now a, d, e: nobody read them, so nobody loses one
    expect(() => tokens.issue("f", "u")).to.throw(OneTimeTokensFull);
    expect([a, d, e].map((t) => tokens.consume(t))).to.deep.equal(["a", "d", "e"]);
  });

  it("with several owners at the cap, an owner only ever loses its own oldest", () => {
    const tokens = new OneTimeTokens<string>(30_000, () => now, { max: 4, perOwner: 2 });
    const x1 = tokens.issue("x1", "x");
    const others = [tokens.issue("x2", "x"), tokens.issue("y1", "y"), tokens.issue("z1", "z")];
    // full of unread files: a newcomer, or an owner under its quota, is refused; nobody loses a file
    expect(() => tokens.issue("w1", "w")).to.throw(OneTimeTokensFull);
    expect(() => tokens.issue("y2", "y")).to.throw(OneTimeTokensFull);
    // x at its quota: its own oldest goes, nobody else's
    const x3 = tokens.issue("x3", "x");
    expect(tokens.size).to.equal(4);
    expect(tokens.consume(x1)).to.equal(undefined);
    expect([...others, x3].map((t) => tokens.consume(t))).to.deep.equal(["x2", "y1", "z1", "x3"]);
  });

  it("counts a reservation in the cap and the quota, never takes it, and frees it on release", () => {
    const tokens = new OneTimeTokens<string>(30_000, () => now, { max: 2, perOwner: 1 });
    const mine = tokens.reserve("a");
    // my quota is my reservation: a second one of mine cannot evict it
    expect(() => tokens.reserve("a")).to.throw(OneTimeTokensFull);
    const theirs = tokens.reserve("b");
    expect(() => tokens.reserve("c")).to.throw(OneTimeTokensFull);
    theirs.release();
    const token = mine.fill("file");
    expect(tokens.redeem(token, "me", 60_000)?.value).to.equal("file");
    expect(() => mine.fill("again")).to.throw();
    // released: a place again
    expect(() => tokens.reserve("c")).to.not.throw();
  });

  it("says which redeem was the first use", () => {
    const tokens = new OneTimeTokens<string>(30_000, () => now);
    const token = tokens.issue("file");
    expect(tokens.redeem(token, "me", 60_000)).to.deep.equal({ value: "file", first: true });
    expect(tokens.redeem(token, "me", 60_000)).to.deep.equal({ value: "file", first: false });
  });

  it("keeps at most `perOwner` per owner: one owner minting many never evicts another owner's token", () => {
    const tokens = new OneTimeTokens<string>(30_000, () => now, { max: 8, perOwner: 2 });
    const theirs = tokens.issue("other's", "b");
    const mine = Array.from({ length: 6 }, (_, i) => tokens.issue(`mine ${i}`, "a"));
    expect(tokens.size).to.equal(3);
    expect(tokens.consume(theirs)).to.equal("other's");
    // only my two latest are left, my oldest went first
    expect(mine.map((t) => tokens.consume(t))).to.deep.equal([undefined, undefined, undefined, undefined, "mine 4", "mine 5"]);
  });

  describe("redeem: a replay window for the client that used the token first", () => {
    const replay = 60_000;

    it("serves the same client again within the window after the first use, then lets the token go", () => {
      const tokens = new OneTimeTokens<string>(30_000, () => now);
      const token = tokens.issue("file");
      now += 30_000; // its last millisecond before the first use
      expect(tokens.redeem(token, "me", replay)?.value).to.equal("file");
      now += replay; // the window counts from the first use, not from the issue
      expect(tokens.redeem(token, "me", replay)?.value).to.equal("file");
      now += 1;
      expect(tokens.redeem(token, "me", replay)?.value).to.equal(undefined);
      expect(tokens.size).to.equal(0);
    });

    it("refuses any other client once a first one used it, and keeps it for the first", () => {
      const tokens = new OneTimeTokens<string>(30_000, () => now);
      const token = tokens.issue("file");
      expect(tokens.redeem(token, "me", replay)?.value).to.equal("file");
      expect(tokens.redeem(token, "someone else", replay)?.value).to.equal(undefined);
      expect(tokens.redeem(token, "me", replay)?.value).to.equal("file");
    });

    it("refuses a token never used past its life, and an unknown or revoked one", () => {
      const tokens = new OneTimeTokens<string>(30_000, () => now);
      const late = tokens.issue("file");
      const revoked = tokens.issue("file");
      tokens.revoke(revoked);
      expect(tokens.redeem(revoked, "me", replay)?.value).to.equal(undefined);
      expect(tokens.redeem("not-issued", "me", replay)?.value).to.equal(undefined);
      now += 30_001;
      expect(tokens.redeem(late, "me", replay)?.value).to.equal(undefined);
    });

    it("lets a used token go on sweep once its window closed", () => {
      const tokens = new OneTimeTokens<string>(30_000, () => now);
      tokens.redeem(tokens.issue("file"), "me", replay);
      now += replay;
      tokens.sweep();
      expect(tokens.size).to.equal(1);
      now += 1;
      tokens.sweep();
      expect(tokens.size).to.equal(0);
    });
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
