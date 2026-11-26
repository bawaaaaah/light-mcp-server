/** HTTP client: login and the command layer (POST /api/plugins/light/commands/:name). */
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";
import type { InstallItem } from "../../src/plugins/light/data/install-archive.js";
import type { InstallOptions, InstallPreview } from "../../src/plugins/light/data/install-plan.js";
import { encodeInstallUploadHeader, INSTALL_UPLOAD_TYPE } from "../../src/plugins/light/data/install-wire.js";
import { initialLang, type Lang } from "./i18n";
import { grants } from "./rights";

/** The interface's language, sent with every request: the server answers its messages in it. */
let apiLang: Lang = initialLang();
export const setApiLang = (l: Lang): void => void (apiLang = l);
/** Every request of this module says the interface's language (x-light-lang). */
const fetch = (input: RequestInfo | URL, init: RequestInit = {}) => window.fetch(input, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), "x-light-lang": apiLang } });

export interface Role {
  id: string;
  /** The signed-in user's name (the role's for the master token). */
  name: string;
  /** The role's name. */
  role?: string;
  user?: { id: string; name: string };
  rights: string[];
  /** Dashboards this role sees; absent = all. */
  dashboards?: string[];
  /** "static": signed in with the master token (server.authToken); "session": with a PIN. */
  kind?: "static" | "session";
}

export { grants } from "./rights";
export const can = (role: Role, right: string): boolean => grants(role.rights, right);

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** What the server added to its refusal (a rule asking for a confirmation, the rules involved…). */
    readonly detail?: { confirm?: boolean; [k: string]: unknown },
  ) {
    super(message);
  }
}

/**
 * The session token lives in this tab (sessionStorage); « stay signed in on this device » also keeps
 * it in localStorage, so a tablet's home-screen app that the system closed opens signed in.
 */
const DEVICE_TOKEN = "token.device";
let token: string | null = null;
let rememberHere = false;
try {
  token = sessionStorage.getItem("token");
  const kept = localStorage.getItem(DEVICE_TOKEN);
  rememberHere = Boolean(kept);
  token ??= kept;
} catch {
  token = null;
}

/** Whether the next sign-in (and the current session) is kept on this device beyond the tab. */
export function rememberOnDevice(on: boolean): void {
  rememberHere = on;
  setToken(token);
}

export function remembered(): boolean {
  return rememberHere;
}
/**
 * Links that sign in: `#token=<authToken>` (menu bar app) with the master token, and
 * `#user=<role>&pin=<PIN>` (share link, Settings) with a PIN. Read once, then wiped from the
 * address bar and its history entry. A fragment never reaches the server or its logs.
 */
