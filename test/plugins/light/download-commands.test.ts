import { expect } from "chai";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { OneTimeTokens } from "../../../src/core/one-time-tokens.js";
import { OWN_EXTENSION_TYPE, registerDownloadCommands, type PreparedDownload } from "../../../src/plugins/light/commands/download-commands.js";
import { CommandRegistry, type CommandContext } from "../../../src/plugins/light/commands/registry.js";

/** export.download over stand-in export commands (T57): each kind runs its own command, with its right, as the caller. */
describe("export.download (T57)", () => {
  let tokens: OneTimeTokens<PreparedDownload>;
  let reg: CommandRegistry;
  /** The rights the caller holds right now: a test takes one away to play a lost right or a closed session. */
  let rights: Set<string>;
  let seen: { name: string; args: unknown; binary: boolean }[];
  let dataRoot: string;
  /** What each show archive was asked: with the venue or not. */
  let archived: boolean[];
  /** The store's clock, and what the command asked to run later (run by hand). */
  let now: number;
  let scheduled: { fn: () => void; ms: number }[];
  const ctx = (caller = "caller-a"): CommandContext => ({ origin: "ui", caller, can: (right) => right === "authenticated" || rights.has(right) });
  const token = (url: string) => url.split("/").at(-1)!;

  beforeEach(() => {
    now = 0;
    tokens = new OneTimeTokens<PreparedDownload>(30_000, () => now, { max: 8, perOwner: 2 });
    reg = new CommandRegistry();
    rights = new Set(["show:write", "dashboards:view", "auth:admin"]);
    seen = [];
    // export.mid writes data/exports (not read-only, as the real one); the others read
    const stub = (name: string, right: string, answer: (args: Record<string, unknown>, c: CommandContext) => unknown) =>
      reg.register({ name, title: name, titleEn: name, description: name, right, ...(name === "export.mid" ? { changes: [] } : { readOnly: true }), schema: z.object({}).passthrough(), run: (args: Record<string, unknown>, c) => {
        seen.push({ name, args, binary: Boolean(c.binary) });
        return answer(args, c);
      } });
    stub("library.get", "dashboards:view", () => ({ file: "Maker-Model.qxf", xml: "<FixtureDefinition/>" }));
    stub("fixture.definition.export", "dashboards:view", () => ({ file: "Maker-Model.qxf", xml: "", base64: Buffer.from([0xe9]).toString("base64"), corrected: true, applied: [{ part: "heads", message: "2" }], notExported: [] }));
    stub("export.mid", "show:write", () => ({ file: "exports/chant.mid", name: "Chant d’essai.mid", base64: Buffer.from("MThd").toString("base64"), missing: ["Refrain"] }));
    stub("install.export", "auth:admin", (_args, c) => (c.binary ? new Uint8Array([0x50, 0x4b]) : { archive: "UEs=" }));
    // a kept backup, and a .lightshow just outside data/backups that no name may reach
    dataRoot = join(mkdtempSync(join(tmpdir(), "light-download-")), "data");
    mkdirSync(join(dataRoot, "backups"), { recursive: true });
    writeFileSync(join(dataRoot, "backups", "show-2026-01-01.lightshow"), Buffer.from("PK-backup"));
    writeFileSync(join(dataRoot, "outside.lightshow"), Buffer.from("PK-outside"));
    archived = [];
    scheduled = [];
    registerDownloadCommands(reg, {
      tokens, validForMs: 30_000, basePath: "/api/plugins/light/public/download/", dataRoot,
      archive: (withVenue) => (archived.push(withVenue), { bytes: new Uint8Array([0x50, 0x4b]), name: "spectacle.lightshow" }),
      schedule: (fn, ms) => void scheduled.push({ fn, ms }),
    });
  });

  it("refuses a backup reached through a symbolic link: the file itself, or its folder", async () => {
    symlinkSync(join(dataRoot, "outside.lightshow"), join(dataRoot, "backups", "linked.lightshow"));
    const elsewhere = join(dataRoot, "..", "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "show-2026-01-02.lightshow"), Buffer.from("PK-elsewhere"));
    const linkedRoot = join(dataRoot, "..", "linked-data");
    mkdirSync(linkedRoot);
    symlinkSync(elsewhere, join(linkedRoot, "backups"));
    let error: unknown;
    try { await reg.invoke("export.download", { kind: "backup", args: { file: "linked.lightshow" } }, ctx()); } catch (e) { error = e; }
    expect(error, "a linked file").to.have.property("code", "failed");
    // the same command over a data folder whose backups/ is a link
    const other = new CommandRegistry();
    registerDownloadCommands(other, { tokens, validForMs: 30_000, basePath: "/x/", dataRoot: linkedRoot, archive: () => ({ bytes: new Uint8Array(), name: "s.lightshow" }), schedule: () => undefined });
    error = undefined;
    try { await other.invoke("export.download", { kind: "backup", args: { file: "show-2026-01-02.lightshow" } }, ctx()); } catch (e) { error = e; }
    expect(error, "a linked folder").to.have.property("code", "failed");
    expect(tokens.size).to.equal(0);
  });

  it("lets a link never read go once its 30 s are over, without any further request", async () => {
    await reg.invoke("export.download", { kind: "library", args: { id: "x" } }, ctx());
    expect(scheduled.map((s) => s.ms)).to.deep.equal([31_000]);
    now += 31_000;
    scheduled[0]!.fn();
    expect(tokens.size).to.equal(0);
  });

  it("refuses to prepare when every place holds someone's unread file, taking none of them", async () => {
    const others = Array.from({ length: 8 }, (_, i) => tokens.issue({ name: `f${i}`, type: "x", bytes: new Uint8Array(), allowed: () => true }, `account-${i}`));
    let error: unknown;
    try { await reg.invoke("export.download", { kind: "library", args: { id: "x" } }, ctx()); } catch (e) { error = e; }
    expect(error).to.have.property("code", "failed");
    expect((error as Error).message).to.match(/Trop de téléchargements en attente/);
    expect(others.every((t) => tokens.consume(t) !== undefined)).to.equal(true);
  });

  it("refuses a full store before the export runs: no MIDI file written, no event, no publication", async () => {
    for (let i = 0; i < 8; i++) tokens.issue({ name: `f${i}`, type: "x", bytes: new Uint8Array(), allowed: () => true }, `account-${i}`);
    let published = 0;
    reg.onStateChange = () => { published++; };
    const events: string[] = [];
    reg.onCommand((e) => events.push(e.name));
    let error: unknown;
    try { await reg.invoke("export.download", { kind: "midi", args: { song: "s" } }, ctx()); } catch (e) { error = e; }
    expect(error).to.have.property("code", "failed");
    expect(seen.map((s) => s.name)).to.deep.equal([]);
    expect(events).to.deep.equal([]);
    expect(published).to.equal(0);
  });

  it("checks the export's right before taking a place: a refused caller leaves the store as it was", async () => {
    rights.delete("dashboards:view");
    for (let i = 0; i < 7; i++) tokens.issue({ name: `f${i}`, type: "x", bytes: new Uint8Array(), allowed: () => true }, `account-${i}`);
    let error: unknown;
    try { await reg.invoke("export.download", { kind: "library", args: { id: "x" } }, ctx()); } catch (e) { error = e; }
    expect(error).to.have.property("code", "forbidden");
    expect(seen).to.deep.equal([]);
    // the last place is still free for someone who may
    rights.add("dashboards:view");
    await reg.invoke("export.download", { kind: "library", args: { id: "x" } }, ctx());
  });

  it("gives its place back when the export fails", async () => {
    for (let i = 0; i < 7; i++) tokens.issue({ name: `f${i}`, type: "x", bytes: new Uint8Array(), allowed: () => true }, `account-${i}`);
    let error: unknown;
    try { await reg.invoke("export.download", { kind: "backup", args: { file: "missing.lightshow" } }, ctx()); } catch (e) { error = e; }
    expect(error).to.have.property("code", "failed");
    await reg.invoke("export.download", { kind: "library", args: { id: "x" } }, ctx());
    expect(tokens.size).to.equal(8);
  });

  it("never lets two preparations at once count on the same last place", async () => {
    const slow = new CommandRegistry();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    let ran = 0;
    slow.register({ name: "library.get", title: "l", titleEn: "l", description: "l", right: "dashboards:view", readOnly: true, schema: z.object({}).passthrough(), run: async () => {
      ran++;
      await gate;
      return { file: "Maker-Model.qxf", xml: "<FixtureDefinition/>" };
    } });
    registerDownloadCommands(slow, { tokens, validForMs: 30_000, basePath: "/x/", dataRoot, archive: () => ({ bytes: new Uint8Array(), name: "s.lightshow" }), schedule: () => undefined });
    for (let i = 0; i < 7; i++) tokens.issue({ name: `f${i}`, type: "x", bytes: new Uint8Array(), allowed: () => true }, `account-${i}`);
    const first = slow.invoke("export.download", { kind: "library", args: { id: "x" } }, ctx("caller-a"));
    let error: unknown;
    try { await slow.invoke("export.download", { kind: "library", args: { id: "x" } }, ctx("caller-b")); } catch (e) { error = e; }
    expect(error).to.have.property("code", "failed");
    expect(ran).to.equal(1);
    finish();
    await first;
    expect(tokens.size).to.equal(8);
  });

  it("at the cap, makes room from files already read, never from an unread one", async () => {
    const others = Array.from({ length: 8 }, (_, i) => tokens.issue({ name: `f${i}`, type: "x", bytes: new Uint8Array(), allowed: () => true }, `account-${i}`));
    tokens.redeem(others[5]!, "a browser", 60_000);
    await reg.invoke("export.download", { kind: "library", args: { id: "x" } }, ctx());
    expect(others.map((t) => tokens.consume(t) !== undefined)).to.deep.equal([true, true, true, true, true, false, true, true]);
  });

  it("counts one publication and one notification for a MIDI file: the export's own", async () => {
    let published = 0;
    reg.onStateChange = () => { published++; };
    const events: { name: string; args: unknown }[] = [];
    reg.onCommand((e) => events.push({ name: e.name, args: e.args }));
    await reg.invoke("export.download", { kind: "midi", args: { song: "s" } }, ctx());
    expect(published).to.equal(1);
    expect(events.map((e) => e.name)).to.deep.equal(["export.mid"]);
  });

  it("serves a kept backup under its name, and refuses an unknown or escaping name without keeping a token", async () => {
    const r = (await reg.invoke("export.download", { kind: "backup", args: { file: "show-2026-01-01.lightshow" } }, ctx())) as { url: string; file: string };
    expect(r.file).to.equal("show-2026-01-01.lightshow");
    const file = tokens.consume(token(r.url))!;
    expect(file).to.include({ name: "show-2026-01-01.lightshow", type: "application/octet-stream" });
    expect(Buffer.from(file.bytes).toString()).to.equal("PK-backup");
    for (const name of ["missing.lightshow", "../outside.lightshow", "..\\outside.lightshow"]) {
      let error: unknown;
      try { await reg.invoke("export.download", { kind: "backup", args: { file: name } }, ctx()); } catch (e) { error = e; }
      expect(error, name).to.have.property("code", "failed");
    }
    expect(tokens.size).to.equal(0);
    rights.delete("show:write");
    let refused: unknown;
    try { await reg.invoke("export.download", { kind: "backup", args: { file: "show-2026-01-01.lightshow" } }, ctx()); } catch (e) { refused = e; }
    expect(refused).to.have.property("code", "forbidden");
  });

  it("packs the show with or without its venue, as asked (with it by default)", async () => {
    await reg.invoke("export.download", { kind: "show", args: { venue: false } }, ctx());
    await reg.invoke("export.download", { kind: "show" }, ctx());
    expect(archived).to.deep.equal([false, true]);
  });

  it("types our own extensions as opaque files, so WebKit keeps their name (no .lightshow.zip, no .qxf.xml)", async () => {
    const show = (await reg.invoke("export.download", { kind: "show" }, ctx())) as { url: string; file: string };
    expect(show.file).to.match(/\.lightshow$/);
    expect(tokens.consume(token(show.url))).to.include({ type: OWN_EXTENSION_TYPE });
    const library = (await reg.invoke("export.download", { kind: "library", args: { id: "x" } }, ctx())) as { url: string; file: string };
    expect(library.file).to.match(/\.qxf$/);
    expect(tokens.consume(token(library.url))).to.include({ type: OWN_EXTENSION_TYPE });
    expect(OWN_EXTENSION_TYPE).to.equal("application/octet-stream");
  });

  it("keeps the export's right to check at the download: a right lost after the preparation refuses the file", async () => {
    const r = (await reg.invoke("export.download", { kind: "library", args: { id: "x" } }, ctx())) as { url: string; file: string };
    expect(r.file).to.equal("Maker-Model.qxf");
    const file = tokens.consume(token(r.url))!;
    expect(file.allowed()).to.equal(true);
    rights.delete("dashboards:view");
    expect(file.allowed()).to.equal(false);
  });

  it("refuses the preparation when the export's own right is missing, and keeps nothing", async () => {
    rights.delete("show:write");
    let error: unknown;
    try { await reg.invoke("export.download", { kind: "midi", args: { song: "s" } }, ctx()); } catch (e) { error = e; }
    expect(error).to.have.property("code", "forbidden");
    expect(tokens.size).to.equal(0);
  });

  it("names the MIDI file after the song's title and says the sections it could not mark", async () => {
    const r = (await reg.invoke("export.download", { kind: "midi", args: { song: "s" } }, ctx())) as { url: string; file: string; detail: unknown };
    expect(seen.at(-1)).to.deep.include({ name: "export.mid", args: { song: "s", inline: true } });
    expect(r.file).to.equal("Chant d’essai.mid");
    expect(r.detail).to.deep.equal({ missing: ["Refrain"] });
    const file = tokens.consume(token(r.url))!;
    expect(file).to.include({ name: "Chant d’essai.mid", type: "audio/midi" });
    expect(Buffer.from(file.bytes).toString()).to.equal("MThd");
  });

  it("keeps a .qxf's own bytes (base64 when not UTF-8) and what its corrections wrote", async () => {
    const r = (await reg.invoke("export.download", { kind: "definition", args: { fixture: "f", corrections: true } }, ctx())) as { url: string; detail: unknown };
    expect(r.detail).to.deep.equal({ corrected: true, applied: [{ part: "heads", message: "2" }], notExported: [] });
    const file = tokens.consume(token(r.url))!;
    expect(file.type).to.equal("application/octet-stream");
    expect([...file.bytes]).to.deep.equal([0xe9]);
  });

  it("asks the installation in binary, keeps its password out of the answer, and checks auth:admin at the download", async () => {
    const r = (await reg.invoke("export.download", { kind: "installation", args: { selected: ["a"], password: "secret-du-test" } }, ctx())) as Record<string, unknown> & { url: string };
    expect(seen.at(-1)).to.deep.equal({ name: "install.export", args: { selected: ["a"], password: "secret-du-test" }, binary: true });
    expect(JSON.stringify(r)).to.not.contain("secret-du-test");
    const file = tokens.consume(token(r.url))!;
    expect(file).to.include({ name: "installation.lightinstall", type: "application/octet-stream" });
    expect([...file.bytes]).to.deep.equal([0x50, 0x4b]);
    rights.delete("auth:admin");
    expect(file.allowed()).to.equal(false);
  });

  it("puts no password in any command event, and would say only the kind if it published one", async () => {
    const events: { name: string; args: unknown }[] = [];
    reg.onCommand((e) => events.push({ name: e.name, args: e.args }));
    await reg.invoke("export.download", { kind: "installation", args: { selected: ["a"], password: "secret-du-test" } }, ctx());
    expect(JSON.stringify(events)).to.not.contain("secret-du-test");
    const def = reg.get("export.download")!;
    expect(def.eventArgs!({ kind: "installation", args: { password: "secret-du-test" } })).to.deep.equal({ kind: "installation" });
  });

  it("is not a read-only command: the midi kind writes data/exports", () => {
    const def = reg.get("export.download")!;
    expect(def.readOnly).to.not.equal(true);
    expect(def.changes).to.deep.equal([]);
  });

  it("refuses arguments that do not fit the kind as invalid (not a failure)", async () => {
    for (const bad of [{ kind: "show", args: { venue: "no" } }, { kind: "show", args: { other: 1 } }, { kind: "backup", args: {} }]) {
      let error: unknown;
      try { await reg.invoke("export.download", bad, ctx()); } catch (e) { error = e; }
      expect(error, JSON.stringify(bad)).to.have.property("code", "invalid");
      expect((error as Error).message, JSON.stringify(bad)).to.match(/^args/);
    }
    expect(tokens.size).to.equal(0);
  });

  it("keeps each caller's pending files apart: one caller preparing many never evicts another's", async () => {
    const theirs = (await reg.invoke("export.download", { kind: "library", args: { id: "x" } }, ctx("caller-b"))) as { url: string };
    const mine: string[] = [];
    for (let i = 0; i < 5; i++) mine.push(((await reg.invoke("export.download", { kind: "library", args: { id: "x" } }, ctx("caller-a"))) as { url: string }).url);
    expect(tokens.consume(token(theirs.url))).to.not.equal(undefined);
    expect(mine.map((url) => tokens.consume(token(url)) !== undefined)).to.deep.equal([false, false, false, true, true]);
  });

  it("says plainly when an export command is missing, instead of crashing", async () => {
    const bare = new CommandRegistry();
    registerDownloadCommands(bare, { tokens, validForMs: 30_000, basePath: "/x/", dataRoot, archive: () => ({ bytes: new Uint8Array(), name: "s.lightshow" }) });
    let error: unknown;
    try { await bare.invoke("export.download", { kind: "library", args: { id: "x" } }, ctx()); } catch (e) { error = e; }
    expect(error).to.have.property("code", "failed");
    expect((error as Error).message).to.match(/library\.get/);
  });
});
