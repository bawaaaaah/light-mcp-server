/**
 * Authentication and roles (docs/architecture.md, "Authentification et rôles").
 *
 * - A master token (admin) for MCP clients and the CLI, as in wing-mcp-server.
 * - Roles carry the rights; named users each have a role, at most one secret (a PIN or a password)
 *   and/or hardware keys (passkeys, core/passkeys.ts). POST /api/auth/login { pin, user? } or
 *   { password, user } opens a session whose bearer token carries the user, hence the role. Rights
 *   are checked by `can(credential, right)`. Failed sign-ins are limited per client address, since a
 *   short PIN would otherwise be guessed in seconds once exposed. Users came after per-role PINs:
 *   those become one user per role on load.
 * - Tokens from elsewhere (OAuth, core/oauth.ts) resolve through `setTokenResolver`, valid on /mcp only.
 * - Short-lived single-use WebSocket tickets (same contract as wing's AuthMiddleware, so the WS hub
 *   is reused unchanged).
 */
import crypto from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import { BUILT_IN_ROLE_IDS, isBuiltInRoleId } from "./built-in-roles.js";
import type { ConfigStore } from "./config-store.js";
import { HttpError } from "./http-errors.js";
import { say } from "./lang.js";
import { ONE_TIME_TOKEN_TTL_MS, OneTimeTokens } from "./one-time-tokens.js";
import { isPassword, normalizePassword, PASSWORD_MAX, PASSWORD_MIN, PIN_RE, type SecretKind } from "./input-limits.js";

export type AuthKind = "static" | "session" | "oauth";

/** A right is "<area>:<action>", e.g. "commands:panic", "dashboards:view", "show:write"; "*" = all. */
export const RoleSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  /** Before users existed, a role had its own PIN: read once and moved to a user of that role. */
  pinHash: z.string().optional(),
  rights: z.array(z.string()).default([]),
  /** Dashboards this role sees; absent = all. */
  dashboards: z.array(z.string()).optional(),
});
export type Role = z.infer<typeof RoleSchema>;

export const UserSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  name: z.string().min(1),
  role: z.string(),
  /** At most one of `pinHash` and `passwordHash`: setting one removes the other. */
  pinHash: z.string().optional(),
  passwordHash: z.string().optional(),
  disabled: z.boolean().default(false),
});
export type User = z.infer<typeof UserSchema>;

/** What the UI and the API see of a user: never a hash. */
export interface UserSummary {
  id: string;
  name: string;
  role: string;
  roleName: string;
  hasPin: boolean;
  hasPassword: boolean;
  disabled: boolean;
}

const secretKindOf = (user: { hasPin: boolean; hasPassword: boolean }): SecretKind | undefined => (user.hasPassword ? "password" : user.hasPin ? "pin" : undefined);

/** What a client sees once signed in: the user's name (the role's for the master token), the role, its rights. */
export function signedInView(role: Role, user?: UserSummary): { id: string; name: string; role: string; rights: string[]; dashboards?: string[]; user?: { id: string; name: string; secret?: SecretKind } } {
  return { id: role.id, name: user?.name ?? role.name, role: role.name, rights: role.rights, dashboards: role.dashboards, user: user ? { id: user.id, name: user.name, secret: secretKindOf(user) } : undefined };
}

export const AuthStateSchema = z.object({
  roles: z.array(RoleSchema),
  users: z.array(UserSchema).default([]),
  /** One-shot migrations of the stored roles already applied (see ROLE_MIGRATIONS): a right removed afterwards stays removed. */
  migrations: z.array(z.string()).default([]),
});
export type AuthState = z.infer<typeof AuthStateSchema>;


export const DEFAULT_ROLES: Role[] = [
  { id: BUILT_IN_ROLE_IDS.admin, name: "Administrateur du lieu", rights: ["*"] },
  { id: BUILT_IN_ROLE_IDS.regisseur, name: "Régisseur", rights: ["commands:*", "show:write", "dashboards:*", "midi:*", "mcp:use"] },
  { id: BUILT_IN_ROLE_IDS.benevole, name: "Bénévole", rights: ["commands:trigger", "commands:panic", "commands:freeze", "commands:blackout", "dashboards:view"] },
  { id: BUILT_IN_ROLE_IDS.lecture, name: "Lecture seule", rights: ["dashboards:view"] },
];

/**
 * Rights added to the stored roles once, when a new right takes over part of an older one. Applied at load, marked
 * done in the state and saved at once (a failed save only runs it again on the next start).
 * - `commands:freeze` (T26, decision Q2 of 2026-11-11): freezing the moving heads (soft lock) goes with the Panic.
 */
