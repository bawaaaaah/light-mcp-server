import path from "node:path";
import { withDefinitionLocks } from "../venue/definition-lock.js";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import { GoboImageStore } from "../venue/gobo-image-store.js";
import { MAX_ARCHIVE_BYTES } from "../data/archive.js";
import { installOwner, packInstall, readInstall, withoutSecretContent, withoutSecretItems, withoutSecretKeys } from "../data/install-archive.js";
import { inventoryInstallFiles, readInstallFile } from "../data/install-inventory.js";
import type { InstallMachine } from "../data/install-machine.js";
import { InstallOptionsSchema, planInstall, type InstallOptions } from "../data/install-plan.js";
import { applyInstallChanges, prepareInstallChanges } from "../data/install-restore.js";
import { ANSWERING_ORIGINS, type CommandRegistry, type Origin } from "./registry.js";

export interface InstallationServices {
  dataRoot: string;
  current(): { show: string; venue: string };
  machine(): InstallMachine | undefined;
  flush(): void;
  reload(affected: readonly string[]): Promise<void>;
}

/**
 * An export carries the secrets, the master token among them, and an import can set them: a person's own hand only,
 * never an AI client (an OAuth token is meant for /mcp alone).
 */
const SECRET_TRANSFER_ORIGINS: readonly Origin[] = ["ui", "cli"];
/** An AI client reads the inventory and the preview without the secret entries: not even their digests or whether they differ. */
const hidesSecrets = (origin: Origin): boolean => origin === "mcp";
/** What a restore may do for such a caller: nothing about secrets, whatever it asked or its archive holds. */
const withoutSecretOptions = (options: InstallOptions): InstallOptions => ({
  ...options, importSecrets: false, password: undefined, selected: options.selected && withoutSecretKeys(options.selected),
  copies: withoutSecretKeys(options.copies), replaceKinds: options.replaceKinds.filter((kind) => kind !== "secret"),
});
const exportPassword = z.string().min(1, { error: () => say("mot de passe vide : l’omettre pour exporter sans chiffrer", "empty password: leave it out to export unencrypted") }).max(1024).optional();
const archiveField = z.string().min(1).max(Math.ceil((MAX_ARCHIVE_BYTES + 16 * 1024 * 1024) / 3) * 4);
const importSchema = InstallOptionsSchema.extend({ archive: archiveField });

export function registerInstallCommands(reg: CommandRegistry, service: InstallationServices): void {
  const artwork = new GoboImageStore(service.dataRoot);
  const inspect = (artworkSelection?: ReadonlySet<string>, hidden = false) => {
    const machine = service.machine();
    const snapshot = machine?.snapshot();
    const all = inventoryInstallFiles(service.dataRoot, artworkSelection).concat(snapshot?.items ?? []);
    const items = hidden ? withoutSecretItems(all) : all;
    return { machine: machine && hidden ? { snapshot: () => machine.snapshot(), prepare: (files: ReadonlyMap<string, Uint8Array>, removed: readonly string[]) => machine.prepare(files, removed, true) } : machine, snapshot, items };
  };
  let applying = false;
  const restore = async (bytes: Uint8Array, asked: InstallOptions, apply: boolean, hidden = false) => {
    const options = hidden ? withoutSecretOptions(asked) : asked;
    if (applying) throw new Error(say("Une restauration est déjà en cours", "An installation restore is in progress"));
    if (apply) applying = true;
    try {
      const requested = options.selected && new Set(options.selected);
      const read = await readInstall(bytes, options.importSecrets ? options.password : undefined, requested);
      const content = hidden ? withoutSecretContent(read) : read;
      // A definition-only comparison needs no buffered live show data. Defer its flush until
      // an actual change requires a pre-import backup.
      const definitionsOnly = requested !== undefined && [...requested].every((key) => installOwner(key)?.kind === "definition");
      if (apply && !definitionsOnly) service.flush();
      const { items, machine, snapshot } = inspect(undefined, hidden);
      const preview = planInstall(content, items, options, service.current());
      const changes = prepareInstallChanges(content, items, preview, machine, artwork, requested);
      if (!apply) return preview;
      if (preview.errors.length) throw new Error(preview.errors.join("\n"));
      const affected = preview.rows.filter((row) => row.selected).map((row) => row.target);
      if (!affected.length && !changes.gobos?.size) return preview;
      if (definitionsOnly) service.flush();
      const before = definitionsOnly ? inspect() : { items, snapshot };
      const backup = await applyInstallChanges(service.dataRoot, before.items, before.snapshot, changes, () => service.reload(affected));
      return { ...preview, backup };
    } finally { if (apply) applying = false; }
  };
  reg.register({
    name: "install.inventory", title: "Inventaire de l’installation", titleEn: "Installation inventory", description: "Lists transferable installation items, their dependencies and content digests. From an AI client, secret entries are left out.", right: "auth:admin", origins: ANSWERING_ORIGINS, readOnly: true, profiles: ["setup"],
    schema: z.object({}), run: (_args, ctx) => ({ items: inspect(undefined, hidesSecrets(ctx.origin)).items }),
  });
  reg.register({
    name: "install.export", title: "Exporter l’installation", titleEn: "Export installation", description: "Exports exactly the selected installation items as a base64 ZIP. A password encrypts selected secrets. Written in the activity log; refused from an AI client.", right: "auth:admin", origins: SECRET_TRANSFER_ORIGINS, profiles: ["setup"],
    // not read-only, though nothing changes: an export is a line of the activity log. Its event carries no argument
    hints: "", changes: [], eventArgs: () => ({}),
    schema: z.object({ selected: z.array(z.string()), password: exportPassword }),
    run: ({ selected, password }, ctx) => withDefinitionLocks([path.join(service.dataRoot, "fixtures")], false, async () => {
      service.flush();
      const { items, snapshot } = inspect(new Set(selected));
      const bytes = await packInstall(items, selected, (name) => snapshot?.files.get(name) ?? readInstallFile(service.dataRoot, name), new Date(), password);
      return ctx.binary ? bytes : { archive: Buffer.from(bytes).toString("base64") };
    }),
  });
  reg.register({
    name: "install.preview", title: "Aperçu de l’import", titleEn: "Preview installation import", description: "Compares the selected archive items with this installation, including dependencies, conflicts and removals. From an AI client, secret entries are left out, those of the archive included.", right: "auth:admin", origins: ANSWERING_ORIGINS, readOnly: true, profiles: ["setup"],
    schema: importSchema, run: ({ archive, ...options }, ctx) => restore(ctx.binary?.upload ?? Buffer.from(archive, "base64"), options, false, hidesSecrets(ctx.origin)),
  });
  reg.register({
    name: "install.apply", title: "Importer l’installation", titleEn: "Import installation", description: "Backs up the destination, then applies the selected installation items, per-row copies and explicitly selected replacement categories. Refused from an AI client.", right: "auth:admin", origins: SECRET_TRANSFER_ORIGINS, hints: "D", changes: ["show", "shows", "machine", "definitions", "backups", "intentions", "colour-presets"], profiles: ["setup"],
    schema: importSchema, eventArgs: () => ({}), run: ({ archive, ...options }, ctx) => restore(ctx.binary?.upload ?? Buffer.from(archive, "base64"), options, true),
  });
}
