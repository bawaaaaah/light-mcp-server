import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { DEFAULT_ROLES, newMasterToken, RoleSchema, UserSchema, type AuthService, type AuthState, type InstallationSession } from "../../../core/auth.js";
import { SECRET_KINDS, type SecretKind } from "../../../core/input-limits.js";
import { TrustProxySchema, type ConfigStore, type PersistedConfigFile } from "../../../core/config-store.js";
import { say } from "../../../core/lang.js";
import { ToolVisibilitySchema } from "../../../core/tool-visibility.js";
import { storedPasskeySchema, type PasskeyService, type StoredPasskey } from "../../../core/passkeys.js";
import { LightConfigSchema, type LightConfig } from "../light-config.js";
import { installDigest, type InstallItem } from "./install-archive.js";

export interface InstallMachine {
  snapshot(): { items: InstallItem[]; files: ReadonlyMap<string, Uint8Array> };
  /** `secretsHidden`: for a caller that sees no secret entry; nothing it is told then depends on one. */
  prepare(files: ReadonlyMap<string, Uint8Array>, removed: readonly string[], secretsHidden?: boolean): {
    warnings: string[];
    /** Holds an output reservation across file reload and any compensating rollback. */
    withOutputReservation?<T>(work: () => Promise<T>): Promise<T>;
    apply(): Promise<void>;
    rollback(): Promise<void>;
  };
}

const pluginSettings = ["universes", "output", "discovery", "midi", "osc", "os2l", "ableset", "tempo"] as const;
const serverSettings = ["publicUrl", "port", "host", "trustProxy", "security", "transports", "tools"] as const;
const serverSchema = z.strictObject({
  publicUrl: z.url().optional(),
  port: z.number().int().min(0).max(65535).optional(),
  host: z.string().min(1).optional(),
  trustProxy: TrustProxySchema.optional(),
  security: z.unknown().optional(),
  transports: z.unknown().optional(),
  tools: ToolVisibilitySchema.optional(),
});
const installedRoleSchema = RoleSchema.omit({ pinHash: true }).strict();
const installedUserSchema = UserSchema.omit({ pinHash: true, passwordHash: true }).strict();
const installedHashSchema = z.string().regex(/^scrypt:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{43}$/);
/** A user's PIN or password hash travels as `secrets/<kind>-<user>.json`. */
type SecretHash = { kind: SecretKind; hash: string };
const secretHashOf = (user: AuthState["users"][number]): SecretHash | undefined => {
  if (user.passwordHash) return { kind: "password", hash: user.passwordHash };
  return user.pinHash ? { kind: "pin", hash: user.pinHash } : undefined;
};
const secretLabel = (kind: SecretKind): string => (kind === "pin" ? "PIN" : say("Mot de passe", "Password"));
const installedTokenSchema = z.string().min(1).max(4096).regex(/^[!-~]+$/);

function secretOfId(id: string): { kind: SecretKind; userId: string } | undefined {
  const kind = SECRET_KINDS.find((k) => id.startsWith(`${k}-`));
  return kind && { kind, userId: id.slice(kind.length + 1) };
}

interface MachineChanges {
  light: (typeof pluginSettings)[number][];
  server: (typeof serverSettings)[number][];
  auth: boolean;
  credentials: boolean;
  token: boolean;
}

type ServerConfig = PersistedConfigFile["server"];

interface MachineState {
  auth: AuthState;
  credentials: StoredPasskey[];
  light: LightConfig;
  server: ServerConfig;
  masterToken: string;
}

/** Standby committed independently of the surrounding installation transaction. */
export interface InstallationLightEffect { retainedStandby: boolean; outputMuted: boolean }

/** The operator can always mute a route while an installation owns its destinations. */
function enteredStandbyOn(current: LightConfig["output"], published: LightConfig["output"]): boolean {
  return current.standby && !published.standby && isDeepStrictEqual(current, { ...published, standby: true });
}

interface MachineServices {
  config: ConfigStore;
  auth: AuthService;
  passkeys: PasskeyService;
  pluginId: string;
  lightConfig(): LightConfig;
  /** The live plugin fences explicit resumes until a selected output edit commits or compensates. */
  reserveOutput?: () => () => void;
  applyLightConfig(config: LightConfig): void | Promise<InstallationLightEffect | void>;
}

