import { expect } from "chai";
import { followTopic, type TopicStateDeps } from "../web/src/topic-state.js";

const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function fake() {
  const reads: { name: string; resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = [];
  const handlers = new Set<(data: unknown) => void>();
  const status = new Set<(up: boolean) => void>();
  const deps: TopicStateDeps = {
    cmd: <T>(name: string) => new Promise<T>((resolve, reject) => reads.push({ name, resolve: resolve as (v: unknown) => void, reject })),
    control: {
      subscribe: (_topic, handler) => (handlers.add(handler), () => handlers.delete(handler)),
      onStatus: (fn) => (status.add(fn), () => status.delete(fn)),
    },
  };
  return { deps, reads, handlers, status, event: (d: unknown) => handlers.forEach((h) => h(d)), link: (up: boolean) => status.forEach((f) => f(up)) };
}

describe("followTopic", () => {
  it("reads the state at the start and takes what the topic says after", async () => {
    const f = fake();
    const seen: unknown[] = [];
    followTopic(f.deps, "light:song", "song.state", (v) => seen.push(v));
    expect(f.reads.map((r) => r.name)).to.deep.equal(["song.state"]);
    f.reads[0]!.resolve({ setlist: "a" });
    await settle();
    f.event({ setlist: "b" });
    expect(seen).to.deep.equal([{ setlist: "a" }, { setlist: "b" }]);
  });

  it("never lets a read that started before an event write after it", async () => {
    const f = fake();
    const seen: unknown[] = [];
    followTopic(f.deps, "t", "c", (v) => seen.push(v));
    f.event("heard");
    f.reads[0]!.resolve("old read");
    await settle();
    expect(seen).to.deep.equal(["heard"]);
  });

  it("never lets an older read write after a newer one", async () => {
    const f = fake();
    const seen: unknown[] = [];
    followTopic(f.deps, "t", "c", (v) => seen.push(v));
    f.link(true); // a second read starts while the first is out
    f.reads[1]!.resolve("new");
    await settle();
    f.reads[0]!.resolve("old");
    await settle();
    expect(seen).to.deep.equal(["new"]);
  });

  it("never lets a read still out at the stop write after the topic's next subscription (StrictMode)", async () => {
    const f = fake();
    const seen: unknown[] = [];
    const set = (v: unknown) => seen.push(v);
    const stopA = followTopic(f.deps, "t", "c", set);
    stopA(); // the cleanup of the first subscription, its read still out
    followTopic(f.deps, "t", "c", set);
    f.reads[1]!.resolve("recent"); // B's read
    await settle();
    f.reads[0]!.resolve("old"); // A's read ends after the stop and after B
    await settle();
    expect(seen).to.deep.equal(["recent"]);
  });

  it("reads again when the link comes up, ignores a failed read, and stops listening when stopped", async () => {
    const f = fake();
    const seen: unknown[] = [];
    const stop = followTopic(f.deps, "t", "c", (v) => seen.push(v));
    f.reads[0]!.reject(new Error("down"));
    await settle();
    f.link(false);
    expect(f.reads).to.have.length(1);
    f.link(true);
    f.reads[1]!.resolve("back");
    await settle();
    expect(seen).to.deep.equal(["back"]);
    stop();
    expect(f.handlers.size + f.status.size).to.equal(0);
  });
});
