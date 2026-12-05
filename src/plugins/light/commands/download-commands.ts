/**
 * Served downloads (T57, docs/specs/data-cli-sdk.md, « Téléchargements servis par le serveur »). `export.download`
 * prepares an export for its caller, through the export's own command and right, and keeps the file behind a random
 * token valid 30 s until its first use. `GET /api/plugins/light/public/download/<token>` hands it to the browser with
 * `Content-Disposition: attachment`: a plain link can then download it (Safari on iOS shows its own download sheet),
 * without a blob URL and without ever putting a bearer token in a URL. The first GET binds the link to its client
 * (address and User-Agent), which may read it again for 60 s (a browser that asks twice); any other client is refused.
 * The password of an installation export stays in the command's body; the token only carries the file already made.
 */
import { readFileSync } from "node:fs";
import type { Request, Response, Router } from "express";
import { z } from "zod";
import { say } from "../../../core/lang.js";
import { OneTimeTokensFull, type OneTimeTokens } from "../../../core/one-time-tokens.js";
import { backupPath } from "./file-commands.js";
import { ANSWERING_ORIGINS, CommandError, type CommandContext, type CommandRegistry } from "./registry.js";

/** A file made at the request, waiting for its download. */
export interface PreparedDownload {
  name: string;
  type: string;
  bytes: Uint8Array;
  /** Whether whoever asked for it still may have it (their session alive, the export's right still theirs). */
  allowed(): boolean;
}

export interface DownloadServices {
  tokens: OneTimeTokens<PreparedDownload>;
  /** How long a token answers before its first use, said back to the caller. */
  validForMs: number;
  /** Where the public route is mounted, e.g. `/api/plugins/light/public/download/`. */
  basePath: string;
  dataRoot: string;
  /** The open show as a .lightshow archive, and the name to save it under. */
  archive(withVenue: boolean): { bytes: Uint8Array; name: string };
  /** Runs `fn` after `ms` without keeping the process alive (a test seam: default `setTimeout(...).unref()`). */
  schedule?: Schedule;
}

export type Schedule = (fn: () => void, ms: number) => void;
const scheduleUnref: Schedule = (fn, ms) => void setTimeout(fn, ms).unref();

/** After the first GET, how long the same client may read the link again (decision of 2026-12-02). */
export const DOWNLOAD_REPLAY_MS = 60_000;
/** The name a refused link's explanation is saved under, whatever name the page gave the link. */
export const REFUSED_DOWNLOAD_NAME = "telechargement-refuse.txt";

/**
 * The name a download is attached under: a slash or a backslash becomes a dash, since attachment() keeps only a
 * path's last part (a song titled « A / B » would be saved as « B.mid »). The download link and `GET /archive` share it.
 */
export const attachmentFileName = (name: string): string => name.replace(/[/\\]/g, "-");

export const DOWNLOAD_KINDS = ["show", "backup", "installation", "definition", "library", "midi"] as const;
type DownloadKind = (typeof DOWNLOAD_KINDS)[number];

/** The arguments each kind takes. The export commands check their own (installation, definition, library, midi). */
const KIND_ARGS = {
  show: z.object({ venue: z.boolean().default(true) }).strict(),
  backup: z.object({ file: z.string().min(1) }).strict(),
  installation: z.record(z.string(), z.unknown()),
  definition: z.record(z.string(), z.unknown()),
  library: z.record(z.string(), z.unknown()),
  midi: z.record(z.string(), z.unknown()),
} satisfies Record<DownloadKind, z.ZodType>;

/**
 * The type of a file with one of our own extensions (.lightshow, .lightinstall, .qxf): WebKit (Safari, iOS) appends the
 * extension of a declared type the file's own extension is not registered for (`show.lightshow.zip`, `x.qxf.xml`), and
 * keeps the name with a generic type. Standard files keep their own type (`audio/midi`).
 */
export const OWN_EXTENSION_TYPE = "application/octet-stream";

/** The export command each kind runs (its right is checked before a place is taken); the show and backups have none. */
const EXPORT_COMMANDS: Record<DownloadKind, string | undefined> = {
  show: undefined, backup: undefined, installation: "install.export", definition: "fixture.definition.export", library: "library.get", midi: "export.mid",
};

/** A file made for a download, who may still have it, and what the export said besides. */
interface Made { file: Omit<PreparedDownload, "allowed">; allowed: () => boolean; detail?: Record<string, unknown> }