const link = /^#(token|user|pin)=/.test(location.hash) ? new URLSearchParams(location.hash.slice(1)) : null;
if (link) history.replaceState(null, "", location.pathname + location.search);
const linkToken = link?.get("token");
const linkPin = link?.get("pin") ? { pin: link.get("pin")!, user: link.get("user") ?? undefined } : null;
if (linkToken) setToken(linkToken);
// Pasted into a tab already on the app, a link only changes the fragment: reload to read it.
window.addEventListener("hashchange", () => {
  if (/^#(token|user|pin)=/.test(location.hash)) location.reload();
});

/** A sign-in link for a user: anyone who opens it enters with that role (until the PIN changes). */
export function shareLink(base: string, user: string, pin: string): string {
  return `${base.replace(/\/$/, "")}/#${new URLSearchParams({ user, pin }).toString()}`;
}

export function getToken(): string | null {
  return token;
}

function setToken(t: string | null): void {
  token = t;
  try {
    if (t) sessionStorage.setItem("token", t);
    else sessionStorage.removeItem("token");
    if (t && rememberHere) localStorage.setItem(DEVICE_TOKEN, t);
    else localStorage.removeItem(DEVICE_TOKEN);
  } catch {
    /* storage unavailable: keep it in memory */
  }
}

/**
 * A show switch this page asked for: the app's reload on « another show opened » waits for it, so
 * the page keeps what it needs first (an import report) and then reloads itself.
 */
let ownShowSwitches = 0;
export async function switchingShow<T>(run: () => Promise<T>): Promise<T> {
  ownShowSwitches++;
  try {
    return await run();
  } finally {
    ownShowSwitches--;
  }
}
export const switchInProgress = (): boolean => ownShowSwitches > 0;

const signedOutListeners = new Set<() => void>();
// The page's calls that ignore their errors would each report a refused session: it is handled
// once, by going back to the sign-in page (onSignedOut).
window.addEventListener("unhandledrejection", (e) => {
  if (e.reason instanceof ApiError && e.reason.status === 401) e.preventDefault();
});
/** Called when the server refuses this browser's session (revoked, expired, user disabled). */
export function onSignedOut(fn: () => void): () => void {
  signedOutListeners.add(fn);
  return () => signedOutListeners.delete(fn);
}

/**
 * `sent`: the token the request carried (null for the sign-in routes, which carry none). It is always given, taken before the request
 * left: a 401 that comes late signs the user out only if that token is still the current one.
 */
async function json<T>(res: Response, sent: string | null): Promise<T> {
  // an unreadable body is an empty one, but a wait cut short (timeout, abort) is not: the answer never came, whatever the status line said
  let cut: DOMException | undefined;
  const body = (await res.json().catch((e: unknown) => {
    if (e instanceof DOMException && (e.name === "AbortError" || e.name === "TimeoutError")) cut = e;
    return {};
  })) as { error?: string; detail?: ApiError["detail"] };
  // A 401 on a signed-in call means the session is gone: back to the sign-in page, rather than
  // buttons that silently fail (a wrong PIN is a 401 too, but on the sign-in routes). Whatever the body did; and only
  // for the session that is current: a late refusal of an earlier session must not sign the next one out.
  if (res.status === 401 && token && sent === token && !/\/api\/auth\/(login|passkeys\/login)/.test(res.url)) {
    setToken(null);
    for (const l of signedOutListeners) l();
  }
  if (cut) throw cut;
  if (!res.ok) throw new ApiError(res.status, body.error ?? res.statusText, body.detail);
  return body as T;
}

export async function login(pin: string, user?: string): Promise<Role> {
  const r = await json<{ token: string; role: Role }>(await fetch("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pin, user }) }), null);
  setToken(r.token);
  return r.role;
}

/**
 * Hardware keys (YubiKey) and passkeys run only in a secure context bound to a hostname: localhost
 * or the public HTTPS address, never a LAN IP (where the PIN stays).
 */
export function keysUsableHere(): boolean {
  const host = location.hostname;
  return window.isSecureContext && !/^[\d.]+$/.test(host) && !host.startsWith("[") && browserSupportsWebAuthn();
}

/** Signs in with a hardware key: the browser offers the keys it holds for this address. */
export async function loginWithKey(): Promise<Role> {
  const optionsJSON = await json<Parameters<typeof startAuthentication>[0]["optionsJSON"]>(await fetch("/api/auth/passkeys/login/options", { method: "POST" }), null);
  const response = await startAuthentication({ optionsJSON });
  const r = await json<{ token: string; role: Role }>(await fetch("/api/auth/passkeys/login/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ response }) }), null);
  setToken(r.token);
  return r.role;
}

/** Logs in with the master token (server.authToken); resolves to null when it is refused. */
export async function loginWithToken(t: string): Promise<Role | null> {
  setToken(t);
  return me();
}

/** Who can sign in with a PIN, and whether hardware keys are registered at all. */
export async function loginUsers(): Promise<{ users: { id: string; name: string }[]; keys: boolean }> {
  return json(await fetch("/api/auth/login-users"), null);
}

/** An authenticated call that answers JSON: the token is read before the request leaves and handed to json(). */
async function authed<T>(route: string, init: RequestInit = {}): Promise<T> {
  const sent = token;
  return json<T>(await fetch(route, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${sent}` } }), sent);
}

/** Authenticated JSON call to the core API (users, keys, OAuth clients). */
export async function api<T = unknown>(route: string, method = "GET", body?: unknown): Promise<T> {
  const sent = token;
  const res = await fetch(route, { method, headers: { authorization: `Bearer ${sent}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 204) return undefined as T;
  return json<T>(res, sent);
}

export interface UserRow {
  id: string;
  name: string;
  role: string;
  roleName: string;
  hasPin: boolean;
  disabled: boolean;
  keys: number;
}

export interface KeyRow {
  id: string;
  userId: string;
  name: string;
  rpId: string;
  createdAt: string;
  lastUsedAt?: string;
}

/** Registers a hardware key in this browser for a user (yourself, or anyone as administrator). */
export async function registerKey(user: string | undefined, name: string): Promise<KeyRow> {
  const optionsJSON = await api<Parameters<typeof startRegistration>[0]["optionsJSON"]>("/api/auth/passkeys/register/options", "POST", { user });
  const response = await startRegistration({ optionsJSON });
  return api<KeyRow>("/api/auth/passkeys/register/verify", "POST", { user, name, response });
}

/** On load: the PIN of a share link, else the stored session. Throws when the link's PIN is refused. */
export async function restoreSession(): Promise<Role | null> {
  if (linkPin) return login(linkPin.pin, linkPin.user);
  return me();
}

export async function serverInfo(): Promise<{ version: string; publicUrl: string | null; oauth?: boolean }> {
  return authed("/api/server");
}

/**
 * Who this browser is signed in as. Only a refusal forgets the session: a network error or a
 * proxy's 502 (the server restarting) is thrown, and the page tries again.
 */
export async function me(): Promise<Role | null> {
  if (!token) return null;
  const sent = token;
  try {
    return await json<Role>(await fetch("/api/auth/me", { headers: { authorization: `Bearer ${sent}` } }), sent);
  } catch (e) {
    if (e instanceof ApiError && e.status < 500) {
      if (token === sent) setToken(null);
      return null;
    }
    throw e;
  }
}

/** The server could not be reached or answered with its own failure (as opposed to a refusal). */
export const unreachable = (e: unknown): boolean => !(e instanceof ApiError) || e.status >= 500;

/** Forgets the token here first, so leaving the page right away cannot sign back in. */
export async function logout(): Promise<void> {
  const old = token;
  setToken(null);
  if (old) await fetch("/api/auth/logout", { method: "POST", headers: { authorization: `Bearer ${old}` } }).catch(() => undefined);
}

export async function wsTicket(): Promise<string> {
  return (await authed<{ ticket: string }>("/api/auth/ws-ticket", { method: "POST" })).ticket;
}

export type VenueCorrectionCommand = <T = unknown>(name: string, args: object) => Promise<T>;

/** `token`: the session the command belongs to (a queued command goes out under the token of the session that made it, never the current one). */
type CommandScope = { showGeneration?: string; showSession?: string; signal?: AbortSignal; token?: string | null };

function commandRequest(name: string, args: unknown, scope?: CommandScope): Promise<Response> {
  return fetch(`/api/plugins/light/commands/${name}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${scope && "token" in scope ? scope.token : token}`,
      "content-type": "application/json",
      ...(scope?.showGeneration ? { "x-light-show-generation": scope.showGeneration } : {}),
      ...(scope?.showSession ? { "x-light-show-session": scope.showSession } : {}),
    },
    body: JSON.stringify(args),
    signal: scope?.signal,
  });
}

export async function cmd<T = unknown>(name: string, args: unknown = {}, scope?: CommandScope): Promise<T> {
  const sent = scope && "token" in scope ? (scope.token ?? null) : token;
  const { result } = await json<{ result: T }>(await commandRequest(name, args, scope), sent);
  return result;
}

/** Synchronous reads can follow a venue switch without issuing a stale write precondition. */
export async function readInShow<T>(name: string): Promise<{ result: T; showSession: string | null }> {
  const sent = token;
  const response = await commandRequest(name, {});
  const { result } = await json<{ result: T }>(response, sent);
  return { result, showSession: response.headers.get("x-light-show-session") };
}

export type MotionLockLevel = "off" | "soft" | "hard";
export interface MotionLockSummary {
  level: MotionLockLevel;
  heads: Record<string, "soft" | "hard">;
  effective: MotionLockLevel;
}

export async function lightState(): Promise<{
  show?: { id: string; name: string };
  showGeneration?: string;
  showSession?: string;
  midiShowSession?: string;
  blackout: boolean;
  universes: number;
  discovery: string;
  standby?: boolean;
  foreignSources?: string[];
  /** Those of foreignSources on this very computer (another instance, QLC+). */
  foreignLocal?: string[];
  program?: string | null;
  /** Channels forced from the DMX console (over the show until released). */
  parked?: number;
  /** AI clients may touch up the service live (show settings). */
  liveAi?: boolean;
  /** « Figer les lyres » (T26): the global level, each head's own, and the strictest effective level of an installed head. */
  motionLock?: MotionLockSummary;
  /** The installed moving heads, and how many a lock holds. */
  movingHeads?: { total: number; frozen: number; hard: number };
}> {
  return authed("/api/plugins/light/state");
}

/** Saves an authenticated download under the name the server gives (or `fallback`). */
async function saveDownload(route: string, fallback: string): Promise<void> {
  const res = await fetch(route, { headers: { authorization: `Bearer ${token}` } });
  await saveResponseDownload(res, fallback);
}

async function saveResponseDownload(res: Response, fallback: string): Promise<void> {
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(res.status, body.error ?? res.statusText);
  }
  const name = /filename="?([^";]+)"?/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? fallback;
  saveBlob(await res.blob(), name);
}

/** How long a download's blob URL (and its link) stays valid: a slow device may start the download long after the click. */
const BLOB_URL_LIFETIME_MS = 60_000;
const liveBlobDownloads = new Set<() => void>();
let releaseOnLeave = false;

/**
 * Saves a file made in the page (a Blob) under `name`, as a download. The link is put in the page for the click
 * (some browsers ignore a click on a detached one). The browser reads the blob URL when the download really starts,
 * which on a loaded or slow device can be well after the click: revoking it too early cancels the download without
 * a word. So the URL and the link are kept for a long while, and released at once when the page goes away.
 */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.hidden = true;
  document.body.append(a);
  const release = (): void => {
    window.clearTimeout(timer);
    liveBlobDownloads.delete(release);
    a.remove();
    URL.revokeObjectURL(url);
  };
  const timer = window.setTimeout(release, BLOB_URL_LIFETIME_MS);
  liveBlobDownloads.add(release);
  if (!releaseOnLeave) {
    releaseOnLeave = true;
    window.addEventListener("pagehide", () => [...liveBlobDownloads].forEach((fn) => fn()));
  }
  a.click();
}

