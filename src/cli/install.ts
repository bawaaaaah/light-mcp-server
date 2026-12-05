import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { InstallKindSchema, type InstallItem } from "../plugins/light/data/install-archive.js";
import { encodeInstallUpload, INSTALL_UPLOAD_TYPE } from "../plugins/light/data/install-wire.js";
import { defaultInstallItem } from "../plugins/light/data/install-plan.js";
import { CliError, type Caller } from "./client.js";

interface Options {
  apply?: boolean;
  check?: boolean;
  replace?: boolean;
  force?: boolean;
  select?: string[];
  category?: string[];
  copy?: string[];
  secrets?: boolean;
  "password-file"?: string;
}

export async function runInstallation(caller: Caller, positionals: string[], options: Options): Promise<number> {
  const [action, filename, extra] = positionals;
  if ((action !== "export" && action !== "import") || !filename || extra) {
    throw new CliError("usage : light install export|import <fichier.lightinstall>");
  }
  const password = options["password-file"] !== undefined ? (await readFile(options["password-file"], "utf8")).replace(/\r?\n$/, "") : undefined;
  if (password === "") throw new CliError("--password-file : le fichier est vide (retirer l’option pour se passer de mot de passe)");
  if (action === "export") {
    const { items } = await caller.call<{ items: InstallItem[] }>("install.inventory");
    const selected = options.select ?? items.filter((item) =>
      item.kind === "secret" ? options.secrets : defaultInstallItem(item),
    ).map((item) => item.key);
    const exportOptions = { selected, password };
    let bytes: Uint8Array;
    if (caller.http) {
      const response = await caller.http("/install/export", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(exportOptions),
      });
      if (!response.ok) await readResponse(response);
      bytes = new Uint8Array(await response.arrayBuffer());
    } else {
      const exported = await caller.call<{ archive: string }>("install.export", exportOptions);
      bytes = Buffer.from(exported.archive, "base64");
    }
    await saveArchive(filename, bytes, Boolean(options.force));
    console.log(`Archive écrite : ${filename}`);
    return 0;
  }
  if (options.apply && options.check) throw new CliError("--apply et --check sont incompatibles");
  if (options.category && !options.replace) throw new CliError("--category demande --replace");
  const archive = await readFile(filename);
  const operation = options.apply ? "apply" : "preview";
  const args = {
    selected: options.select, mode: options.replace ? "replace" : "merge",
    replaceKinds: options.category?.map((kind) => InstallKindSchema.parse(kind)),
    copies: options.copy, importSecrets: Boolean(options.secrets),
  };
  const result = caller.http
    ? (await readResponse(await caller.http(`/install/${operation}`, {
      method: "POST", body: encodeInstallUpload(archive, { ...args, password }),
      headers: { "content-type": INSTALL_UPLOAD_TYPE },
    }))).result
    : await caller.call(`install.${operation}`, { ...args, archive: archive.toString("base64"), password });
  console.log(JSON.stringify(result, null, 2));
  return 0;
}

async function readResponse(response: Response): Promise<{ error?: string; result?: unknown }> {
  const result = await response.json().catch(() => ({})) as { error?: string; result?: unknown };
  if (!response.ok) throw new CliError(result.error ?? response.statusText);
  return result;
}

async function saveArchive(filename: string, bytes: Uint8Array, replace: boolean): Promise<void> {
  const target = replace ? `${filename}.tmp-${randomUUID()}` : filename;
  await writeFile(target, bytes, { mode: 0o600, flag: "wx" });
  if (replace) {
    try {
      await rename(target, filename);
    } finally {
      await rm(target, { force: true });
    }
  }
}