/** A .qxf answer (`fixture.definition.export`, `library.get`): its bytes are base64 when they are not UTF-8. */
interface QxfAnswer { file: string; xml: string; base64?: string }
const qxfBytes = (r: QxfAnswer): Uint8Array => (r.base64 ? Buffer.from(r.base64, "base64") : Buffer.from(r.xml, "utf8"));

export function registerDownloadCommands(reg: CommandRegistry, services: DownloadServices): void {
  /** An export command this one runs, or an explicit failure if it is not registered. */
  const exportCommand = (name: string) => {
    const def = reg.get(name);
    if (!def) throw new CommandError("failed", say(`commande d’export absente : ${name}`, `export command missing: ${name}`));
    return def;
  };
  /** Runs an export command as the caller (its own right and origin checks), and keeps the right to check at the download. */
  const through = async <R>(name: string, args: unknown, ctx: CommandContext): Promise<{ result: R; allowed: () => boolean }> => {
    const { right } = exportCommand(name);
    return { result: (await reg.invoke(name, args, ctx)) as R, allowed: () => ctx.can(right) };
  };
  /** Makes the file of one kind, through its export. */
  const make = async (kind: DownloadKind, args: Record<string, unknown>, ctx: CommandContext): Promise<Made> => {
    if (kind === "show" || kind === "backup") {
      const allowed = () => ctx.can("show:write");
      if (kind === "show") {
        const made = services.archive(KIND_ARGS.show.parse(args).venue);
        return { file: { name: made.name, type: OWN_EXTENSION_TYPE, bytes: made.bytes }, allowed };
      }
      const { file: name } = KIND_ARGS.backup.parse(args);
      const full = backupPath(services.dataRoot, name);
      if (!full) throw new CommandError("failed", say("sauvegarde inconnue", "unknown backup"));
      return { file: { name, type: OWN_EXTENSION_TYPE, bytes: readFileSync(full) }, allowed };
    }
    if (kind === "installation") {
      // the binary transport: install.export hands back the bytes, not base64
      const done = await through<Uint8Array>("install.export", args, { ...ctx, binary: {} });
      return { file: { name: "installation.lightinstall", type: OWN_EXTENSION_TYPE, bytes: done.result }, allowed: done.allowed };
    }
    if (kind === "midi") {
      const done = await through<{ base64: string; name: string; missing: string[] }>("export.mid", { ...args, inline: true }, ctx);
      return { file: { name: done.result.name, type: "audio/midi", bytes: Buffer.from(done.result.base64, "base64") }, allowed: done.allowed, detail: { missing: done.result.missing } };
    }
    if (kind === "definition") {
      const done = await through<QxfAnswer & { corrected: boolean; applied: unknown[]; notExported: unknown[] }>("fixture.definition.export", args, ctx);
      const { corrected, applied, notExported } = done.result;
      return { file: { name: done.result.file, type: OWN_EXTENSION_TYPE, bytes: qxfBytes(done.result) }, allowed: done.allowed, detail: { corrected, applied, notExported } };
    }
    // the exact library file, even when a sibling definition of the same model wins in the patch
    const read = await through<QxfAnswer>("library.get", args, ctx);
    return { file: { name: read.result.file, type: OWN_EXTENSION_TYPE, bytes: qxfBytes(read.result) }, allowed: read.allowed };
  };
  reg.register({
    name: "export.download",
    title: "Préparer un téléchargement",
    titleEn: "Prepare a download",
    description:
      "Prepares an export (kind: show — args.venue false leaves the venue out —, backup — args.file —, installation — args.selected, args.password —, definition — the args of fixture.definition.export —, library — args.id —, midi — args.song) with the right of the export it runs, and returns url: a link that downloads the file with no Authorization header, valid validForMs (30 s) until its first use, then for 60 s to the same client only. detail holds what the export said besides the file (missing MIDI notes, corrections written or not).",
    right: "authenticated",
    origins: ANSWERING_ORIGINS,
    // not read-only: the midi kind writes data/exports through export.mid. No screen shows what it makes
    hints: "",
    changes: [],
    // the kind only, should an event ever be published: an installation's password never reaches the command events
    eventArgs: ({ kind }) => ({ kind }),
    // quiet like a read: the export it runs carries its own effect (export.mid's event and state publication), so a MIDI
    // file is one publication and one notification, not two
    dry: () => true,
    profiles: ["setup"],
    schema: z.object({
      kind: z.enum(DOWNLOAD_KINDS),
      args: z.record(z.string(), z.unknown()).default({}),
    }).superRefine(({ kind, args }, check) => {
      const parsed = KIND_ARGS[kind].safeParse(args);
      if (parsed.success) return;
      const first = parsed.error.issues[0];
      const where = first?.path.length ? `args.${first.path.join(".")}` : "args";
      check.addIssue({ code: "custom", path: ["args"], message: say(`${where} invalide pour ${kind} : ${first?.message ?? ""}`, `${where} invalid for ${kind}: ${first?.message ?? ""}`) });
    }),
    run: async ({ kind, args }, ctx) => {
      // the export's right first: a caller who may not have the file takes no place, and nothing is made
      const command = EXPORT_COMMANDS[kind];
      const right = command ? exportCommand(command).right : "show:write";
      if (!ctx.can(right)) throw new CommandError("forbidden", say(`droit requis : ${right}`, `right required: ${right}`));
      // then a place, before the export runs: a full store refuses before export.mid writes data/exports or says
      // anything, and two preparations at once never count on the same place. The account's quota (its own oldest goes
      // first), then the global cap: read files go, an unread one is never taken
      let place: ReturnType<OneTimeTokens<PreparedDownload>["reserve"]>;
      try {
        place = services.tokens.reserve(ctx.caller ?? ctx.who ?? ctx.origin);
      } catch (error) {
        if (!(error instanceof OneTimeTokensFull)) throw error;
        throw new CommandError("failed", say(
          "Trop de téléchargements en attente sur ce serveur : réessayez dans une minute.",
          "Too many downloads waiting on this server: try again in a minute.",
        ));
      }
      let made: Made;
      try {
        made = await make(kind, args, ctx);
      } catch (error) {
        place.release();
        throw error;
      }
      const token = place.fill({ ...made.file, allowed: made.allowed });
      // a link never read is let go soon after it expires, without waiting for another request; the route plans the
      // release of a read one at its first GET (its window starts then)
      (services.schedule ?? scheduleUnref)(() => services.tokens.sweep(), services.validForMs + 1000);
      return { url: services.basePath + token, file: made.file.name, validForMs: services.validForMs, ...(made.detail ? { detail: made.detail } : {}) };
    },
  });
}

