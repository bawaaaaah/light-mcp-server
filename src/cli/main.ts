#!/usr/bin/env node
/**
 * CLI `light` (docs/specs/data-cli-sdk.md). Thin adapters on the command layer: over HTTP when a
 * server runs, in-process on the data folders otherwise (`--offline` forces it).
 */
import { parseArgs } from "node:util";
import path from "node:path";
import { AuthService, newMasterToken, resolveAuthToken } from "../core/auth.js";
import { ConfigStore } from "../core/config-store.js";
import { bootstrap } from "../index.js";
import { configPath as resolveConfigPath, dataRoot } from "../core/paths.js";
import { getEnvBool } from "../core/env.js";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { runInstallation } from "./install.js";
import { connect, CliError, localServerUrl, reachable, type Caller } from "./client.js";
import { attachmentName } from "./download-name.js";
import { readPassword, writeSecret } from "./secret.js";
import type { SecretKind } from "../core/input-limits.js";
import { applyRestore, readArchive, restoreBackupDir, type FolderDiff, type RestorePreview } from "../plugins/light/data/archive.js";
import { FixturePolicySchema, type FixturePolicy, type FixtureSummary } from "../plugins/light/data/archive-fixtures.js";

const USAGE = `light <commande>
  serve [--port 8790] [--host 0.0.0.0] [--stdio] [--no-http] [--standby | --live]
                                  lance le serveur (--standby : n'envoie rien, QLC+ tient les nodes)
  token [--new]                   jeton maître (clients MCP, scripts) ; --new : le renouveler, sans l'afficher
  pin <utilisateur> <pin>         PIN d'un utilisateur, à la place de son mot de passe (un nom de rôle
                                  crée l'utilisateur de ce rôle)
  password <utilisateur> [--password-file <fichier>]
                                  mot de passe, à la place du PIN : demandé sans écho, ou lu sur l'entrée
                                  standard ou dans le fichier — jamais en argument
  roles                           liste des rôles
  users                           liste des utilisateurs (rôle, PIN ou mot de passe)
  check                           vérifie le show (lint) ; code de sortie 1 en cas d'erreur
  selftest [--cadence]            auto-test (mappings, exclusivité, latence, cadence)
  import qxw <fichier> [--apply] [--replace] [--force]
                                  import d'un workspace QLC+ (proposition, puis --apply) ; une réimportation
                                  garde les retouches faites à la main (--replace : les écraser) ; un autre
                                  workspace que celui du show est refusé (--force : l'importer quand même)
  export cuesheet [--setlist id]  feuille de conduite (Markdown)
  export notes [--csv]            table des notes MIDI
  export board [--song id]        planche (storyboard SVG) d'un chant
  export mid [--song id]          fichier MIDI d'un chant (notes des looks, Program Change des programmes)
  export programs [--shell f]     un clip Ableton .alc par programme de règles (Program Change au lancement)
  export ableton [--shell f]      MIDI Effect Rack depuis la coquille (data/private/)
  export qxf <fabricant> <modèle> | --fixture id [--corrections] [--out f] [--force]
                                  définition .qxf de la bibliothèque (QLC+) ; --corrections : avec celles de ce lieu ;
                                  --out : le fichier (un dossier, ou un nom finissant par / créé au besoin : sous le
                                  nom QLC+ Fabricant-Modèle.qxf), sinon la sortie ; un fichier existant : --force
  export liveset --setlist id --als f --track nom
                                  pose la setlist dans une copie du Live Set (Live fermé)
  osc-table                       adresses OSC
  show list                       shows de la machine (le show ouvert est marqué)
  show new <nom> [--from id] [--venue current|copy|new]
                                  nouveau show, vide ou copie d'un autre (« Enregistrer sous »), puis ouvert
  show open <id>                  ouvre un autre show (et son lieu)
  show rename <nom>               renomme le show ouvert
  show reset [--with-venue]       vide le show ouvert (et son lieu), après une sauvegarde
  show venue set <lieu> [--show id]  fait jouer un show sur un lieu existant (partagé avec ses autres shows)
  show venue detach [--show id]   donne au show sa propre copie du lieu qu'il partage
  venue list                      lieux de la machine et shows qui les utilisent
  venue delete <lieu>             supprime un lieu sans show (corbeille data/backups/deleted-venues)
  venue positions <lieu> [--apply]  reprend les positions d'un autre lieu (aperçu sans --apply)
  backup list|create [libellé]|restore <fichier> [--check] [--fixtures missing|replace|none] [--keep-machine <ids>]
                                  sauvegardes .lightshow gardées dans data/backups
  install export <fichier.lightinstall> [--select <clé>...] [--secrets] [--password-file <fichier>]
  install import <fichier.lightinstall> [--apply] [--replace --category <type>...] [--select <clé>...]
                                  export et restauration de l’installation complète ; import en aperçu par défaut
  pack [fichier] [--no-venue]     sauvegarde .lightshow
  unpack <fichier> [--check] [--fixtures missing|replace|none] [--keep-machine <ids>]
                                  restaure une sauvegarde (avec copie de l'existant) ; --check : différences seulement ;
                                  définitions .qxf de l'archive : missing (défaut) ajoute les absentes, replace remplace aussi les différentes, none n'y touche pas
  standby on|off                  sortie en veille / reprendre la main
  activity [--limit 30]           activité récente : quand, qui, d'où, quoi, sur quel objet
  call <commande> [json] [--check]  n'importe quelle commande (voir « commands ») ;
                                  --check : ce qu'un enregistrement (*.put) changerait, sans écrire
  commands                        liste des commandes
Options communes : --offline (ouvre les données sans passer par le serveur), --url http://hôte:port`;