export class InstallationMachine implements InstallMachine {
  constructor(private readonly services: MachineServices) {}

  private state(): MachineState {
    const { config, auth, passkeys } = this.services;
    const server = config.installationServerConfig();
    return {
      auth: auth.installationState(),
      credentials: passkeys.installationCredentials(),
      light: structuredClone(this.services.lightConfig()),
      masterToken: auth.installationToken(),
      server,
    };
  }

  snapshot(): ReturnType<InstallMachine["snapshot"]> {
    const { auth, credentials, light, server, masterToken } = this.state();
    const items: InstallItem[] = [];
    const files = new Map<string, Uint8Array>();
    const add = (key: string, kind: InstallItem["kind"], label: string, value: unknown, dependencies: string[] = []) => {
      const bytes = Buffer.from(JSON.stringify(value));
      files.set(key, bytes);
      items.push({ key, kind, label, dependencies, paths: [key], digest: installDigest([key], () => bytes) });
    };
    for (const key of pluginSettings) {
      add(`settings/${key}.json`, "setting", key, light[key]);
    }
    const settings = Object.fromEntries(serverSettings.map((key) => [key, server[key]]));
    add("settings/server.json", "setting", say("Serveur", "Server"), settings);
    for (const role of auth.roles) {
      add(`roles/${role.id}.json`, "role", role.name, installedRoleSchema.strip().parse(role));
    }
    for (const user of auth.users) {
      const userKey = `users/${user.id}.json`;
      add(userKey, "user", user.name, installedUserSchema.strip().parse(user), [`roles/${user.role}.json`]);
      const secret = secretHashOf(user);
      if (secret) {
        add(`secrets/${secret.kind}-${user.id}.json`, "secret", `${secretLabel(secret.kind)} · ${user.name}`, secret.hash, [userKey]);
      }
      const keys = credentials.filter((key) => key.userId === user.id);
      if (keys.length > 0) {
        add(`secrets/passkeys-${user.id}.json`, "secret", say(`Clés d’accès · ${user.name}`, `Passkeys · ${user.name}`), keys, [userKey]);
      }
    }
    add("secrets/master.json", "secret", say("Jeton maître", "Master token"), masterToken);
    return { items, files };
  }

