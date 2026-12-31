import { expect } from "chai";
import { changedElsewhere, drafts, emptyBook, holdBook, latest, readBook, unwritten, waiting, written } from "../web/src/dashboard-drafts.js";

type D = { id: string; name: string };
const a: D = { id: "a", name: "Alpha" };
const b: D = { id: "b", name: "Bravo" };
const loaded = readBook(emptyBook<D>(), [a, b], false);
const edit = (book: typeof loaded, id: string, name: string) => ({ ...book, list: book.list.map((d) => (d.id === id ? { ...d, name } : d)) });
const names = (list: D[]) => list.map((d) => d.name);

describe("web dashboard drafts", () => {
  it("takes what the server says for every tab outside editing", () => {
    const next = readBook(edit(loaded, "a", "Local"), [{ id: "a", name: "Remote" }, b], false);
    expect(names(next.list)).to.deep.equal(["Remote", "Bravo"]);
    expect(drafts(next)).to.deep.equal([]);
  });
  it("keeps a draft while editing and says it changed elsewhere", () => {
    const next = readBook(edit(loaded, "a", "Local"), [{ id: "a", name: "Remote" }, { id: "b", name: "B2" }], true);
    expect(names(next.list)).to.deep.equal(["Local", "B2"]);
    expect(names(drafts(next))).to.deep.equal(["Local"]);
    expect(names(changedElsewhere(next))).to.deep.equal(["Local"]);
  });
  it("says nothing when the server did not change the draft's dashboard", () => {
    const next = readBook(edit(loaded, "a", "Local"), [a, b], true);
    expect(changedElsewhere(next)).to.deep.equal([]);
  });
  it("keeps a draft deleted elsewhere in its place", () => {
    const next = readBook(edit(loaded, "a", "Local"), [b], true);
    expect(names(next.list)).to.deep.equal(["Local", "Bravo"]);
    expect(names(changedElsewhere(next))).to.deep.equal(["Local"]);
  });
  it("counts a written tab as saved, and a refused write as a draft again", () => {
    const edited = edit(loaded, "a", "Local");
    const sent = written(edited, edited.list[0]!);
    expect(drafts(sent)).to.deep.equal([]);
    expect(changedElsewhere(readBook(edit(sent, "a", "More"), [{ id: "a", name: "Local" }, b], true))).to.deep.equal([]);
    expect(names(drafts(unwritten(sent, edited.list[0]!, edited)))).to.deep.equal(["Local"]);
  });
  it("keeps a refused draft even when a read was made while it was being written", () => {
    const edited = edit(loaded, "a", "Local");
    const read = readBook(written(edited, edited.list[0]!), [a, b], true);
    expect(names(drafts(unwritten(read, edited.list[0]!, edited)))).to.deep.equal(["Local"]);
  });
  it("holds a change made elsewhere without moving a tab, and says it waits", () => {
    for (const fetched of [[{ id: "a", name: "Remote" }, b], [a], [a, b, { id: "c", name: "Charlie" }]]) {
      const held = holdBook(loaded, fetched);
      expect(held.list).to.equal(loaded.list);
      expect(waiting(held, false)).to.equal(true);
      expect(waiting(readBook(held, fetched, false), false)).to.equal(false);
    }
  });
  it("has nothing waiting after its own write, or once the change elsewhere is taken back", () => {
    const edited = edit(loaded, "a", "Local");
    const sent = written(edited, edited.list[0]!);
    expect(waiting(holdBook(sent, [{ id: "a", name: "Local" }, b]), false)).to.equal(false);
    expect(waiting(holdBook(holdBook(loaded, [b]), [a, b]), false)).to.equal(false);
  });
  it("leaves to the draft's warning a change of a tab being edited", () => {
    const held = holdBook(edit(loaded, "a", "Local"), [{ id: "a", name: "Remote" }, b]);
    expect(waiting(held, true)).to.equal(false);
    expect(names(changedElsewhere(held))).to.deep.equal(["Local"]);
  });
  it("puts a change made at once onto the version of the server", () => {
    const held = holdBook(loaded, [{ id: "a", name: "Remote" }]);
    expect(latest(held, held.list[0]!, false)).to.deep.equal({ id: "a", name: "Remote" });
    expect(latest(held, held.list[1]!, false)).to.equal(undefined);
    expect(latest(loaded, loaded.list[0]!, false)).to.equal(loaded.list[0]);
  });
});
