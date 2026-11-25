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
  const rights = DEFAULT_ROLES.find((r) => r.id === BUILT_IN_ROLE_IDS.lecture)!.rights;
  const reader: CommandContext = { origin: "ui", can: (right) => rights.some((g) => rightMatches(g, right)) };
  before(async () => {
    const dataRoot = join(mkdtempSync(join(tmpdir(), "light-reader-")), "data");
    mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
    copyFileSync(new URL("../../fixtures/bar4.qxf", import.meta.url), join(dataRoot, "fixtures", "bar4.qxf"));
    const cfg = { discovery: false, output: { routes: [] }, osc: { enabled: false }, midi: { active: "x", profiles: { x: { inputs: [], rtp: { enabled: false } } } } };
    plugin = new LightPlugin({ eventBus: new EventBus(), config: { get: () => cfg, set: async () => undefined }, dataRoot, midiNative: null });
    await plugin.commands.invoke("import.qxw", { xml: readFileSync(new URL("../../fixtures/synthetic.qxw", import.meta.url), "utf8"), apply: true }, systemContext());
  });

  it("reads what the two pages show", async () => {
    for (const name of ["venue.fixture.list", "venue.patch.check", "venue.canvas.list", "stage.zone.list", "venue.list", "show.list", "venue.library", "library.list", "target.list", "rule.list", "look.list"]) {
      await plugin.commands.invoke(name, {}, reader);
    }
  });

  it("is refused by every command that writes", async () => {
    const writers = plugin.commands.list().filter((def) => !def.readOnly);
    expect(writers.length).to.be.greaterThan(100);
    const allowed = writers.filter((def) => reader.can(def.right)).map((def) => def.name);
    expect(allowed, `writing commands the read-only role may call: ${allowed.join(", ")}`).to.deep.equal([]);
    for (const name of ["venue.fixture.put", "venue.fixture.delete", "venue.canvas.put", "stage.zone.put"]) {
      let code = "";
      await plugin.commands.invoke(name, {}, reader).catch((e: CommandError) => (code = e.code));
      expect(code, name).to.equal("forbidden");
    }
  });
});