  prepare(files: ReadonlyMap<string, Uint8Array>, removed: readonly string[], secretsHidden = false): ReturnType<InstallMachine["prepare"]> {
    const isMachinePath = /^(?:settings|users|roles|secrets)\//;
    if (!Array.from(files.keys()).some((key) => isMachinePath.test(key)) &&
        !removed.some((key) => isMachinePath.test(key))) {
      const unchanged = () => Promise.resolve();
      return { warnings: [], apply: unchanged, rollback: unchanged };
    }
    const previous = this.state();
    const next = structuredClone(previous);
    const warnings: string[] = [];
    const roles = new Map(next.auth.roles.map((role) => [role.id, role]));
    const users = new Map(next.auth.users.map((user) => [user.id, user]));
    const hashes = new Map(next.auth.users.map((user) => [user.id, secretHashOf(user)]));
    const importedHashes = new Set<string>();
    const previousSecrets = new Map(next.auth.users.map((user) => [user.id, secretHashOf(user)?.kind]));
    const passkeys = new Map<string, StoredPasskey[]>();
    for (const credential of next.credentials) {
      const keys = passkeys.get(credential.userId) ?? [];
      keys.push(credential);
      passkeys.set(credential.userId, keys);
    }
    const defaults = LightConfigSchema.parse({});
    for (const key of removed) {
      const [group, name] = key.split("/");
      const id = name?.slice(0, -5) ?? "";
      if (group === "roles") {
        roles.delete(id);
      } else if (group === "users") {
        users.delete(id);
      } else if (group === "secrets") {
        const secret = secretOfId(id);
        if (secret && hashes.get(secret.userId)?.kind === secret.kind) hashes.delete(secret.userId);
        if (id.startsWith("passkeys-")) passkeys.delete(id.slice(9));
        if (id === "master") next.masterToken = newMasterToken();
      } else if (group === "settings") {
        if (id === "server") {
          for (const field of serverSettings) {
            delete next.server[field];
          }
        }
        for (const setting of pluginSettings) {
          if (setting === id) Object.assign(next.light, { [setting]: defaults[setting] });
        }
      }
    }
    for (const [key, bytes] of files) {
      const [group, name] = key.split("/");
      if (group !== "settings" && group !== "users" && group !== "roles" && group !== "secrets") {
        continue;
      }
      const id = name?.slice(0, -5) ?? "";
      const value: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
      if (group === "roles") {
        const role = installedRoleSchema.parse(value);
        if (role.id !== id) throw this.invalid(key);
        roles.set(id, role);
      } else if (group === "users") {
        const user = installedUserSchema.parse(value);
        if (user.id !== id) throw this.invalid(key);
        users.set(id, user);
      } else if (group === "secrets") {
        if (id === "master") {
          next.masterToken = installedTokenSchema.parse(value);
        } else if (secretOfId(id)) {
          const { kind, userId } = secretOfId(id)!;
          // an account holds one secret: the imported one replaces the other kind, and an archive may not carry both
          if (importedHashes.has(userId)) throw this.invalid(key);
          importedHashes.add(userId);
          hashes.set(userId, { kind, hash: installedHashSchema.parse(value) });
        } else if (id.startsWith("passkeys-")) {
          const userId = id.slice(9);
          const credentials = z.array(storedPasskeySchema).parse(value);
          if (credentials.some((credential) => credential.userId !== userId)) throw this.invalid(key);
          passkeys.set(userId, credentials);
        } else {
          throw this.invalid(key);
        }
      } else if (id === "server") {
        const imported = serverSchema.parse(value);
        for (const field of serverSettings) {
          Object.assign(next.server, { [field]: imported[field] });
        }
      } else {
        const setting = pluginSettings.find((field) => field === id);
        if (!setting) throw this.invalid(key);
        Object.assign(next.light, { [setting]: value });
      }
    }
    next.light = LightConfigSchema.parse(next.light);
    for (const role of DEFAULT_ROLES) {
      if (!roles.has(role.id)) roles.set(role.id, structuredClone(role));
    }
    for (const previousUser of previous.auth.users) {
      if (!secretsHidden && !users.has(previousUser.id) && (hashes.get(previousUser.id) || passkeys.get(previousUser.id)?.length)) {
        throw new Error(say(
          `Sélectionne aussi le PIN ou le mot de passe et les clés d’accès de ${previousUser.name} pour retirer ce compte.`,
          `Select the PIN or password and passkeys for ${previousUser.name} too before removing this account.`,
        ));
      }
    }
    const admin = roles.get("admin");
    if (admin) admin.rights = ["*"];
    next.auth.roles = Array.from(roles.values());
    const credentialIds = new Set<string>();
    next.credentials = [];
    next.auth.users = [];
    for (const user of users.values()) {
      if (!roles.has(user.role)) {
        throw new Error(say(`Rôle introuvable pour ${user.id} : ${user.role}`, `Missing role for ${user.id}: ${user.role}`));
      }
      delete user.pinHash;
      delete user.passwordHash;
      const secret = hashes.get(user.id);
      if (secret) user[`${secret.kind}Hash`] = secret.hash;
      const had = previousSecrets.get(user.id);
      if (had && secret && had !== secret.kind) {
        warnings.push(say(`${user.name} : ${secretLabel(secret.kind)} importé, à la place du ${secretLabel(had)}.`, `${user.name}: the imported ${secretLabel(secret.kind)} replaces the ${secretLabel(had)}.`));
      }
      next.auth.users.push(user);
      for (const credential of passkeys.get(user.id) ?? []) {
        if (credentialIds.has(credential.id)) {
          throw this.invalid(`secrets/passkeys-${user.id}.json`);
        }
        credentialIds.add(credential.id);
        next.credentials.push(credential);
      }
    }
    for (const key of files.keys()) {
      const secretUser = /^secrets\/(?:pin|password|passkeys)-(.+)\.json$/.exec(key)?.[1];
      if (secretUser && !users.has(secretUser)) throw this.invalid(key);
      if (key.startsWith("secrets/passkeys-") && secretUser) {
        const publicUrl = next.server.publicUrl && URL.parse(next.server.publicUrl);
        if (passkeys.get(secretUser)?.some((credential) => credential.rpId !== "localhost" &&
          (!publicUrl || publicUrl.protocol !== "https:" || publicUrl.hostname !== credential.rpId))) {
          warnings.push(say(`Certaines clés de ${secretUser} ne correspondent pas à l’adresse du serveur.`, `Some passkeys for ${secretUser} do not match the server address.`));
        }
      }
    }
    if (next.light.universes !== previous.light.universes ||
        next.light.output.bindAddress !== previous.light.output.bindAddress ||
        next.light.output.artnetPort !== previous.light.output.artnetPort ||
        serverSettings.some((field) => JSON.stringify(next.server[field]) !== JSON.stringify(previous.server[field])) ||
        (["discovery", "midi", "osc", "os2l", "ableset", "tempo"] as const).some((field) => JSON.stringify(next.light[field]) !== JSON.stringify(previous.light[field]))) {
      warnings.push(say("Un redémarrage est nécessaire pour appliquer certains réglages.", "Restart required to apply some settings."));
    }
    const touched = [...removed, ...files.keys()];
    const changes: MachineChanges = {
      light: pluginSettings.filter((key) => !isDeepStrictEqual(previous.light[key], next.light[key])),
      server: serverSettings.filter((key) => !isDeepStrictEqual(previous.server[key], next.server[key])),
      auth: touched.some((key) => /^(?:roles\/|users\/|secrets\/(?:pin|password)-)/.test(key)) && !isDeepStrictEqual(previous.auth, next.auth),
      credentials: touched.some((key) => key.startsWith("secrets/passkeys-")) && !isDeepStrictEqual(previous.credentials, next.credentials),
      token: previous.masterToken !== next.masterToken,
    };
    let initialSessions: InstallationSession[] | undefined;
    const reserve = (changes.light.includes("output") || changes.light.includes("universes")) ? this.services.reserveOutput : undefined;
    let reserved = false;
    const withOutputReservation = async <T>(work: () => Promise<T>): Promise<T> => {
      if (reserved || !reserve) return work();
      const release = reserve();
      reserved = true;
      try { return await work(); } finally { reserved = false; release(); }
    };
    return {
      warnings, withOutputReservation,
      apply: () => withOutputReservation(async () => { initialSessions = await this.write(previous, next, changes); }),
      rollback: () => withOutputReservation(async () => {
        const sessions = initialSessions;
        if (!sessions) return;
        await this.retryAfterStandby(next.light.output, changes.light, () => this.write(next, previous, changes, sessions));
        initialSessions = undefined;
      }),
    };
  }

