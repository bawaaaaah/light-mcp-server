import { expect } from "chai";
import { changedElsewhere, drafts, emptyBook, readBook, unwritten, written } from "../web/src/dashboard-drafts.js";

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
});
