import { expect } from "chai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, unzipSync, zipSync } from "fflate";
import { EventBus } from "../../../src/core/event-bus.js";
import { CommandError, systemContext } from "../../../src/plugins/light/commands/registry.js";
import { readArchive } from "../../../src/plugins/light/data/archive.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { LookSchema, SubLookSchema } from "../../../src/plugins/light/show/model.js";
import { subLookWriteIssue } from "../../../src/plugins/light/show/sub-looks.js";

const links = (...ids: string[]) => ids.map((id) => ({ look: id }));
const look = (id: string, ...children: string[]) => ({ id, name: id, canvas: "base", technique: { kind: "aucune" }, ...(children.length ? { subLooks: links(...children) } : {}) });
const archive = (...looks: ReturnType<typeof look>[]) => {
  const files: Record<string, Uint8Array> = { "manifest.json": strToU8(JSON.stringify({ format: "lightshow", version: 1, createdAt: new Date(0).toISOString() })) };
  for (const item of looks) files[`show/looks/${item.id}.json`] = strToU8(JSON.stringify(item));
  return zipSync(files);
};

describe("sub-look graph", () => {
  it("parses independent fades and tempo without changing looks that omit sub-looks", () => {
    expect(LookSchema.parse(look("child"))).not.to.have.property("subLooks");
    const overrides = { look: "child", entryFade: { mode: "parent" }, exitFade: { mode: "fixed", seconds: 0 }, tempo: { mode: "relative", multiplier: 0.5 } };
    expect(SubLookSchema.parse(overrides)).to.deep.equal({ ...overrides, restart: "continue" });
    expect(SubLookSchema.parse({ look: "child", restart: "restart", tempo: { mode: "fixed", bpm: 120 } }).restart).to.equal("restart");
    for (const invalid of [
      { ...overrides, look: "" },
      { ...overrides, entryFade: { mode: "parent", seconds: 1 } },
      { ...overrides, exitFade: { mode: "fixed", seconds: -1 } },
      { ...overrides, exitFade: { mode: "fixed", seconds: 31 } },
      { ...overrides, tempo: { mode: "relative", multiplier: 0 } },
      { ...overrides, tempo: { mode: "relative", multiplier: 17 } },
      { ...overrides, tempo: { mode: "fixed", bpm: 401 } },
    ]) expect(SubLookSchema.safeParse(invalid).success).to.equal(false);
  });

  it("permits shared children and checks depth from ancestors when a leaf changes", () => {
    const looks = [look("a", "b", "c"), look("b", "c"), look("c", "d"), look("d"), look("e")];
    const graph = new Map(looks.map((item) => [item.id, item]));
    expect(subLookWriteIssue(graph, look("other", "d"))).to.equal(undefined);
    expect(subLookWriteIssue(graph, look("d", "e"))).to.deep.equal({ kind: "depth", parent: "a", path: ["a", "b", "c", "d", "e"] });
    expect(subLookWriteIssue(graph, look("d", "c"))).to.include({ kind: "cycle" });
    expect(subLookWriteIssue(graph, look("d", "d"))).to.include({ kind: "cycle" });
  });

  it("reads archived links, including a dangling reference, and rejects duplicate links and cycles", () => {
    const parent = look("parent", "missing");
    expect(JSON.parse(readArchive(archive(parent)).show["looks/parent.json"])).to.deep.equal(parent);
    expect(() => readArchive(archive(look("a", "b", "b"), look("b")))).to.throw(/sous-look cité deux fois/);
    expect(() => readArchive(archive(look("a", "b"), look("b", "a")))).to.throw(/a → b → a/);
  });

  it("rejects duplicate internal look ids in an archive containing links", () => {
    const files = unzipSync(archive(look("child"), look("parent", "child")));
    files["show/looks/alternate.json"] = strToU8(JSON.stringify(look("child", "parent")));
    expect(() => readArchive(zipSync(files))).to.throw(/identifiant de look child en double/);
  });

  describe("show commands", () => {
    let root: string;
    let plugin: LightPlugin;
    const run = (name: string, args: unknown = {}) => plugin.commands.invoke(name, args, systemContext());
    const put = (item: ReturnType<typeof look>) => run("look.put", { look: item });
    const refusal = (request: Promise<unknown>) => request.then(() => { throw new Error("Expected refusal"); }, (error: unknown) => error);

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "light-sub-look-graph-"));
      const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false } };
      plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot: root, midiNative: null });
      plugin.runtime.venue.canvases.put({ id: "base", name: "Base", cells: 1, render: [] });
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it("guards writes and deletions, preserves forced deletes for lint, and lists abbreviated links", async () => {
      expect(await refusal(put(look("parent", "child")))).to.be.instanceOf(CommandError).and.have.property("detail").that.deep.equals({ kind: "missing", parent: "parent", child: "child" });
      await run("look.put", { look: { ...look("child"), danger: true } });
      expect(await refusal(put(look("parent", "child", "child")))).to.have.property("detail").that.deep.equals({ kind: "duplicate", parent: "parent", child: "child" });
      await put(look("parent", "child"));
      expect(await run("show.references", { kind: "look", id: "child" })).to.deep.equal({ uses: ["look « parent » (sous-look)"] });
      const listed = await run("look.list") as { id: string }[];
      expect(listed.find((item) => item.id === "parent")).to.include({ partial: true }).and.have.property("subLooks").that.deep.equals(["child"]);
      expect(await run("look.get", { id: "parent" })).to.have.property("subLooks").that.deep.equals([{ look: "child", restart: "continue" }]);
      const lint = async () => (await run("show.lint") as { issues: { where: string; message: string }[] }).issues.filter((issue) => issue.where === "look parent").map((issue) => issue.message);
      expect(await lint()).to.deep.equal(["démarre le sous-look « child » marqué dangereux", "le sous-look « child » n'a aucun effet"]);
      expect(await refusal(run("look.delete", { id: "child" }))).to.have.property("message").that.contains("look « parent » (sous-look)");
      await run("look.delete", { id: "child", force: true });
      await put(look("parent", "child"));
      expect(await lint()).to.deep.equal(["sous-look introuvable : child"]);
    });

    it("validates proposals in write order and refuses a revert that would strand another look", async () => {
      const change = (item: ReturnType<typeof look>) => ({ command: "look.put", args: { look: item } });
      const propose = (changes: ReturnType<typeof change>[]) => run("show.propose", { changes }) as Promise<{ valid: boolean; id: string }>;
      expect((await propose([change(look("parent", "child")), change(look("child"))])).valid).to.equal(false);
      const proposal = await propose([change(look("child")), change(look("parent", "child"))]);
      expect(proposal.valid).to.equal(true);
      await run("show.apply", { id: proposal.id });
      expect((await propose([change(look("child", "parent"))])).valid).to.equal(false);
      await put(look("other", "child"));
      expect(await refusal(run("show.revert", { id: proposal.id }))).to.have.property("message").that.contains("look other");
      await run("look.delete", { id: "other" });
      await run("show.revert", { id: proposal.id });
      expect(plugin.runtime.looks.has("child")).to.equal(false);
    });

    it("warns every non-dangerous ancestor once per reachable dangerous sub-look", async () => {
      await run("look.put", { look: { ...look("danger"), danger: true } });
      await put(look("branch-1", "danger"));
      await put(look("branch-2", "danger"));
      await put(look("root", "branch-1", "branch-2"));
      const { issues } = await run("show.lint") as { issues: { where: string; message: string }[] };
      expect(issues.filter((issue) => issue.message.includes("marqué dangereux")).map((issue) => issue.where)).to.deep.equal(["look branch-1", "look branch-2", "look root"]);
    });

    it("restores an orphaned edge on rollback and revert, while ordinary writes cannot add it", async () => {
      await put(look("child"));
      await put(look("parent", "child"));
      await run("look.delete", { id: "child", force: true });
      const change = { command: "look.put", args: { look: look("parent") } };
      const fails = { command: "look.put", args: { look: { ...look("blocked"), canvas: "unknown" } } };
      const bad = await run("show.propose", { changes: [change, fails] }) as { valid: boolean; id: string };
      expect(bad.valid).to.equal(true);
      expect(await refusal(run("show.apply", { id: bad.id }))).to.have.property("message").that.contains("rien n'a changé");
      expect(plugin.runtime.looks.get("parent")?.subLooks).to.deep.equal([{ look: "child", restart: "continue" }]);
      const good = await run("show.propose", { changes: [change] }) as { id: string };
      await run("show.apply", { id: good.id });
      expect(await refusal(run("look.put", { look: look("parent", "child"), restoredSubLookLinks: ["child"] }))).to.have.property("message").that.contains("sous-look introuvable");
      await run("show.revert", { id: good.id });
      expect(plugin.runtime.looks.get("parent")?.subLooks).to.deep.equal([{ look: "child", restart: "continue" }]);
    });

    it("takes back the resurrection of a missing child unless a new parent gained a link", async () => {
      await put(look("child"));
      await put(look("parent", "child"));
      await run("look.delete", { id: "child", force: true });
      const proposal = await run("show.propose", { changes: [{ command: "look.put", args: { look: look("child") } }] }) as { id: string };
      await run("show.apply", { id: proposal.id });
      await put(look("other", "child"));
      expect(await refusal(run("show.revert", { id: proposal.id }))).to.have.property("message").that.contains("look other");
      expect(plugin.runtime.looks.has("child")).to.equal(true);
      await run("look.delete", { id: "other" });
      await run("show.revert", { id: proposal.id });
      expect(plugin.runtime.looks.has("child")).to.equal(false);
      expect(plugin.runtime.looks.get("parent")?.subLooks).to.deep.equal([{ look: "child", restart: "continue" }]);
    });

    it("checks again for new parents immediately before deleting a child during revert", async () => {
      await put(look("edited"));
      const changes = [look("child"), { ...look("edited"), name: "Modified" }].map((item) => ({ command: "look.put", args: { look: item } }));
      const proposal = await run("show.propose", { changes }) as { id: string };
      await run("show.apply", { id: proposal.id });
      let concurrent: Promise<unknown> | undefined;
      const unsubscribe = plugin.commands.onCommand((event) => {
        const args = event.args as { look?: { id: string } };
        if (event.name === "look.put" && event.ok && args.look?.id === "edited") concurrent = put(look("other", "child"));
      });
      try {
        expect(await refusal(run("show.revert", { id: proposal.id }))).to.have.property("message").that.contains("look other");
        await concurrent;
        expect(plugin.runtime.looks.has("child")).to.equal(true);
        expect(plugin.runtime.looks.get("edited")?.name).to.equal("Modified");
        expect(plugin.runtime.looks.get("other")?.subLooks?.[0]?.look).to.equal("child");
      } finally {
        unsubscribe();
      }
    });

    it("rejects an ancestor and its descendant in the same direct exclusive group", async () => {
      await put(look("child"));
      await put(look("mid", "child"));
      await put(look("parent", "mid"));
      const group = { id: "exclusive", name: "Exclusive", exclusive: true, members: { looks: ["parent", "child"] } };
      const detail = { kind: "exclusive", parent: "parent", child: "child", group: "exclusive", groupName: "Exclusive" };
      expect(await refusal(run("group.put", { group }))).to.have.property("detail").that.deep.equals(detail);
      expect(await refusal(run("look.exclusive", { looks: group.members.looks, create: { name: "Exclusive" } }))).to.have.property("detail").that.deep.equals(detail);
      expect(plugin.runtime.groups.get("exclusive")).to.equal(undefined);
      await put(look("parent"));
      await run("group.put", { group });
      expect(await refusal(put(look("parent", "mid")))).to.have.property("detail").that.deep.equals(detail);
      plugin.runtime.looks.put(look("parent", "mid"));
      const { issues } = await run("show.lint") as { issues: { where: string; message: string }[] };
      expect(issues.some((issue) => issue.where === "look parent" && issue.message.includes("groupe exclusif"))).to.equal(true);
      await put(look("parent"));
    });

    it("previews exclusive-group membership and sub-look links in proposal write order", async () => {
      await put(look("child"));
      await put(look("parent"));
      const group = { id: "exclusive", name: "Exclusive", exclusive: true, members: { looks: ["parent", "child"] } };
      const groupChange = (exclusive: boolean) => ({ command: "group.put", args: { group: { ...group, exclusive } } });
      const linkChange = { command: "look.put", args: { look: look("parent", "child") } };
      type Preview = { valid: boolean; issues?: string[] };
      const propose = (changes: readonly (ReturnType<typeof groupChange> | typeof linkChange)[]) => run("show.propose", { changes }) as Promise<{ id: string; valid: boolean; preview: Preview[] }>;
      const exclusiveIssue = "le look parent et son sous-look child partagent le groupe exclusif « Exclusive »";
      await run("group.put", { group });
      expect(await run("show.diff", linkChange)).to.include({ valid: false }).and.have.property("issues").that.deep.equals([exclusiveIssue]);

      const wrongOrder = await propose([linkChange, groupChange(false)]);
      expect(wrongOrder.valid).to.equal(false);
      expect(wrongOrder.preview[0]?.issues).to.deep.equal([exclusiveIssue]);
      const pending = await propose([groupChange(false), linkChange]);
      expect(pending.preview.map((row) => row.valid)).to.deep.equal([true, true]);
      expect(plugin.runtime.groups.get(group.id)?.exclusive).to.equal(true);
      expect(plugin.runtime.looks.get("parent")?.subLooks).to.equal(undefined);
      await run("show.apply", { id: pending.id });
      expect(plugin.runtime.groups.get(group.id)?.exclusive).to.equal(false);
      expect(plugin.runtime.looks.get("parent")?.subLooks?.[0]?.look).to.equal("child");
      expect(await run("show.diff", { collection: "groups", object: group })).to.include({ valid: false }).and.have.property("issues").that.deep.equals([exclusiveIssue]);

      await run("show.revert", { id: pending.id });
      expect(plugin.runtime.groups.get(group.id)?.exclusive).to.equal(true);
      expect(plugin.runtime.looks.get("parent")?.subLooks).to.equal(undefined);
      const newConflict = await propose([groupChange(false), linkChange, groupChange(true)]);
      expect(newConflict.valid).to.equal(false);
      expect(newConflict.preview.map((row) => row.valid)).to.deep.equal([true, true, false]);
      expect(newConflict.preview[2]?.issues).to.deep.equal([exclusiveIssue]);
    });
  });
});