/** What `fixture.definition.export` returns: the .qxf file and, with corrections, what was written and what could not be. */
export interface DefinitionExport {
  file: string;
  source: string;
  xml: string;
  base64?: string;
  corrected: boolean;
  applied: { part: string; message: string }[];
  notExported: { part: string; message: string }[];
}

/**
 * Downloads a library definition as a QLC+ .qxf file (`fixture.definition.export`): by a patched fixture or by its
 * model, with this venue's corrections or not. The bytes are the file's (base64 when they are not UTF-8).
 */
export async function downloadDefinition(args: { fixture: string } | { manufacturer: string; model: string }, corrections: boolean): Promise<DefinitionExport> {
  const r = await cmd<DefinitionExport>("fixture.definition.export", { ...args, corrections });
  saveDefinitionBlob(r);
  return r;
}

function saveDefinitionBlob(file: Pick<DefinitionExport, "file" | "xml" | "base64">): void {
  const body = file.base64 ? Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0)) : file.xml;
  saveBlob(new Blob([body], { type: "application/xml" }), file.file);
}

/** The exact edited file, even when a sibling definition of the same model wins in the patch. */
export async function downloadLibraryDefinition(id: string): Promise<void> {
  saveDefinitionBlob(await cmd<Pick<DefinitionExport, "file" | "xml" | "base64">>("library.get", { id }));
}