/**
 * A refusal answered as a download of its own: the page follows the link with `<a download="<export name>">`, so a
 * plain error body would be saved under the export's name (WebKit does). Content-Disposition's name wins over it.
 */
function refuse(res: Response, status: 403 | 410, message: string): void {
  res.status(status).attachment(REFUSED_DOWNLOAD_NAME).type("text/plain; charset=utf-8").send(message + "\n");
}

/** Who reads a link: the first GET binds it to this fingerprint (address and browser), never stored past the window. */
const clientOf = (req: Request): string => `${req.ip ?? ""}\n${req.get("user-agent") ?? ""}`;

/**
 * `GET <mount>/download/:token`: the prepared file as an attachment, to the client that first reads it (again for
 * `replayMs`). Expired, unknown and other clients' tokens get 410, a caller who lost the right since (or signed out)
 * 403 and the token goes; neither answer nor any log repeats the token.
 */
export function registerDownloadRoute(router: Router, tokens: OneTimeTokens<PreparedDownload>, replayMs = DOWNLOAD_REPLAY_MS, schedule: Schedule = scheduleUnref): void {
  // Express would answer HEAD with the GET handler, binding the token without a body
  router.head("/download/:token", (_req, res) => void res.status(405).set({ Allow: "GET", "Cache-Control": "no-store" }).end());
  router.get("/download/:token", (req, res) => {
    // the link is the credential: kept from caches and from the Referer of anything this answer leads to
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    const token = String(req.params.token);
    const read = tokens.redeem(token, clientOf(req), replayMs);
    // its window starts at this first read: the file is let go when it closes, even if nobody asks again
    if (read?.first) schedule(() => tokens.sweep(), replayMs + 1000);
    const file = read?.value;
    if (!file) {
      refuse(res, 410, say("Lien de téléchargement expiré, déjà utilisé ou inconnu : relancez l’export.", "Download link expired, already used or unknown: export again."));
      return;
    }
    if (!file.allowed()) {
      tokens.revoke(token);
      refuse(res, 403, say("Ce téléchargement n’est plus autorisé pour la session qui l’a demandé.", "This download is no longer allowed for the session that asked for it."));
      return;
    }
    // RFC 6266 through attachment() (the content-disposition serializer): filename alone for a printable ASCII name,
    // plus filename* (UTF-8) when the name needs it (outside printable ASCII, or a %xx sequence). The type is set after:
    // attachment() guesses one from the extension
    res.attachment(attachmentFileName(file.name));
    res.set("Content-Type", file.type);
    res.send(Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength));
  });
}