const ROLE_MIGRATIONS: { id: string; from: string; add: string }[] = [{ id: "commands:freeze", from: "commands:panic", add: "commands:freeze" }];

/** A PIN or a password (already normalised), as stored. */
export function hashSecret(secret: string): string {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(secret, salt, 32);
  return `scrypt:${salt.toString("base64url")}:${key.toString("base64url")}`;
}

export function verifySecret(secret: string, stored: string): boolean {
  const [scheme, salt, key] = stored.split(":");
  if (scheme !== "scrypt" || !salt || !key) return false;
  const expected = Buffer.from(key, "base64url");
  const actual = crypto.scryptSync(secret, Buffer.from(salt, "base64url"), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}

const isWellFormed = (kind: SecretKind, value: string): boolean => (kind === "pin" ? PIN_RE.test(value) : isPassword(value));

/** Whether `value` is the user's secret of that kind. A badly written one is refused before any hashing. */
function matchesSecret(user: User, kind: SecretKind, value: string): boolean {
  const stored = user[`${kind}Hash`];
  return Boolean(stored) && isWellFormed(kind, value) && verifySecret(kind === "password" ? normalizePassword(value) : value, stored!);
}

/**
 * Rights that come with another: whoever may change the show may propose a change to it; whoever may move the
 * moving heads by hand may freeze them (T26).
 */
export const IMPLIED_RIGHTS: Readonly<Record<string, string>> = { "show:propose": "show:write", "commands:freeze": "commands:position" };

export function rightMatches(granted: string, wanted: string): boolean {
  if (granted === "*" || granted === wanted) return true;
  if (granted.endsWith(":*")) return wanted.startsWith(granted.slice(0, -1));
  const implied = IMPLIED_RIGHTS[wanted];
  return implied !== undefined && rightMatches(granted, implied);
}

export function tokensMatch(candidate: string | undefined, token: string): boolean {
  if (!candidate) return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(token, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** A fresh master token: 24 random bytes. */
export const newMasterToken = (): string => crypto.randomBytes(24).toString("base64url");

/** Resolves (and persists) the master token: persisted, then MCP_AUTH_TOKEN, then generated. */
export async function resolveAuthToken(configStore: ConfigStore): Promise<string> {
  const existing = configStore.getServerAuthToken();
  if (existing) return existing;
  const token = process.env.MCP_AUTH_TOKEN || newMasterToken();
  await configStore.setServerAuthToken(token);
  return token;
}

export interface AuditionSession {
  readonly id: string;
  readonly authorizationRevision: number;
}

/** Same contract as wing-mcp-server's AuthMiddleware (the WS hub depends on it), plus roles. */
export interface AuthMiddleware {
  requireAuth(): RequestHandler;
  requireRight(right: string): RequestHandler;
  isAuthorized(req: Request): boolean;
  authKind(req: Request): AuthKind | undefined;
  issueStreamTicket(credential: string): string;
  consumeStreamTicket(ticket: string): string | undefined;
  bearerOf(req: Pick<Request, "headers">): string | undefined;
  isValidCredential(candidate: string): boolean;
  roleOf(credential: string | undefined): Role | undefined;
  can(credential: string | undefined, right: string): boolean;
  auditionSession(credential: string | undefined, connection: string | undefined, required: readonly string[]): AuditionSession | undefined;
  /** Who a credential is, as people read it: the user's name, or what kind of key it is. */
  nameOf(credential: string | undefined): string | undefined;
  /** The account behind a credential (`user:<id>` or `master`): per-account quotas. */
  accountOf?(credential: string | undefined): string | undefined;
}

/** A session left unused this long ends; one in use is extended (see `sessionOf`). */
const SESSION_TTL_MS = 12 * 3600_000;
const SessionSchema = z.object({ hash: z.string(), userId: z.string(), expiresAt: z.number() });
export type InstallationSession = z.infer<typeof SessionSchema>;
type Session = Omit<InstallationSession, "hash">;

/** Sessions are kept by hash: the stored copy (config file) holds no usable token. */
const hashToken = (token: string) => crypto.createHash("sha256").update(token, "utf8").digest("hex");
/** Wrong secrets allowed per client address within the window, before logins answer 429. */
const MAX_FAILED_TRIES = 5;
const FAILED_TRIES_WINDOW_MS = 60_000;
/** Tries aimed at no single account (a PIN alone, an unknown user): no success gives them back. */
const NO_ACCOUNT = "";
/** The tries counted under one key within a window, by the account they were aimed at. */
interface Tries {
  resetAt: number;
  byAccount: Map<string, number>;
}

export class AuthService implements AuthMiddleware {
  // a copy: the state is edited in place, the built-in roles must stay as they are
  private state: AuthState = { roles: DEFAULT_ROLES.map((r) => ({ ...r, rights: [...r.rights] })), users: [], migrations: [] };
  /** By token hash; persisted, so a server restart signs no tablet out in the middle of a service. */
  private readonly sessions = new Map<string, Session>();
  private readonly auditionIds = new WeakMap<Session, string>();
  private masterGeneration = crypto.randomUUID();
  private authorizationRevision = 0;
  private resolveToken: ((token: string) => { userId?: string } | undefined) | undefined;
  /** WebSocket tickets: the same one-time token mechanism as the served downloads, strictly single use (`consume`). */
  private readonly tickets = new OneTimeTokens<string>(ONE_TIME_TOKEN_TTL_MS, () => this.now());
  private installing = false;
  private readonly tries = new Map<string, Tries>();

  constructor(
    private masterToken: string,
    private readonly configStore?: ConfigStore,
    private readonly now: () => number = Date.now,
  ) {
    const parsed = AuthStateSchema.safeParse(configStore?.getAuthState());
    if (parsed.success) this.state = parsed.data;
    // The built-in roles are always there (a stored list once came back empty, leaving no role to
    // give a user), and the administrator keeps every right whatever was stored.
    for (const role of DEFAULT_ROLES) if (!this.state.roles.some((r) => r.id === role.id)) this.state.roles.push({ ...role, rights: [...role.rights] });
    const admin = this.state.roles.find((r) => r.id === "admin")!;
    if (!admin.rights.includes("*")) admin.rights = ["*"];
    let migrated = false;
    for (const m of ROLE_MIGRATIONS) {
      if (this.state.migrations.includes(m.id)) continue;
      for (const role of this.state.roles) if (role.rights.includes(m.from) && !role.rights.includes(m.add)) role.rights.push(m.add);
      this.state.migrations.push(m.id);
      migrated = true;
    }
    // the mark is saved at once: a right an administrator removes before any other change of the roles stays removed;
    // never over a stored state that could not be read (its users, PINs and roles would be lost to the defaults)
    if (migrated && parsed.success) void this.save().catch((err: unknown) => console.warn("rôles : migration non enregistrée, elle sera rejouée au prochain démarrage :", (err as Error).message));
    const stored = configStore?.getAuthSessions();
    for (const entry of Array.isArray(stored) ? stored : []) {
      const session = SessionSchema.safeParse(entry);
      if (session.success && session.data.expiresAt > this.now()) this.sessions.set(session.data.hash, { userId: session.data.userId, expiresAt: session.data.expiresAt });
    }
    // per-role PINs (before users): one user per role, same id, name and PIN
    for (const role of this.state.roles) {
      if (!role.pinHash) continue;
      if (!this.state.users.some((u) => u.id === role.id)) this.state.users.push({ id: role.id, name: role.name, role: role.id, pinHash: role.pinHash, disabled: false });
      delete role.pinHash;
    }
  }

  lockInstallation(): () => void {
    this.checkInstallationLock();
    this.installing = true;
    return () => { this.installing = false; };
  }

  private checkInstallationLock(): void {
    if (this.installing) throw new HttpError(409, say("Import des comptes en cours", "Account import in progress"));
  }

  installationState(): AuthState {
    return structuredClone(this.state);
  }

  installationToken(): string {
    return this.masterToken;
  }

  private retainedInstallationUsers(state: AuthState): ReadonlySet<string> {
    const previousUsers = new Map(this.state.users.map((user) => [user.id, user]));
    return new Set(state.users.filter((user) => {
      const previous = previousUsers.get(user.id);
      return previous && !user.disabled && user.role === previous.role && user.name === previous.name && user.pinHash === previous.pinHash && user.passwordHash === previous.passwordHash;
    }).map((user) => user.id));
  }

  installationSessionSnapshot(): InstallationSession[] {
    return Array.from(this.sessions, ([hash, session]) => ({ hash, ...session }));
  }

  /** Destination sessions to keep when replacing user records. This data never enters an archive. */
  installationSessions(state: AuthState): InstallationSession[] {
    const retained = this.retainedInstallationUsers(state);
    const now = this.now();
    const entries: InstallationSession[] = [];
    for (const [hash, session] of this.sessions) {
      if (retained.has(session.userId) && session.expiresAt > now) {
        entries.push({ hash, ...session });
      }
    }
    return entries;
  }

  /** Sync the live service after the combined installation settings have been saved. */
  loadInstallationState(state: AuthState, masterToken: string, restoreSessions: readonly InstallationSession[] = []): void {
    const retained = this.retainedInstallationUsers(state);
    // removed, or replaced under the same id: the grants end as the sessions do
    for (const { id } of this.state.users) {
      if (!retained.has(id)) void Promise.resolve(this.idReleased?.(id)).catch((err: unknown) => console.warn("OAuth grants of a removed user not revoked:", err));
    }
    this.state = structuredClone(state);
    this.authorizationRevision++;
    if (this.masterToken !== masterToken) this.masterGeneration = crypto.randomUUID();
    this.masterToken = masterToken;
    for (const [hash, session] of this.sessions) {
      if (!retained.has(session.userId)) {
        this.sessions.delete(hash);
      }
    }
    for (const { hash, userId, expiresAt } of restoreSessions) {
      if (expiresAt > this.now()) this.sessions.set(hash, { userId, expiresAt });
    }
    this.tickets.clear();
  }

  roles(): Role[] {
    return this.state.roles.map(({ pinHash: _, ...r }) => r);
  }

  /** A right: "*", "<area>:*" or "<area>:<action>". */
  private checkRights(rights: string[]): string[] {
    const bad = rights.find((r) => !/^(\*|[a-z]+:(\*|[a-z-]+))$/.test(r));
    if (bad) throw new HttpError(400, say(`droit invalide : ${bad}`, `invalid right: ${bad}`));
    return [...new Set(rights)];
  }

  async addRole(input: { name: string; rights: string[]; dashboards?: string[] }): Promise<Role> {
    this.checkInstallationLock();
    if (!input.name.trim()) throw new HttpError(400, say("nom requis", "name required"));
    const base = input.name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "role";
    let id = base;
    for (let i = 2; this.state.roles.some((r) => r.id === id); i++) id = `${base}-${i}`;
    const role: Role = { id, name: input.name.trim(), rights: this.checkRights(input.rights), dashboards: input.dashboards?.length ? input.dashboards : undefined };
    this.state.roles.push(role);
    await this.save();
    return role;
  }

  /** The administrator keeps every right: only its name changes. */
  async updateRole(id: string, patch: { name?: string; rights?: string[]; dashboards?: string[] | null }): Promise<Role> {
    this.checkInstallationLock();
    const role = this.role(id);
    if (patch.name !== undefined && patch.name.trim()) role.name = patch.name.trim();
    if (patch.rights !== undefined && role.id !== "admin") role.rights = this.checkRights(patch.rights);
    if (patch.dashboards !== undefined) role.dashboards = patch.dashboards?.length ? patch.dashboards : undefined;
    await this.save();
    return role;
  }

  /** Built-in roles stay; a role still given to a user cannot go. */
  async deleteRole(id: string): Promise<void> {
    this.checkInstallationLock();
    this.role(id);
    if (isBuiltInRoleId(id)) throw new HttpError(400, say("un rôle de base ne se supprime pas", "a built-in role cannot be deleted"));
    const users = this.state.users.filter((u) => u.role === id).map((u) => u.name);
    if (users.length) throw new HttpError(409, say(`rôle encore donné à : ${users.join(", ")}`, `role still given to: ${users.join(", ")}`));
    this.state.roles = this.state.roles.filter((r) => r.id !== id);
    await this.save();
  }

  /** OAuth (or any other issuer) tokens: resolved to a user (or to the administrator), on /mcp only. */
  setTokenResolver(fn: (token: string) => { userId?: string } | undefined): void {
    this.resolveToken = fn;
  }

  private idReleased: ((userId: string) => unknown) | undefined;

  /**
   * Told when a user id no longer names the person it named (user deleted), or names a new one (an id reused):
   * whatever an issuer holds under that id (OAuth grants, codes) must go before anyone can use it.
   */
  onUserIdReleased(fn: (userId: string) => unknown): void {
    this.idReleased = fn;
  }

  private role(id: string): Role {
    const role = this.state.roles.find((r) => r.id === id);
    if (!role) throw new HttpError(400, say(`rôle inconnu : ${id}`, `unknown role: ${id}`));
    return role;
  }

  private user(id: string): User {
    const user = this.state.users.find((u) => u.id === id);
    if (!user) throw new HttpError(404, say(`utilisateur inconnu : ${id}`, `unknown user: ${id}`));
    return user;
  }

  private summary(u: User): UserSummary {
    return { id: u.id, name: u.name, role: u.role, roleName: this.state.roles.find((r) => r.id === u.role)?.name ?? u.role, hasPin: Boolean(u.pinHash), hasPassword: Boolean(u.passwordHash), disabled: u.disabled };
  }

  private save(): Promise<void> {
    // The policy is live before its asynchronous write. A revoke/regrant between frames must be visible.
    this.authorizationRevision++;
    return this.configStore?.setAuthState(this.state) ?? Promise.resolve();
  }

  users(): UserSummary[] {
    return this.state.users.map((u) => this.summary(u));
  }

  userById(id: string): UserSummary | undefined {
    const u = this.state.users.find((x) => x.id === id);
    return u && this.summary(u);
  }

  /**
   * The hash to store for a new secret. A PIN is unique among users, so a PIN alone (no user picked) still finds its
   * user; a password is typed with its user picked and need not be, so nothing about other accounts shows.
   */
  private newHash(kind: SecretKind, value: string, exceptUser: string): string {
    this.checkFormat(kind, value);
    if (kind === "password") return hashSecret(normalizePassword(value));
    if (this.state.users.some((u) => u.id !== exceptUser && u.pinHash && verifySecret(value, u.pinHash))) {
      throw new HttpError(409, say("ce PIN est déjà celui d'un autre utilisateur", "this PIN already belongs to another user"));
    }
    return hashSecret(value);
  }

  private checkFormat(kind: SecretKind, value: string): void {
    if (isWellFormed(kind, value)) return;
    throw new HttpError(400, kind === "password" ? say(`mot de passe : ${PASSWORD_MIN} à ${PASSWORD_MAX} caractères`, `password: ${PASSWORD_MIN} to ${PASSWORD_MAX} characters`) : say("PIN : 4 à 8 chiffres", "PIN: 4 to 8 digits"));
  }

  /** Gives a user a secret: the other kind goes, an account holding one at most. */
  private giveSecret(user: User, kind: SecretKind, value: string): void {
    const hash = this.newHash(kind, value, user.id);
    delete user.pinHash;
    delete user.passwordHash;
    user[`${kind}Hash`] = hash;
  }

  async addUser(input: { name: string; role: string; pin?: string; password?: string; id?: string }): Promise<UserSummary> {
    this.checkInstallationLock();
    this.role(input.role);
    if (input.pin && input.password) throw new HttpError(400, say("un PIN ou un mot de passe, pas les deux", "a PIN or a password, not both"));
    const base = (input.id ?? input.name).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "utilisateur";
    let id = base;
    for (let i = 2; this.state.users.some((u) => u.id === id); i++) id = `${base}-${i}`;
    const user: User = UserSchema.parse({ id, name: input.name.trim(), role: input.role });
    if (input.pin) this.giveSecret(user, "pin", input.pin);
    if (input.password) this.giveSecret(user, "password", input.password);
    const released = this.idReleased?.(id); // grants left under this id by a user deleted before
    this.state.users.push(user);
    await released;
    await this.save();
    return this.summary(user);
  }

  async updateUser(id: string, patch: { name?: string; role?: string; disabled?: boolean }): Promise<UserSummary> {
    this.checkInstallationLock();
    const user = this.user(id);
    if (patch.role !== undefined) user.role = this.role(patch.role).id;
    if (patch.name !== undefined && patch.name.trim()) user.name = patch.name.trim();
    if (patch.disabled !== undefined) user.disabled = patch.disabled;
    if (user.disabled) this.closeSessions(id);
    await this.save();
    return this.summary(user);
  }

  async deleteUser(id: string): Promise<void> {
    this.checkInstallationLock();
    this.user(id);
    this.state.users = this.state.users.filter((u) => u.id !== id);
    this.closeSessions(id);
    await this.idReleased?.(id);
    await this.save();
  }

  /**
   * Sets a user's PIN or password, which replaces the other; null removes that kind only. For a role id without its
   * user yet, creates that user (CLI `light pin`, `light password`).
   */
  async setSecret(userId: string, kind: SecretKind, value: string | null): Promise<void> {
    this.checkInstallationLock();
    const existing = this.state.users.find((u) => u.id === userId);
    const role = existing ? undefined : this.role(userId);
    const user: User = existing ?? { id: role!.id, name: role!.name, role: role!.id, disabled: false };
    if (value === null) delete user[`${kind}Hash`];
    else this.giveSecret(user, kind, value);
    const released = existing ? undefined : this.idReleased?.(user.id);
    if (!existing) this.state.users.push(user);
    await released;
    await this.save();
  }

  setPin(userId: string, pin: string | null): Promise<void> {
    return this.setSecret(userId, "pin", pin);
  }

  setPassword(userId: string, password: string | null): Promise<void> {
    return this.setSecret(userId, "password", password);
  }

  /**
   * One's own PIN or password (PUT /api/auth/me/pin, /api/auth/me/password; null removes it). An account that has a
   * secret gives it as `current`, to change it or to remove it; one without (keys only) does not.
   *
   * What the answers say, and what a try costs. A badly written new value: 400, nothing is checked. No `current` where
   * one is due: 400, which the sign-in list says already. A wrong one: 403 (not 401, the session stands), counted twice,
   * as a failed sign-in of the address aimed at this account, and against the account whatever the address; past
   * MAX_FAILED_TRIES in either, 429 before anything is compared. A right one gives back the sign-in failures of the
   * address aimed at this account only.
   * A PIN being unique, a new one tells whether another account has it (409): that is only reached once the old secret
   * is proven, and every well-formed new value counts, by account and by address, in tries of their own that no success
   * gives back (a password tells nothing of the others, but both kinds spend the same tries).
   */
  async setOwnSecret(userId: string, kind: SecretKind, value: string | null, client = "", current?: string): Promise<void> {
    this.checkInstallationLock();
    const user = this.user(userId);
    if (value !== null) this.checkFormat(kind, value);
    const own = [`own-secret:account:${userId}`, `own-secret:address:${client}`];
    const held = secretKindOf(this.summary(user));
    if (held) {
      if (!current) throw new HttpError(400, say("ancien PIN ou mot de passe requis", "current PIN or password required"));
      const guesses = `own-current:account:${userId}`;
      this.checkTries(client);
      this.checkTries(guesses);
      if (!matchesSecret(user, held, current)) {
        this.countTry(client, user.id);
        this.countTry(guesses);
        throw new HttpError(403, say("ancien PIN ou mot de passe incorrect", "wrong current PIN or password"));
      }
      this.forgetTries(client, user.id);
      // removing the kind the account does not hold would answer as done while the secret stays
      if (value === null && held !== kind) {
        throw new HttpError(409, held === "pin" ? say("ce compte a un PIN, pas un mot de passe", "this account has a PIN, not a password") : say("ce compte a un mot de passe, pas un PIN", "this account has a password, not a PIN"));
      }
    }
    if (value !== null) {
      for (const key of own) this.checkTries(key);
      // before the first await: requests arriving together do not all pass the check
      for (const key of own) this.countTry(key);
    }
    await this.setSecret(userId, kind, value);
  }

  /** 429 while `key` has used up its tries; ended windows are dropped on the way. */
  private checkTries(key: string): void {
    const now = this.now();
    for (const [k, e] of this.tries) if (e.resetAt <= now) this.tries.delete(k);
    const entry = this.tries.get(key);
    if (entry && [...entry.byAccount.values()].reduce((sum, n) => sum + n, 0) >= MAX_FAILED_TRIES) {
      const seconds = Math.ceil((entry.resetAt - now) / 1000);
      throw new HttpError(429, say(`trop d'essais : réessayer dans ${seconds} s`, `too many attempts: try again in ${seconds} s`));
    }
  }

  private countTry(key: string, account = NO_ACCOUNT): void {
    const entry = this.tries.get(key) ?? { resetAt: this.now() + FAILED_TRIES_WINDOW_MS, byAccount: new Map<string, number>() };
    entry.byAccount.set(account, (entry.byAccount.get(account) ?? 0) + 1);
    this.tries.set(key, entry);
  }

  /** Gives back the tries aimed at one account, and those only. */
  private forgetTries(key: string, account: string): void {
    const entry = this.tries.get(key);
    entry?.byAccount.delete(account);
    if (entry && entry.byAccount.size === 0) this.tries.delete(key);
  }

  /** Users who can sign in with a PIN or a password, for the login screen: which of the two, no rights, no hash. */
  loginUsers(): { id: string; name: string; secret: SecretKind }[] {
    return this.state.users.flatMap((u) => {
      const secret = secretKindOf(this.summary(u));
      return secret && !u.disabled ? [{ id: u.id, name: u.name, secret }] : [];
    });
  }

  /** Whether a user (enabled) has a right through their role. */
  userCan(userId: string, right: string): boolean {
    return this.roleForUser(userId)?.rights.some((g) => rightMatches(g, right)) ?? false;
  }

  private roleForUser(userId: string): Role | undefined {
    const user = this.state.users.find((u) => u.id === userId);
    return user && !user.disabled ? this.state.roles.find((r) => r.id === user.role) : undefined;
  }

  /** A session for a user who proved who they are some other way (a hardware key). */
  openSession(userId: string): { token: string; user: UserSummary; role: Role } {
    this.checkInstallationLock();
    const user = this.user(userId);
    if (user.disabled) throw new HttpError(403, say("utilisateur désactivé", "user disabled"));
    const token = crypto.randomBytes(24).toString("base64url");
    this.sessions.set(hashToken(token), { userId: user.id, expiresAt: this.now() + SESSION_TTL_MS });
    this.saveSessions();
    return { token, user: this.summary(user), role: this.role(user.role) };
  }

  private closeSessions(userId: string): void {
    for (const [hash, s] of this.sessions) if (s.userId === userId) this.sessions.delete(hash);
    this.saveSessions();
  }

  /**
   * The live session behind a token. One in use is extended once half its time has gone (so a
   * whole day of service never ends on an expired tablet, and the file is written rarely); an
   * expired one is dropped.
   */
  private sessionOf(credential: string, renew = true): Session | undefined {
    const hash = hashToken(credential);
    const session = this.sessions.get(hash);
    if (!session) return undefined;
    const now = this.now();
    if (session.expiresAt <= now) {
      this.sessions.delete(hash);
      if (renew) this.saveSessions();
      return undefined;
    }
    if (renew && session.expiresAt - now < SESSION_TTL_MS / 2) {
      session.expiresAt = now + SESSION_TTL_MS;
      this.saveSessions();
    }
    return session;
  }

  /** Expired sessions are dropped on the way; a failed write only costs the sign-ins of a restart. */
  private saveSessions(): void {
    if (!this.configStore) return;
    const now = this.now();
    for (const [hash, s] of this.sessions) if (s.expiresAt <= now) this.sessions.delete(hash);
    const entries = [...this.sessions].map(([hash, s]) => ({ hash, ...s }));
    void this.configStore.setAuthSessions(entries).catch((e: Error) => console.error("Could not save the sessions:", e.message));
  }

  /**
   * Opens a session for a unique PIN match. A supplied user id must match that account.
   * `client` (the caller's address) counts the wrong tries: past MAX_FAILED_TRIES, 429 until the
   * window ends, even for the right PIN.
   */
  login(pin: string, userId?: string, client = ""): { token: string; user: UserSummary; role: Role } {
    return this.signIn(client, userId, say("PIN incorrect", "wrong PIN"), () => {
      // every PIN is tried, the user picked or not: a PIN two accounts hold (an import can bring one) opens neither
      const matches = PIN_RE.test(pin) ? this.state.users.filter((u) => !u.disabled && u.pinHash && verifySecret(pin, u.pinHash)) : [];
      const [user, other] = matches;
      return !other && (!userId || user?.id === userId) ? user : undefined;
    });
  }

  /** Opens a session for a user's password: the user is always named, passwords not being unique. Same limits. */
  loginWithPassword(password: string, userId: string, client = ""): { token: string; user: UserSummary; role: Role } {
    return this.signIn(client, userId, say("mot de passe incorrect", "wrong password"), () => {
      const user = this.state.users.find((u) => u.id === userId && !u.disabled);
      return user && matchesSecret(user, "password", password) ? user : undefined;
    });
  }

  /**
   * A failure counts against the address, noted with the account named; a success gives back only the failures aimed at
   * the account signed into. Clearing them all would let anyone with a secret of their own guess another's without end.
   */
  private signIn(client: string, named: string | undefined, refusal: string, find: () => User | undefined): { token: string; user: UserSummary; role: Role } {
    this.checkTries(client);
    const user = find();
    if (!user) {
      // only an existing account is noted: what a client sends never becomes a key
      this.countTry(client, this.state.users.find((u) => u.id === named)?.id ?? NO_ACCOUNT);
      throw new HttpError(401, refusal);
    }
    this.forgetTries(client, user.id);
    return this.openSession(user.id);
  }

  isMasterToken(candidate: string | undefined): boolean {
    return Boolean(candidate) && tokensMatch(candidate!, this.masterToken);
  }

  /**
   * A new master token, at once and kept: the old one stops working on this request. Done by the
   * server itself when it runs, since it rewrites the whole config from memory on every save.
   */
  async renewMasterToken(): Promise<void> {
    const unlock = this.lockInstallation();
    try {
      const token = newMasterToken();
      await this.configStore?.setServerAuthToken(token);
      this.masterToken = token;
      this.masterGeneration = crypto.randomUUID();
      this.authorizationRevision++;
    } finally {
      unlock();
    }
  }

  logout(token: string): void {
    if (this.isMasterToken(token)) {
      // Master-token logout has no per-browser identity on HTTP.
      this.authorizationRevision++;
      return;
    }
    if (this.sessions.delete(hashToken(token))) {
      this.authorizationRevision++;
      this.saveSessions();
    }
  }

  bearerOf(req: Pick<Request, "headers">): string | undefined {
    const header = req.headers.authorization;
    return header?.startsWith("Bearer ") ? header.slice(7) : undefined;
  }

  /** The user behind a credential: none for the master token (the administrator itself). */
  userOf(credential: string | undefined): UserSummary | undefined {
    if (!credential || tokensMatch(credential, this.masterToken)) return undefined;
    const session = this.sessionOf(credential);
    if (session) return this.userById(session.userId);
    const resolved = this.resolveToken?.(credential);
    return resolved?.userId ? this.userById(resolved.userId) : undefined;
  }

  roleOf(credential: string | undefined): Role | undefined {
    if (!credential) return undefined;
    const admin = () => this.state.roles.find((r) => r.id === "admin") ?? DEFAULT_ROLES[0];
    if (tokensMatch(credential, this.masterToken)) return admin();
    let userId: string;
    const session = this.sessionOf(credential);
    if (session) {
      userId = session.userId;
    } else {
      const resolved = this.resolveToken?.(credential);
      if (!resolved) return undefined;
      if (!resolved.userId) return admin(); // an OAuth grant approved with the master token
      userId = resolved.userId;
    }
    return this.roleForUser(userId);
  }

  /**
   * The account behind a credential, as a stable key: `user:<id>` for a named user (any of their sessions or OAuth
   * grants), `master` for the master token and what it approved. Undefined for an unknown credential.
   */
  accountOf(credential: string | undefined): string | undefined {
    if (!credential || !this.roleOf(credential)) return undefined;
    const user = this.userOf(credential);
    return user ? `user:${user.id}` : "master";
  }

  nameOf(credential: string | undefined): string | undefined {
    if (!credential) return undefined;
    if (tokensMatch(credential, this.masterToken)) return "jeton maître";
    const user = this.userOf(credential);
    if (user) return user.name;
    return this.roleOf(credential) ? "client IA (jeton maître)" : undefined; // an OAuth grant approved with the master token
  }

  can(credential: string | undefined, right: string): boolean {
    const role = this.roleOf(credential);
    return !!role && (right === "authenticated" || role.rights.some((g) => rightMatches(g, right)));
  }

  /**
   * Passive authorization for a physical trial. Named PIN/passkey sessions work on HTTP and WS.
   * A shared master token needs the current connection ID assigned by the WS hub; ordinary HTTP,
   * the master-token CLI and MCP OAuth grants cannot identify an operator session here.
   */
  auditionSession(credential: string | undefined, connection: string | undefined, required: readonly string[]): AuditionSession | undefined {
    if (!credential) return undefined;
    const allowed = (role: Role | undefined): boolean => Boolean(role && required.every(right => role.rights.some(grant => rightMatches(grant, right))));
    if (this.isMasterToken(credential)) {
      if (!connection || !allowed(this.state.roles.find(r => r.id === "admin"))) return undefined;
      return { id: hashToken(this.masterGeneration + connection), authorizationRevision: this.authorizationRevision };
    }
    const session = this.sessionOf(credential, false);
    if (!session || !allowed(this.roleForUser(session.userId))) return undefined;
    let id = this.auditionIds.get(session);
    if (!id) {
      id = crypto.randomUUID();
      this.auditionIds.set(session, id);
    }
    return { id, authorizationRevision: this.authorizationRevision };
  }

  isValidCredential(candidate: string): boolean {
    return this.roleOf(candidate) !== undefined;
  }

  authKind(req: Pick<Request, "headers">): AuthKind | undefined {
    const c = this.bearerOf(req);
    if (!c || !this.roleOf(c)) return undefined;
    if (tokensMatch(c, this.masterToken)) return "static";
    return this.sessions.has(hashToken(c)) ? "session" : "oauth";
  }

  /** The web UI and its API: the master token or a session; an OAuth token is good for /mcp only. */
  isAuthorized(req: Request): boolean {
    const kind = this.authKind(req);
    return kind === "static" || kind === "session";
  }

  requireAuth(): RequestHandler {
    return (req: Request, _res: Response, next: NextFunction) => {
      if (!this.isAuthorized(req)) return next(new HttpError(401, "Unauthorized"));
      next();
    };
  }

  requireRight(right: string): RequestHandler {
    return (req: Request, _res: Response, next: NextFunction) => {
      const credential = this.bearerOf(req);
      if (!this.isAuthorized(req)) return next(new HttpError(401, "Unauthorized"));
      if (!this.can(credential, right)) return next(new HttpError(403, say(`droit requis : ${right}`, `right required: ${right}`)));
      next();
    };
  }

  issueStreamTicket(credential: string): string {
    return this.tickets.issue(credential);
  }

  consumeStreamTicket(ticket: string): string | undefined {
    return this.tickets.consume(ticket);
  }
}