  private invalid(key: string): Error {
    return new Error(say(`Réglage de l’installation invalide : ${key}`, `Invalid installation setting: ${key}`));
  }

  /** A stop can invalidate the output barrier itself. Retry that return once on the same destinations. */
  private async retryAfterStandby<T>(published: LightConfig["output"], fields: MachineChanges["light"], work: () => Promise<T>): Promise<T> {
    const running = fields.includes("output") && !published.standby && isDeepStrictEqual(this.services.lightConfig().output, published);
    try { return await work(); }
    catch (error) {
      if (!running || !enteredStandbyOn(this.services.lightConfig().output, published)) throw error;
      return work();
    }
  }

  private async compensateLight(expected: MachineState, desired: MachineState, fields: MachineChanges["light"], returnedMuted: boolean | undefined): Promise<void> {
    const { config, pluginId } = this.services;
    const latest = structuredClone(this.services.lightConfig());
    const operatorMuted = fields.includes("output") && enteredStandbyOn(latest.output, desired.light.output);
    const owned = fields.filter(key => (key === "output" && operatorMuted) || isDeepStrictEqual(latest[key], desired.light[key]));
    // A rollback that already reached the former route in standby must keep that safe
    // destination even when persisting the other machine settings failed.
    const keepOutput = returnedMuted !== undefined && (returnedMuted || operatorMuted) && owned.includes("output");
    const revert = owned.filter(key => key !== "output" || !keepOutput);
    for (const key of revert) {
      if (key === "output" && operatorMuted) latest.output = { ...expected.light.output, standby: true };
      else Object.assign(latest, { [key]: expected.light[key] });
    }
    const restored = revert.length ? await this.services.applyLightConfig(latest) : undefined;
    const live = this.services.lightConfig();
    if (keepOutput && isDeepStrictEqual(live.output, latest.output)) {
      // This plan owns its before/after snapshots. Keep a failed rollback retryable from
      // the returned destination, even when the independent safety write also fails.
      expected.light.output = structuredClone(live.output);
      if (operatorMuted) desired.light.output.standby = true;
      await config.setPluginConfig(pluginId, live);
    } else if (restored?.retainedStandby || (operatorMuted && isDeepStrictEqual(live.output, latest.output))) {
      await config.setPluginConfig(pluginId, live);
    }
  }

