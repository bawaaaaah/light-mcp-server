import { expect } from "chai";
import { DialogStack } from "../web/src/dialog-stack.js";

describe("dialog stack", () => {
  it("only the top one is on top, and the one under it comes back when it closes", () => {
    const stack = new DialogStack<string>();
    stack.push("a");
    stack.push("b");
    expect(stack.isTop("a")).to.equal(false);
    expect(stack.isTop("b")).to.equal(true);
    stack.remove("b");
    expect(stack.isTop("a")).to.equal(true);
  });
  it("the first to open owns the page's state: only it is `first`", () => {
    const stack = new DialogStack<string>();
    expect(stack.push("a").first).to.equal(true);
    expect(stack.push("b").first).to.equal(false);
  });
  it("closing the lower one first: no focus back, no unlock, until the top one closes", () => {
    const stack = new DialogStack<string>();
    stack.push("a");
    stack.push("b");
    expect(stack.remove("a")).to.deep.equal({ wasTop: false, last: false });
    expect(stack.remove("b")).to.deep.equal({ wasTop: true, last: true });
    // and the page is free to be locked again from its own state
    expect(stack.push("c").first).to.equal(true);
  });
  it("closing in the usual order: the top one gives the focus back, the last one unlocks", () => {
    const stack = new DialogStack<string>();
    stack.push("a");
    stack.push("b");
    expect(stack.remove("b")).to.deep.equal({ wasTop: true, last: false });
    expect(stack.remove("a")).to.deep.equal({ wasTop: true, last: true });
  });
  it("removing one twice or one never pushed changes nothing", () => {
    const stack = new DialogStack<string>();
    stack.push("a");
    expect(stack.remove("z")).to.deep.equal({ wasTop: false, last: false });
    expect(stack.remove("a")).to.deep.equal({ wasTop: true, last: true });
    expect(stack.remove("a").last).to.equal(true);
  });
  it("says whether any window open answers a test (one that may lose something, beside the drawer)", () => {
    const stack = new DialogStack<{ guard: boolean }>();
    const drawer = { guard: false };
    const editor = { guard: true };
    expect(stack.some((d) => d.guard)).to.equal(false);
    stack.push(drawer);
    expect(stack.some((d) => d.guard)).to.equal(false);
    stack.push(editor);
    expect(stack.some((d) => d.guard)).to.equal(true);
    stack.remove(editor);
    expect(stack.some((d) => d.guard)).to.equal(false);
  });
});
