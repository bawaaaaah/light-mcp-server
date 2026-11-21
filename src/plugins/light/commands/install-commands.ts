import { z } from "zod";
import { say } from "../../../core/lang.js";
import { MAX_ARCHIVE_BYTES } from "../data/archive.js";
import { packInstall, readInstall } from "../data/install-archive.js";
import { inventoryInstallFiles, readInstallFile } from "../data/install-inventory.js";
import type { InstallMachine } from "../data/install-machine.js";
import { InstallOptionsSchema, planInstall, type InstallOptions } from "../data/install-plan.js";
import { applyInstallChanges, prepareInstallChanges } from "../data/install-restore.js";
import { ANSWERING_ORIGINS, type CommandRegistry } from "./registry.js";

export interface InstallationServices {
  dataRoot: string;
  current(): { show: string; venue: string };
  machine(): InstallMachine | undefined;
  flush(): void;
  reload(affected: readonly string[]): Promise<void>;
}

const archiveField = z.string().min(1).max(Math.ceil((MAX_ARCHIVE_BYTES + 16 * 1024 * 1024) / 3) * 4);
const importSchema = InstallOptionsSchema.extend({ archive: archiveField });

export function registerInstallCommands(reg: CommandRegistry, service: InstallationServices): void {
  const inspect = () => {
    const machine = service.machine();
    const snapshot = machine?.snapshot();
    const items = inventoryInstallFiles(service.dataRoot).concat(snapshot?.items ?? []);
    return { machine, snapshot, items };
  };
  let applying = false;
  const restore = async (bytes: Uint8Array, options: InstallOptions, apply: boolean) => {
    if (applying) throw new Error(say("Une restauration est déjà en cours", "An installation restore is in progress"));
    if (apply) applying = true;
    try {
      const content = await readInstall(bytes, options.importSecrets ? options.password : undefined, options.selected && new Set(options.selected));
      if (apply) service.flush();
      const { items, machine, snapshot } = inspect();
      const preview = planInstall(content, items, options, service.current());
      const changes = prepareInstallChanges(content, items, preview, machine);
      if (!apply) return preview;
      if (preview.errors.length) throw new Error(preview.errors.join("\n"));
      const affected = preview.rows.filter((row) => row.selected).map((row) => row.target);
      const backup = await applyInstallChanges(service.dataRoot, items, snapshot, changes, () => service.reload(affected));
      return { ...preview, backup };
    } finally { if (apply) applying = false; }
  };
  reg.register({
    name: "install.inventory", title: "Inventaire de l’installation", titleEn: "Installation inventory", description: "Lists transferable installation items, their dependencies and content digests.", right: "auth:admin", origins: ANSWERING_ORIGINS, readOnly: true, profiles: ["setup"],
    schema: z.object({}), run: () => ({ items: inspect().items }),
  });
  reg.register({
    name: "install.export", title: "Exporter l’installation", titleEn: "Export installation", description: "Exports exactly the selected installation items as a base64 ZIP. A password encrypts selected secrets.", right: "auth:admin", origins: ANSWERING_ORIGINS, readOnly: true, profiles: ["setup"],
    schema: z.object({ selected: z.array(z.string()), password: z.string().max(1024).optional() }),
    run: async ({ selected, password }, ctx) => {
      service.flush();
      const { items, snapshot } = inspect();
      const bytes = await packInstall(items, selected, (name) => snapshot?.files.get(name) ?? readInstallFile(service.dataRoot, name), new Date(), password);
      return ctx.binary ? bytes : { archive: Buffer.from(bytes).toString("base64") };
    },
  });
  reg.register({
    name: "install.preview", title: "Aperçu de l’import", titleEn: "Preview installation import", description: "Compares the selected archive items with this installation, including dependencies, conflicts and removals.", right: "auth:admin", origins: ANSWERING_ORIGINS, readOnly: true, profiles: ["setup"],
    schema: importSchema, run: ({ archive, ...options }, ctx) => restore(ctx.binary?.upload ?? Buffer.from(archive, "base64"), options, false),
  });
  reg.register({
    name: "install.apply", title: "Importer l’installation", titleEn: "Import installation", description: "Backs up the destination, then applies the selected installation items, per-row copies and explicitly selected replacement categories.", right: "auth:admin", origins: ANSWERING_ORIGINS, hints: "D", changes: ["show", "shows", "machine", "definitions", "backups", "intentions", "colour-presets"], profiles: ["setup"],
    schema: importSchema, eventArgs: () => ({}), run: ({ archive, ...options }, ctx) => restore(ctx.binary?.upload ?? Buffer.from(archive, "base64"), options, true),
  });
}
