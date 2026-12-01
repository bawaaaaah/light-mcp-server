import { expect } from "chai";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ROLES, rightMatches } from "../../../src/core/auth.js";
import { BUILT_IN_ROLE_IDS } from "../../../src/core/built-in-roles.js";
import { EventBus } from "../../../src/core/event-bus.js";
import { LightPlugin } from "../../../src/plugins/light/light-plugin.js";
import { systemContext, type CommandContext, type CommandError } from "../../../src/plugins/light/commands/registry.js";

/**
 * The read-only account (decision of 2026-11-24) may consult the Lieu and Bibliothèque pages: the commands they read
 * are allowed, and every command that changes something stays refused.
 */
describe("read-only role on the venue and library pages", () => {
  let plugin: LightPlugin;
  const asRole = (id: string): CommandContext => {
    const rights = DEFAULT_ROLES.find((r) => r.id === id)!.rights;
    return { origin: "ui", can: (right) => rights.some((g) => rightMatches(g, right)) };
  };
  // the read-only account and the volunteer both hold dashboards:view alone for these pages
  const roles = [BUILT_IN_ROLE_IDS.lecture, BUILT_IN_ROLE_IDS.benevole];
  before(async () => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-reader-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    copyFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), join(dataRoot, "fixtures", "bar4.qxf"));
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    await plugin.commands.invoke("import.qxw", { xml: readFileSync(new URL("../../fixtures/synthetic.qxw", import.meta.url), "utf8"), apply: true }, systemContext());
  });

  it("reads what the two pages show, as the read-only account and the volunteer", async () => {
    for (const role of roles) for (const name of ["venue.fixture.list", "venue.patch.check", "venue.canvas.list", "stage.zone.list", "venue.list", "show.list", "venue.library", "library.list", "target.list", "rule.list", "look.list"]) {
      await plugin.commands.invoke(name, {}, asRole(role));
    }
  });

  it("is refused by every command that writes", async () => {
    const writers = plugin.commands.list().filter((def) => !def.readOnly);
    expect(writers.length).to.be.greaterThan(100);
    for (const role of roles) {
      // live actions (commands:*) are what a volunteer is for: none of them edits a venue or a library
      const allowed = writers.filter((def) => asRole(role).can(def.right) && !def.right.startsWith("commands:")).map((def) => def.name);
      expect(allowed, `writing commands ${role} may call: ${allowed.join(", ")}`).to.deep.equal([]);
    }
    const reader = asRole(BUILT_IN_ROLE_IDS.lecture);
    for (const name of ["venue.fixture.put", "venue.fixture.delete", "venue.delete", "venue.canvas.put", "stage.zone.put"]) {
      let code = "";
      await plugin.commands.invoke(name, {}, reader).catch((e: CommandError) => (code = e.code));
      expect(code, name).to.equal("forbidden");
    }
  });
});
