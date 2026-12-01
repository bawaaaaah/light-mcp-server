import { expect } from "chai";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moveToDeleted, type MoveOps } from "../../../src/plugins/light/data/move-to-deleted.js";

describe("moveToDeleted", () => {
  let root: string;
  const folder = (name: string, file = "a.json") => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), name);
    return dir;
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "light-move-"));
  });

  it("keeps the entry name as given: an underscore and a 64-character id stay as they are", () => {
    const long = "v" + "0123456789".repeat(6) + "abc"; // 64 characters
    expect(long).to.have.length(64);
    for (const id of ["salle_a", long]) {
      const target = moveToDeleted(folder(id), join(root, "bin"), `2026-01-01_00-00-00-${id}`);
      expect(target).to.equal(join(root, "bin", `2026-01-01_00-00-00-${id}`));
      expect(readFileSync(join(target, "a.json"), "utf8")).to.equal(id);
      expect(existsSync(join(root, id))).to.equal(false);
    }
  });

  it("numbers an entry taken in the same second, and keeps both", () => {
    const names = [1, 2, 3].map(() => moveToDeleted(folder("x"), join(root, "bin"), "2026-01-01_00-00-00-x"));
    expect(names.map((n) => n.slice(join(root, "bin").length + 1))).to.deep.equal(["2026-01-01_00-00-00-x", "2026-01-01_00-00-00-x-2", "2026-01-01_00-00-00-x-3"]);
    expect(readdirSync(join(root, "bin"))).to.have.length(3);
  });

  it("falls back to copy then removal when the bin is on another volume (EXDEV)", () => {
    const calls: string[] = [];
    const source = folder("far");
    const ops: MoveOps = {
      rename: () => { calls.push("rename"); throw Object.assign(new Error("cross-device"), { code: "EXDEV" }); },
      copy: (from, to) => { calls.push("copy"); mkdirSync(to, { recursive: true }); writeFileSync(join(to, "a.json"), readFileSync(join(from, "a.json"))); },
      remove: (file) => { calls.push("remove:" + (file === source ? "source" : "other")); },
    };
    const target = moveToDeleted(source, join(root, "bin"), "e", ops);
    expect(calls).to.deep.equal(["rename", "copy", "remove:source"]);
    expect(readFileSync(join(target, "a.json"), "utf8")).to.equal("far");
  });

  it("keeps the source and removes the half copy when the copy fails, and rethrows any other rename error", () => {
    const removed: string[] = [];
    const exdev = (): never => { throw Object.assign(new Error("cross-device"), { code: "EXDEV" }); };
    const source = folder("kept");
    expect(() => moveToDeleted(source, join(root, "bin"), "f", {
      rename: exdev,
      copy: () => { throw new Error("disk full"); },
      remove: (t) => void removed.push(t),
    })).to.throw("disk full");
    expect(removed).to.deep.equal([join(root, "bin", "f")]); // the half copy only
    expect(() => moveToDeleted(source, join(root, "bin"), "g", {
      rename: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); },
      copy: () => expect.fail("only EXDEV falls back to a copy"),
      remove: () => expect.fail("nothing is removed"),
    })).to.throw("denied");
    expect(existsSync(join(source, "a.json"))).to.equal(true);
  });

  it("names the entry and keeps the cause when the original cannot be removed after a full copy", () => {
    const source = folder("stuck");
    const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    let error: unknown;
    try {
      moveToDeleted(source, join(root, "bin"), "entry", {
        rename: () => { throw Object.assign(new Error("cross-device"), { code: "EXDEV" }); },
        copy: (from, to) => { mkdirSync(to, { recursive: true }); writeFileSync(join(to, "a.json"), readFileSync(join(from, "a.json"))); },
        remove: () => { throw denied; },
      });
    } catch (e) {
      error = e;
    }
    expect(error).to.be.instanceOf(Error);
    expect((error as Error).message).to.match(/copie complète est en corbeille \(bin[\\/]entry\)/).and.contain("à la main").and.contain("EACCES");
    expect((error as Error).cause).to.equal(denied);
    expect(readFileSync(join(root, "bin", "entry", "a.json"), "utf8")).to.equal("stuck"); // the copy is kept
  });

  it("reports the copy's own error when removing the half copy fails too", () => {
    const copyFailure = new Error("disk full");
    const source = folder("half");
    let error: unknown;
    try {
      moveToDeleted(source, join(root, "bin"), "entry", {
        rename: () => { throw Object.assign(new Error("cross-device"), { code: "EXDEV" }); },
        copy: () => { throw copyFailure; },
        remove: () => { throw new Error("cleanup failed"); },
      });
    } catch (e) {
      error = e;
    }
    expect(error).to.equal(copyFailure);
  });
});