  private async write(expected: MachineState, desired: MachineState, changes: MachineChanges, restoreSessions?: readonly InstallationSession[]): Promise<InstallationSession[]> {
    const { config, auth, passkeys, pluginId } = this.services;
    const releaseAuth = changes.auth || changes.token ? auth.lockInstallation() : undefined;
    let releasePasskeys: (() => void) | undefined;
    try {
      if (changes.credentials) releasePasskeys = passkeys.lockInstallation();
      const current = this.state();
      if (restoreSessions && changes.light.includes("output") && enteredStandbyOn(current.light.output, expected.light.output)) {
        // Only a rollback can adopt a stop arriving after the reviewed route was published.
        // Both private checkpoints retain it, including on a retry after a failed write.
        expected.light.output.standby = true;
        desired.light.output.standby = true;
      }
      if (restoreSessions && changes.light.includes("output") && !isDeepStrictEqual(current.light.output, expected.light.output)) {
        throw new Error(say("La sortie a été modifiée depuis l’import. Son routage actuel a été conservé.",
          "The output changed since the import. Its current routing was retained."));
      }
      if ((changes.auth && !isDeepStrictEqual(current.auth, expected.auth)) ||
          (changes.credentials && !isDeepStrictEqual(current.credentials, expected.credentials)) ||
          (changes.token && current.masterToken !== expected.masterToken) ||
          changes.server.some((key) => !isDeepStrictEqual(current.server[key], expected.server[key])) ||
          changes.light.some((key) => !isDeepStrictEqual(current.light[key], expected.light[key]))) {
        throw new Error(say("L’installation a changé depuis l’aperçu. Vérifie de nouveau la sélection.", "The installation has changed since the preview. Check the selection again."));
      }
      const initialSessions = changes.auth ? auth.installationSessionSnapshot() : [];
      const server: Partial<ServerConfig> = {};
      for (const key of changes.server) {
        Object.assign(server, { [key]: desired.server[key] });
      }
      if (changes.auth) {
        server.auth = desired.auth;
        const retained = new Map(auth.installationSessions(desired.auth).map((session) => [session.hash, session]));
        for (const session of restoreSessions ?? []) {
          if (!retained.has(session.hash)) retained.set(session.hash, session);
        }
        server.sessions = Array.from(retained.values());
      }
      if (changes.token) server.authToken = desired.masterToken;
      if (changes.credentials) server.passkeys = { credentials: desired.credentials };
      const light = changes.light.length ? current.light : undefined;
      if (light) {
        for (const key of changes.light) {
          Object.assign(light, { [key]: desired.light[key] });
        }
      }
      let lightApplied = false;
      // Undefined for a forward write, otherwise whether rollback staged a muted output.
      let returnedMuted: boolean | undefined;
      try {
        if (light) {
          const applied = this.services.applyLightConfig(light);
          const effect = applied && await applied;
          if (effect?.retainedStandby) {
            // An installation rollback restores the old destinations. Only an explicit resume
            // may release the standby that has already been saved on those destinations.
            expected.light.output.standby = true;
          }
          if (restoreSessions) returnedMuted = effect?.outputMuted === true && light.output.standby;
          lightApplied = true;
        }
        if (light || Object.keys(server).length) {
          await config.saveInstallation(server, pluginId, light ? () => this.services.lightConfig() : undefined);
        }
      } catch (error) {
        try {
          if (lightApplied) {
            await this.retryAfterStandby(desired.light.output, changes.light, () =>
              this.compensateLight(expected, desired, changes.light, returnedMuted));
          }
        } catch (recovery) {
          throw new AggregateError([error, recovery], say("Échec de l’écriture et de la restauration des réglages.", "Writing and restoring the settings both failed."));
        }
        throw error;
      }
      if (changes.auth || changes.token) {
        auth.loadInstallationState(changes.auth ? desired.auth : current.auth, changes.token ? desired.masterToken : current.masterToken, restoreSessions);
      }
      if (changes.credentials) passkeys.loadInstallationCredentials(desired.credentials);
      return initialSessions;
    } finally {
      releasePasskeys?.();
      releaseAuth?.();
    }
  }
}