const DATA_ROOT = dataRoot();
const configPath = resolveConfigPath();

async function machine(): Promise<{ store: ConfigStore; auth: AuthService; token: string }> {
  const store = new ConfigStore({ filePath: configPath });
  await store.load();
  const token = await resolveAuthToken(store);
  return { store, auth: new AuthService(token, store), token };
}

/** `light pin`, `light password`: a refusal is said in a line, never with what was typed. */
async function storeSecret(user: string, kind: SecretKind, read: () => Promise<string>): Promise<void> {
  try {
    const value = await read();
    if (!value) throw new CliError(kind === "pin" ? "PIN vide" : "mot de passe vide");
    await writeSecret(await machine(), user, kind, value);
    console.log(`${kind === "pin" ? "PIN" : "Mot de passe"} de « ${user} » enregistré.`);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
}

const [command, ...rest] = process.argv.slice(2);
switch (command) {
  case "serve": {
    const { values } = parseArgs({
      args: rest,
      options: { port: { type: "string" }, host: { type: "string" }, stdio: { type: "boolean", default: false }, "no-http": { type: "boolean", default: false }, standby: { type: "boolean" }, live: { type: "boolean" } },
    });
    if (values.standby && values.live) {
      console.error("--standby et --live sont incompatibles");
      process.exit(1);
    }
    const standby = values.standby ? true : values.live ? false : undefined;
    const running = await bootstrap({ configPath, port: values.port ? Number(values.port) : undefined, host: values.host, stdio: values.stdio, http: !values["no-http"], light: standby === undefined ? undefined : { standby } });
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      await running.stop();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
    // Windows has no SIGTERM: its tray app (windows/) asks for a clean stop by closing our stdin, which
    // also happens when the app dies. Not with --stdio, whose stdin carries MCP.
    if (getEnvBool("LIGHT_STOP_ON_STDIN_CLOSE", false) && !values.stdio) {
      process.stdin.on("end", () => void shutdown()).on("close", () => void shutdown()).on("error", () => void shutdown()).resume();
    }
    break;
  }
  case "token": {
    if (rest.includes("--new")) {
      // never printed: a token on a screen or in a log is a token to renew again
      const { store, token } = await machine();
      const base = localServerUrl(store);
      if (await reachable(base)) {
        // the running server rewrites the whole config from memory: it must make the change itself
        const res = await fetch(`${base}/api/auth/master-token`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
        if (!res.ok) {
          console.error(`Renouvellement refusé par le serveur (${res.status}).`);
          process.exit(1);
        }
        console.log("Jeton maître renouvelé par le serveur, qui l'applique déjà (non affiché ; « light token » pour le lire).");
      } else {
        await store.setServerAuthToken(newMasterToken());
        console.log("Jeton maître renouvelé (non affiché ; « light token » pour le lire) : le serveur le prendra à son démarrage.");
      }
      console.log("À mettre à jour : les clients qui ont le jeton en dur (scripts, clients MCP par jeton) et les onglets ouverts avec lui ; le menu de la barre le relit tout seul. Les sessions par PIN ou mot de passe, les clés et les connexions OAuth restent valides.");
      break;
    }
    console.log((await machine()).token);
    break;
  }
  case "pin": {
    const [role, pin] = rest;
    if (!role || !pin) {
      console.error("usage : light pin <utilisateur> <pin>");
      process.exit(1);
    }
    await storeSecret(role, "pin", () => Promise.resolve(pin));
    break;
  }
  case "password": {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { "password-file": { type: "string" } } });
    const [user, extra] = positionals;
    if (!user || extra !== undefined) {
      console.error("usage : light password <utilisateur> [--password-file <fichier>] (le mot de passe ne se passe pas en argument)");
      process.exit(1);
    }
    await storeSecret(user, "password", () => readPassword(values["password-file"]));
    break;
  }
  case "users": {
    for (const u of (await machine()).auth.users()) console.log(`${u.id.padEnd(20)} ${u.name.padEnd(24)} ${u.roleName.padEnd(24)} ${u.hasPassword ? "mot de passe défini" : `PIN ${u.hasPin ? "défini" : "—"}`}${u.disabled ? "  (désactivé)" : ""}`);
    break;
  }
  case "roles": {
    for (const r of (await machine()).auth.roles()) console.log(`${r.id.padEnd(10)} ${r.name.padEnd(24)} droits : ${r.rights.join(", ")}`);
    break;
  }
  case undefined:
  case "help":
  case "--help":
    console.log(USAGE);
    break;
  default: {
    try {
      process.exitCode = await runCommand(command, rest);
    } catch (err) {
      console.error(err instanceof CliError ? err.message : (err as Error).stack);
      process.exitCode = 1;
    }
  }
}