export function downloadArchive(withVenue: boolean): Promise<void> {
  return saveDownload(`/api/plugins/light/archive?venue=${withVenue ? 1 : 0}`, "show.lightshow");
}

export function installationInventory(): Promise<{ items: InstallItem[] }> {
  return cmd("install.inventory");
}

export async function downloadInstallation(selected: ReadonlySet<string>, password?: string): Promise<void> {
  const res = await fetch("/api/plugins/light/install/export", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ selected: [...selected], password }),
  });
  await saveResponseDownload(res, "installation.lightinstall");
}

export async function installationImport(file: File, options: Partial<InstallOptions>, apply = false): Promise<InstallPreview & { backup?: string }> {
  const { result } = await authed<{ result: InstallPreview & { backup?: string } }>(`/api/plugins/light/install/${apply ? "apply" : "preview"}`, {
    method: "POST", headers: { "content-type": INSTALL_UPLOAD_TYPE },
    body: new Blob([encodeInstallUploadHeader(options), file]),
  });
  return result;
}

/** A backup kept on the server (data/backups). */
export function downloadBackup(file: string): Promise<void> {
  return saveDownload(`/api/plugins/light/backups/${encodeURIComponent(file)}`, file);
}

export interface FolderDiff {
  added: string[];
  removed: string[];
  changed: string[];
  unchanged: number;
}

