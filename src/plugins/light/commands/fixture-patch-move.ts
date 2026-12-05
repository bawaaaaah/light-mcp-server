import { createHash } from "node:crypto";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import { FolderStore, stableStringify } from "../data/store.js";
import type { DmxEngine } from "../engine/dmx-engine.js";
import { isDeepStrictEqual } from "node:util";
import type { ShowRuntime } from "../show/runtime.js";
import { beyondMessage, overlapMessage, patchBeyondUniverse, patchOverlaps, UNIVERSE_SLOTS } from "../venue/patch-check.js";
import { FixtureEditSchema, PatchedFixtureSchema } from "../venue/venue.js";
import type { CopyOpenVenue } from "./file-commands.js";
import { CommandError, type CommandRegistry } from "./registry.js";

export type PatchMoveScope = "copy" | "all";

export interface PatchMovePlan {
  sharedWith: string[];
  stopped: string[];
  warnings: string[];
  revision: string;
  copyRevision?: string;
}

export type PatchMoveResult = PatchMovePlan & { moved?: boolean; detached?: boolean; gone?: boolean };

export function registerFixturePatchMove(
  registry: CommandRegistry,
  engine: Pick<DmxEngine, "output">,
  show: ShowRuntime,
  options: {
    current: () => { show: string; venue: string };
    sharedWith: () => string[];
    copyOpenVenue: CopyOpenVenue;
  },
): void {
  const { venue } = show;
  let copying = false;
  registry.register({
    name: "venue.fixture.move",
    title: "Déplacer un appareil dans le patch",
    titleEn: "Move a fixture in the patch",
    description: "Moves one fixture by universe and address. dryRun reports overlaps and the shows sharing the venue without changing the patch. A shared venue requires the applicable plan revision (copyRevision for copy, revision for all) and shared: copy (move on this show's own copy; its playing looks stop), or all (move on the shared patch). Overlaps are warnings; the address and footprint must fit in the universe.",
    right: "show:write",
    profiles: ["setup"],
    hints: "DI",
    changes: ["patch", "motion", "show"],
    schema: z.object({
      id: z.string(),
      universe: z.number().int().min(1),
      address: z.number().int().min(1).max(UNIVERSE_SLOTS),
      dryRun: z.boolean().default(false),
      shared: z.enum(["copy", "all"]).optional(),
      revision: z.string().optional(),
    }),
    dry: ({ dryRun }) => dryRun,
    run: async ({ id, universe, address, dryRun, shared, revision }, context): Promise<PatchMoveResult> => {
      if (copying) throw new CommandError("failed", say("Un déplacement sur une copie est en cours. Réessayez.", "A move onto a copy is in progress. Try again."));
      const fixture = venue.fixtures.get(id);
      if (!fixture) return { gone: true, sharedWith: [], stopped: [], warnings: [], revision: "" };
      const unchanged = universe === fixture.universe && address === fixture.address;
      if (universe > engine.output.count && universe !== fixture.universe) throw new CommandError("invalid", say(
        `univers ${universe} hors de 1..${engine.output.count} (les univers de la sortie, Réglages)`,
        `universe ${universe} out of 1..${engine.output.count} (the output's universes, Settings)`,
      ));
      const sharedWith = unchanged ? [] : options.sharedWith().slice().sort();
      const resolved = venue.resolve(id);
      const name = (other: string) => venue.fixtures.get(other)?.name ?? other;
      // A fixture absent in this show may be installed in another one; report its footprints on shared patches.
      const ranges = venue.patchRanges(Boolean(sharedWith.length));
      const target = { id, universe, address, channels: "error" in resolved ? 1 : resolved.mode.channels.length };
      const beyond = patchBeyondUniverse([{ ...target, name: fixture.name, kind: "" }])[0];
      if (beyond && !unchanged) throw new CommandError("invalid", beyondMessage(beyond, name));
      const overlaps = patchOverlaps(ranges.map((range) => range.id === id ? { ...range, universe, address } : range))
        .filter((overlap) => overlap.a === id || overlap.b === id);
      const warnings = [
        ...("error" in resolved ? [resolved.error] : []),
        ...overlaps.map((overlap) => overlapMessage(overlap, name)),
      ];
      const playing = () => show.activeLooks().slice().sort();
      const activeLooks = sharedWith.length ? playing() : [];
      const stopped = activeLooks.map((look) => show.looks.get(look)?.name ?? look);
      const current = options.current();
      const patchRevision = createHash("sha256").update(stableStringify({ current, fixture, target, sharedWith, overlaps })).digest("hex");
      const copyRevision = sharedWith.length
        ? createHash("sha256").update(stableStringify({ patchRevision, activeLooks, stopped })).digest("hex")
        : undefined;
      const plan: PatchMovePlan = { sharedWith, stopped, warnings, revision: patchRevision, ...(copyRevision ? { copyRevision } : {}) };
      if (dryRun || unchanged) return plan;
      const expected = shared === "copy" && sharedWith.length ? copyRevision : patchRevision;
      if (revision !== undefined && revision !== expected) throw new CommandError("invalid", say(
        "Le patch, le partage du lieu ou les looks en jeu ont changé. Demandez un nouveau plan.",
        "The patch, venue sharing or playing looks changed. Request a new plan.",
      ), { plan });
      if (sharedWith.length && (!shared || revision === undefined)) throw new CommandError("invalid", say(
        `Ce lieu est partagé avec ${sharedWith.join(", ")}. Prévisualisez le déplacement et choisissez une portée.`,
        `This venue is shared with ${sharedWith.join(", ")}. Preview the move and choose its scope.`,
      ), { plan });

      const moved = { ...fixture, universe, address };
      if (sharedWith.length && shared === "copy") {
        copying = true;
        let sourceChanged = false;
        const stopWatching = venue.store.onChange(() => { sourceChanged = true; });
        try {
          const copy = await options.copyOpenVenue((root) => {
            const fixtures = new FolderStore(root).collection("fixtures", PatchedFixtureSchema);
            // The mode observation belongs to the source venue.
            fixtures.put(FixtureEditSchema.parse(moved));
          }, () => {
            if (sourceChanged || !isDeepStrictEqual(playing(), activeLooks)) {
              throw new CommandError("invalid", say(
                "Le patch ou les looks en jeu ont changé pendant la copie. Demandez un nouveau plan.",
                "The patch or playing looks changed while copying. Request a new plan.",
              ), { plan });
            }
          });
          if (!copy.detached) throw new CommandError("invalid", say("Le lieu n'est plus partagé. Demandez un nouveau plan.", "The venue is no longer shared. Request a new plan."));
          return { ...plan, moved: true, detached: true };
        } finally {
          stopWatching();
          copying = false;
        }
      }
      const result = await registry.invoke("venue.fixture.put", { fixture: moved, ...(shared === "all" ? { shared } : {}) }, context) as { warning?: string };
      return { ...plan, moved: true, warnings: plan.warnings.length ? plan.warnings : result.warning ? [result.warning] : [] };
    },
  });
}