/** Commands that go through the command layer; returns the exit code. */
async function runCommand(name: string, argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      offline: { type: "boolean", default: false },
      url: { type: "string" },
      apply: { type: "boolean", default: false },
      replace: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      cadence: { type: "boolean", default: false },
      setlist: { type: "string" },
      song: { type: "string" },
      csv: { type: "boolean", default: false },
      shell: { type: "string" },
      als: { type: "string" },
      track: { type: "string" },
      "no-venue": { type: "boolean", default: false },
      check: { type: "boolean", default: false },
      from: { type: "string" },
      venue: { type: "string" },
      show: { type: "string" },
      "with-venue": { type: "boolean", default: false },
      limit: { type: "string" },
      fixtures: { type: "string" },
      "keep-machine": { type: "string" },
      fixture: { type: "string" },
      corrections: { type: "boolean", default: false },
      out: { type: "string" },
      select: { type: "string", multiple: true },
      category: { type: "string", multiple: true },
      copy: { type: "string", multiple: true },
      secrets: { type: "boolean", default: false },
      "password-file": { type: "string" },
    },
  });
  const caller = await connect({ configPath, dataRoot: DATA_ROOT, url: values.url, offline: values.offline, installation: name === "install" ? positionals[0] : undefined, token: async () => (await machine()).token });
  if (caller.mode === "offline") console.error("(serveur injoignable : données ouvertes directement)");
  const json = (v: unknown) => console.log(JSON.stringify(v, null, 2));
  try {
    switch (name) {
      case "check": {
        const lint = await caller.call<{ ok: boolean; issues: { level: string; where: string; message: string }[] }>("show.lint");
        for (const i of lint.issues) console.log(`${i.level === "erreur" ? "✖" : i.level === "info" ? "ℹ" : "⚠"} ${i.where} : ${i.message}`);
        console.log(lint.ok ? "✔ show valide" : "✖ erreurs à corriger");
        return lint.ok ? 0 : 1;
      }
      case "selftest": {
        type R = { total: number; passed: number; failed: { label: string; mapping: string; reason: string }[]; untested?: { label: string; mapping: string; reason: string }[]; exclusivity: { group: string; ok: boolean; detail?: string }[]; latencyMs: { p50: number; max: number }; cadence?: { bpm: number; looks: { look: string; ok: boolean; measuredMs?: number; expectedMs: number; detail?: string }[] } };
        const r = await caller.call<R>("selftest.run", { cadence: values.cadence });
        console.log(`Mappings : ${r.passed}/${r.total} · latence ${r.latencyMs.p50} ms (max ${r.latencyMs.max} ms)`);
        for (const f of r.failed) console.log(`  ✖ ${f.label || f.mapping} : ${f.reason}`);
        for (const u of r.untested ?? []) console.log(`  – ${u.label || u.mapping} : ${u.reason}`);
        for (const e of r.exclusivity) console.log(`  ${e.ok ? "✔" : "✖"} exclusivité ${e.group}${e.detail ? ` : ${e.detail}` : ""}`);
        if (r.cadence) {
          console.log(`Cadence à ${r.cadence.bpm} BPM :`);
          for (const c of r.cadence.looks) console.log(`  ${c.ok ? "✔" : "✖"} ${c.look} ${c.measuredMs ?? "—"} / ${Math.round(c.expectedMs)} ms${c.detail ? ` (${c.detail})` : ""}`);
        }
        const ok = r.failed.length === 0 && r.exclusivity.every((e) => e.ok) && (r.cadence?.looks.every((c) => c.ok) ?? true);
        return ok ? 0 : 1;
      }
      case "import": {
        const [kind, file] = positionals;
        if (kind !== "qxw" || !file) throw new CliError("usage : light import qxw <fichier> [--apply]");
        json(await caller.call("import.qxw", { xml: readFileSync(file, "utf8"), apply: values.apply, replace: values.replace, force: values.force }));
        if (!values.apply) console.error("(proposition seulement : relancer avec --apply pour écrire)");
        return 0;
      }
      case "export": {
        const [kind] = positionals;
        if (kind === "cuesheet") console.log(await caller.call<string>("export.cuesheet", values.setlist ? { setlist: values.setlist } : {}));
        else if (kind === "notes") console.log(await caller.call<string>("export.notes", { format: values.csv ? "csv" : "markdown" }));
        else if (kind === "mid") json(await caller.call("export.mid", values.song ? { song: values.song } : {}));
        else if (kind === "programs") json(await caller.call("export.ableton.programs", values.shell ? { shell: values.shell } : {}));
        else if (kind === "board") console.log(await caller.call<string>("export.board", values.song ? { song: values.song } : {}));
        else if (kind === "ableton") json(await caller.call("export.ableton.rack", values.shell ? { shell: values.shell } : {}));
        else if (kind === "qxf") {
          const [, manufacturer, model] = positionals;
          const usage = "usage : light export qxf <fabricant> <modèle> | --fixture id [--corrections] [--out fichier|dossier/] [--force]";
          if (values.fixture ? manufacturer !== undefined || model !== undefined : !manufacturer || !model) throw new CliError(usage);
          type R = { file: string; xml: string; base64?: string; applied: { message: string }[]; notExported: { message: string }[] };
          const r = await caller.call<R>("fixture.definition.export", { ...(values.fixture ? { fixture: values.fixture } : { manufacturer, model }), corrections: values.corrections });
          const bytes = r.base64 ? Buffer.from(r.base64, "base64") : Buffer.from(r.xml, "utf8");
          if (!values.out) process.stdout.write(bytes);
          else {
            // a folder (existing, or named with a trailing slash: created) gets the file under QLC+'s name
            const folder = /[/\\]$/.test(values.out) || (existsSync(values.out) && statSync(values.out).isDirectory());
            if (folder) mkdirSync(values.out, { recursive: true });
            const target = folder ? path.join(values.out, path.basename(r.file)) : values.out;
            if (existsSync(target) && !values.force) throw new CliError(`${target} existe déjà (--force : l'écraser)`);
            writeFileSync(target, bytes);
            console.error(`écrit : ${target}`);
          }
          for (const n of r.applied) console.error(`écrit dans le fichier : ${n.message}`);
          for (const n of r.notExported) console.error(`non exporté : ${n.message}`);
        } else if (kind === "liveset") {
          if (!values.setlist || !values.als || !values.track) throw new CliError("usage : light export liveset --setlist <id> --als <fichier> --track <piste>");
          json(await caller.call("export.liveset", { setlist: values.setlist, als: values.als, track: values.track }));
        } else throw new CliError("usage : light export cuesheet | notes | board | mid | programs | ableton | qxf | liveset");
        return 0;
      }
      case "osc-table":
        json(await caller.call("osc.table"));
        return 0;
      case "standby": {
        const [on] = positionals;
        if (on !== "on" && on !== "off") throw new CliError("usage : light standby on|off");
        json(await caller.call("output.standby", { on: on === "on" }));
        return 0;
      }
      case "show": {
        const [action, arg] = positionals;
        if (action === "list") for (const sh of await caller.call<{ id: string; name: string; venue: string; active: boolean }[]>("show.list")) console.log(`${sh.active ? "▶" : " "} ${sh.id.padEnd(24)} ${sh.name}  (lieu ${sh.venue})`);
        else if (action === "new" && arg) json(await caller.call("show.create", { name: arg, from: values.from, venue: values.venue }));
        else if (action === "open" && arg) json(await caller.call("show.open", { id: arg }));
        else if (action === "rename" && arg) json(await caller.call("show.rename", { name: arg }));
        else if (action === "reset") json(await caller.call("show.reset", { venue: values["with-venue"] }));
        else if (action === "venue" && arg === "set" && positionals[2]) json(await caller.call("show.venue.set", { venue: positionals[2], show: values.show }));
        else if (action === "venue" && arg === "detach") json(await caller.call("show.venue.detach", { show: values.show }));
        else throw new CliError("usage : light show list|new <nom>|open <id>|rename <nom>|reset [--with-venue]|venue set <lieu> [--show id]|venue detach [--show id]");
        return 0;
      }
      case "venue": {
        const [action, arg] = positionals;
        if (action === "list") {
          const venues = await caller.call<{ id: string; fixtures: number; shows: string[]; shared: boolean; active: boolean; warning?: string }[]>("venue.list");
          for (const v of venues) console.log(`${v.active ? "▶" : " "} ${v.id.padEnd(40)} ${String(v.fixtures).padStart(3)} projecteurs  ${v.shared ? "partagé : " : ""}${v.shows.join(", ")}`);
          if (venues[0]?.warning) console.error(`attention : ${venues[0].warning}`);
        } else if (action === "positions" && arg) json(await caller.call("venue.positions.import", { from: arg, apply: values.apply }));
        else if (action === "delete" && arg) json(await caller.call("venue.delete", { id: arg }));
        else throw new CliError("usage : light venue list|positions <lieu-source> [--apply]|delete <lieu>");
        return 0;
      }
      case "backup": {
        const [action, arg] = positionals;
        if (action === "list") for (const b of await caller.call<{ file: string; size: number; show?: string }[]>("backup.list")) console.log(`${b.file}  ${Math.round(b.size / 1024)} Kio`);
        else if (action === "create") json(await caller.call("backup.create", arg ? { label: arg } : {}));
        else if (action === "restore" && arg) json(await caller.call("backup.restore", { file: arg, ...(values.fixtures ? { fixtures: values.fixtures } : {}), ...(values.check ? { dryRun: true } : {}), ...(values["keep-machine"] ? { keepMachine: values["keep-machine"].split(",").filter(Boolean) } : {}) }));
        else throw new CliError("usage : light backup list|create [libellé]|restore <fichier>");
        return 0;
      }
      case "install":
        return await runInstallation(caller, positionals, values);
      case "pack":
        return await pack(caller, positionals[0], !values["no-venue"]);
      case "unpack":
        if (!positionals[0]) throw new CliError("usage : light unpack <fichier.lightshow>");
        return await unpack(caller, positionals[0], values.check, values.fixtures, (values["keep-machine"] ?? "").split(",").filter(Boolean));
      case "commands": {
        const list = caller.plugin ? caller.plugin.commands.list() : ((await (await caller.http!("/commands")).json()) as { name: string; title: string; readOnly?: boolean }[]);
        for (const c of list) console.log(`${c.name.padEnd(28)} ${c.readOnly ? "lecture" : "écriture"}  ${c.title}`);
        return 0;
      }
      case "activity": {
        type Entry = { at: number; count: number; title: string; origin: string; who?: string; target?: string; ok: boolean; error?: string };
        const list = await caller.call<Entry[]>("activity.list", { limit: Math.min(500, Math.max(1, Number(values.limit ?? 30) || 30)) });
        const when = (ms: number) => new Date(ms).toLocaleString("fr-FR", { weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit" });
        if (!list.length) console.log("Rien sur la dernière semaine.");
        // oldest first, as a terminal reads
        for (const e of [...list].reverse()) console.log(`${when(e.at)}  ${(e.who ?? "—").padEnd(18)} ${e.origin.padEnd(8)} ${e.ok ? "✔" : "✖"} ${e.title}${e.target ? ` · ${e.target}` : ""}${e.count > 1 ? ` ×${e.count}` : ""}${e.error ? ` (${e.error})` : ""}`);
        return 0;
      }
      case "call": {
        const [commandName, args] = positionals;
        if (!commandName) throw new CliError("usage : light call <commande> [json] [--check]");
        const payload: unknown = args ? JSON.parse(args) : {};
        // --check: what the write would change (show.diff), nothing written
        json(values.check ? await caller.call("show.diff", { command: commandName, args: payload }) : await caller.call(commandName, payload));
        return 0;
      }
      default:
        console.error(USAGE);
        return 1;
    }
  } finally {
    await caller.close();
  }
}

async function pack(caller: Caller, file: string | undefined, withVenue: boolean): Promise<number> {
  let bytes: Uint8Array;
  let name: string;
  if (caller.http) {
    const res = await caller.http(`/archive${withVenue ? "" : "?venue=0"}`);
    if (!res.ok) throw new CliError(`archive : ${res.statusText}`);
    bytes = new Uint8Array(await res.arrayBuffer());
    name = attachmentName(res.headers.get("content-disposition"), "show.lightshow");
  } else {
    const p = caller.plugin!;
    bytes = p.exportArchive(withVenue);
    name = `${path.basename(p.runtime.store.root)}.lightshow`;
  }
  const out = file ?? name;
  writeFileSync(out, bytes);
  console.log(`✔ ${out} (${Math.round(bytes.length / 1024)} Kio)`);
  return 0;
}

function printDiff(label: string, d: FolderDiff | null): void {
  if (d === null) return console.log(`${label} : inchangé (absent de la sauvegarde)`);
  console.log(`${label} : ${d.added.length} ajouté(s), ${d.changed.length} modifié(s), ${d.removed.length} supprimé(s), ${d.unchanged} identique(s)`);
  for (const p of d.added) console.log(`  + ${p}`);
  for (const p of d.changed) console.log(`  ~ ${p}`);
  for (const p of d.removed) console.log(`  - ${p}`);
}

function printFixtures(f: FixtureSummary): void {
  if (!f.missing.length && !f.differs.length && !f.invalid.length && !f.rejected.length) return console.log(`Définitions : ${f.unchanged} identique(s), rien à reprendre`);
  console.log(`Définitions (${f.policy}) : ${f.missing.length} absente(s), ${f.differs.length} différente(s), ${f.unchanged} identique(s)`);
  for (const x of f.missing) console.log(`  ${f.wouldImport.includes(x) ? "+" : "·"} ${x}`);
  for (const x of f.differs) console.log(`  ${f.wouldReplace.includes(x) ? "~" : "·"} ${x}`);
  for (const x of f.invalid) console.log(`  ! ${x.file} ignorée : ${x.error}`);
  for (const x of f.rejected) console.log(`  ! ${x} ignoré : nom non admis (fixtures/<nom>.qxf seulement)`);
}

async function unpack(caller: Caller, file: string, check = false, fixtures = "missing", keepMachine: string[] = []): Promise<number> {
  const policyParsed = FixturePolicySchema.safeParse(fixtures);
  if (!policyParsed.success) throw new CliError("--fixtures : missing, replace ou none");
  const policy: FixturePolicy = policyParsed.data;
  const bytes = readFileSync(file);
  if (check) {
    let diff: RestorePreview;
    if (caller.http) {
      const res = await caller.http(`/archive?dryRun=1&fixtures=${policy}`, { method: "POST", body: bytes });
      const body = (await res.json()) as RestorePreview & { error?: string };
      if (!res.ok) throw new CliError(`archive : ${body.error ?? res.statusText}`);
      diff = body;
    } else {
      diff = caller.plugin!.previewArchive(new Uint8Array(bytes), policy);
    }
    printDiff("Show", diff.show);
    const i = diff.intentions; // an older server's preview has none
    if (i && i.added + i.changed + i.removed) console.log(`Intentions du show : ${i.added} ajoutée(s), ${i.changed} modifiée(s), ${i.removed} supprimée(s)`);
    const known = diff.intentionsKnown ?? []; // an older server's preview has none
    // an older server sent the keys alone
    const named = known.map((k: { id?: string; label?: string } | string) => (typeof k === "string" ? k : k.label || k.id || "?"));
    if (named.length) console.log(`Intentions déjà dans la bibliothèque de cette machine, non recopiées dans le show : ${named.join(", ")}`);
    // made apart on two machines (T15b): restored, a second intention of that label, unless --keep-machine
    for (const tw of diff.intentionTwins ?? []) console.log(`Intention « ${tw.label} » (${tw.id}) : cette machine en a une du même libellé (${tw.machine.id}) ; restaurée, il y en aura deux. Garder celle de cette machine : --keep-machine ${tw.id}`);
    printDiff("Lieu", diff.venue);
    printFixtures(diff.fixtures);
    console.error("(rien n'a été écrit : relancer sans --check pour restaurer)");
    return 0;
  }
  if (caller.http) {
    const res = await caller.http(`/archive?fixtures=${policy}${keepMachine.length ? `&keepMachine=${encodeURIComponent(keepMachine.join(","))}` : ""}`, { method: "POST", body: bytes });
    const body = (await res.json()) as { error?: string };
    if (!res.ok) throw new CliError(`restauration : ${body.error ?? res.statusText}`);
    console.log(JSON.stringify(body, null, 2));
    return 0;
  }
  const p = caller.plugin!;
  const content = readArchive(new Uint8Array(bytes));
  const backups = restoreBackupDir(DATA_ROOT);
  const r = applyRestore(content, p.restoreTargets(), policy, backups, keepMachine);
  console.log(`✔ restauré (${r.files.show} fichiers de show, ${r.files.venue} de lieu) ; copie de l'existant : ${path.relative(DATA_ROOT, backups)}`);
  printFixtures(r.fixtures);
  return 0;
}