export type FixturePolicy = "missing" | "replace" | "none";

/** The fixture definitions (.qxf) of an archive against the library: lists are archive file names. */
export interface FixtureSummary {
  policy: FixturePolicy;
  missing: string[];
  differs: string[];
  unchanged: number;
  invalid: { file: string; error: string }[];
  rejected: string[];
  wouldImport: string[];
  wouldReplace: string[];
}

/** What restoring this backup would change; nothing is written. */
export async function previewArchive(file: File, fixtures: FixturePolicy = "missing"): Promise<{ manifest: { show?: string; venue?: string; createdAt: string }; show: FolderDiff | null; venue: FolderDiff | null; fixtures: FixtureSummary; intentions?: { added: number; changed: number; removed: number } | null; intentionsKnown?: { id: string; label: string }[]; intentionTwins?: IntentionTwin[] }> {
  return authed(`/api/plugins/light/archive?dryRun=1&fixtures=${fixtures}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file });
}

/** An intention a backup brings whose label one of this machine's has under another id (T15b: made apart on two machines). */
export interface IntentionTwin {
  id: string;
  label: string;
  /** The backup's colours (an older server sends none). */
  colors: string[];
  machine: { id: string; label: string; origin: "generic" | "private" | "personal"; colors?: string[] };
}

/** `keepMachine`: the backup's intentions (ids) whose twin of this machine is kept instead (T15b). */
export async function restoreArchive(file: File, fixtures: FixturePolicy = "missing", keepMachine: readonly string[] = []): Promise<{ files: { show: number; venue: number }; backup: string; fixtures: FixtureSummary }> {
  const keep = keepMachine.length ? `&keepMachine=${encodeURIComponent(keepMachine.join(","))}` : "";
  return authed(`/api/plugins/light/archive?fixtures=${fixtures}${keep}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file });
}
