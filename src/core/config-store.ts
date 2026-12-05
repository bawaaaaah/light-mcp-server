// Adapted from wing-mcp-server (MIT, https://github.com/bawaaaaah/wing-mcp-server), src/core/config-store.ts.
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { z } from "zod";

export interface ScopedConfigStore {
  get(): unknown;
  set(config: unknown): Promise<void>;
}

export interface PersistedConfigFile {
  version: 1;
  server: {
    authToken?: string;
    publicUrl?: string;
    /** HTTP port and interface, edited by hand (core/env.ts, resolveListen). */
    port?: unknown;
    host?: unknown;
    /** Reverse proxies in front of the server (Express « trust proxy » hops). */
    trustProxy?: unknown;
    oauthClients?: Record<string, unknown>;
    oauthTokens?: unknown;
    passkeys?: unknown;
    security?: unknown;
    transports?: unknown;
    tools?: unknown;
    /** Roles, PIN hashes and their rights (core/auth.ts). */
    auth?: unknown;
    /** Signed-in sessions, by token hash, so a restart keeps them (core/auth.ts). */
    sessions?: unknown;
  };
  plugins: Record<string, unknown>;
}

// Validates the parsed JSON has the shape callers rely on (server.authToken as a
// string, plugins as a plain object), so a syntactically valid but malformed file
// (e.g. `{}`) falls back to defaults instead of crashing later — e.g.
// resolveAuthToken() dereferencing `server.authToken` on a config with no `server`.
const persistedConfigSchema: z.ZodType<PersistedConfigFile> = z.object({
  version: z.literal(1),
  server: z.object({
    authToken: z.string().optional(),
    publicUrl: z.string().optional(),
    // Where the gateway listens (core/env.ts). Validated by their getters: a mistyped port must be
    // ignored, not make this whole file look corrupt and take the auth token down with it.
    port: z.unknown().optional(),
    host: z.unknown().optional(),
    trustProxy: z.unknown().optional(),
    // Dynamically-registered OAuth clients (core/oauth.ts) — kept loosely typed rather than
    // mirroring the SDK's OAuthClientInformationFull shape here, same rationale as `plugins` below.
    oauthClients: z.record(z.string(), z.unknown()).optional(),
    // Access and refresh tokens issued to those clients (core/oauth.ts), stored hashed. Validated
    // entry by entry over there, for the same reason as `passkeys` below.
    oauthTokens: z.unknown().optional(),
    // Registered passkeys + the web sessions they opened (core/passkeys.ts). Validated entry by
    // entry over there instead: one malformed entry must not make this whole file look corrupt and
    // get reset to defaults — that would also throw away the auth token above.
    passkeys: z.unknown().optional(),
    // Opt-in hardening (core/security-config.ts). Kept loosely typed here for the same reason as
    // `passkeys` above: a block that fails its own validation must be reported and skipped, not
    // make this whole file look corrupt and take the auth token down with it.
    security: z.unknown().optional(),
    // Which transports to serve MCP over (core/transport-config.ts). Loosely typed for the same
    // reason as the two above.
    transports: z.unknown().optional(),
    // Which tools are advertised to MCP clients (core/tool-visibility.ts). Same rationale as
    // `security` above: absent means every tool is exposed, and a block that fails its own
    // validation is reported and skipped rather than condemning the whole file.
    tools: z.unknown().optional(),
    // Roles and PIN hashes (core/auth.ts); validated over there, same rationale as above.
    auth: z.unknown().optional(),
    sessions: z.unknown().optional(),
  }),
  plugins: z.record(z.string(), z.unknown()),
});

/**
 * The config file exists but cannot be read (permissions, a directory in its place, an I/O error).
 * Refusing to start is the only safe answer: carrying on with defaults would generate a new token
 * and then write it over the unreadable file — silently discarding the real token, every OAuth
 * client and every passkey the moment the underlying problem is fixed.
 */
export class ConfigFileUnreadableError extends Error {
  constructor(filePath: string, cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    super(
      `cannot read the config file ${filePath}${code ? ` (${code})` : ""}. Refusing to start rather than ` +
        "overwrite it with defaults — fix its permissions (the server must be able to read and write it), " +
        "or point MCP_CONFIG_PATH / --config somewhere else.",
      { cause },
    );
    this.name = "ConfigFileUnreadableError";
  }
}

/** An IPv4 or IPv6 address, or a network in CIDR notation (`10.0.0.0/8`): one entry of `server.trustProxy`. */
function isProxyAddress(entry: unknown): entry is string {
  if (typeof entry !== "string") return false;
  const [address, prefix, ...rest] = entry.split("/");
  const family = net.isIP(address ?? "");
  if (!family || rest.length) return false;
  if (prefix === undefined) return true;
  const bits = Number(prefix);
  // at least one bit: a /0 network is « everyone », and proxy-addr refuses it at the gateway's start
  return /^\d{1,3}$/.test(prefix) && bits >= 1 && bits <= (family === 4 ? 32 : 128);
}

/**
 * `server.trustProxy` as the config file and an installation archive may hold it: a count of proxies (1 to 10), one
 * proxy address, or a list of addresses and CIDR networks (1 to 16). Shared by ConfigStore and the installation import.
 */
export const TrustProxySchema = z.union([
  z.number().int().min(1).max(10),
  z.string().refine(isProxyAddress),
  z.array(z.string().refine(isProxyAddress)).min(1).max(16),
]);

function defaultConfig(): PersistedConfigFile {
  return { version: 1, server: {}, plugins: {} };
}

/**
 * This file holds the master auth token, the client secrets of every dynamically-registered OAuth
 * client, and the passkey/session state — i.e. everything needed to take over the console. Node
 * defaults new files to 0o666 & ~umask, which is 0644 under the usual umask 022, so any local
 * account could read it. Not configurable: no deployment legitimately wants a world-readable
 * secrets file. Both are no-ops on Windows, where the file inherits the directory's ACL instead.
 */
const SECRET_FILE_MODE = 0o600;
const SECRET_DIR_MODE = 0o700;

// JSON-file-backed config store. Writes are atomic (write to a temp file in
// the same directory, fsync, then rename) and serialized through a single
// write queue so concurrent callers never interleave writes.
export class ConfigStore {
  /** Where this store persists — named in messages that send an operator to the file. */
  readonly filePath: string;
  private data: PersistedConfigFile = defaultConfig();
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(opts: { filePath: string }) {
    this.filePath = opts.filePath;
  }

  async load(): Promise<void> {
    await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true, mode: SECRET_DIR_MODE });

    let raw: string;
    try {
      raw = await fs.promises.readFile(this.filePath, "utf8");
      await this.restrictExistingFileMode();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new ConfigFileUnreadableError(this.filePath, err);
      }
      this.data = defaultConfig();
      return;
    }

    try {
      this.data = persistedConfigSchema.parse(JSON.parse(raw));
    } catch (err) {
      const corruptPath = this.filePath + ".corrupt-" + Date.now();
      try {
        await fs.promises.rename(this.filePath, corruptPath);
      } catch (renameErr) {
        console.error("Failed to rename corrupt config file:", renameErr);
      }
      console.error("Config file contained invalid JSON or an unexpected shape, resetting to defaults:", err);
      this.data = defaultConfig();
    }
  }

  /**
   * Tightens the permissions of a config file written before this server enforced them, so an
   * upgrade actually protects existing installs rather than only new ones. Best-effort: a
   * filesystem that does not support chmod (a Windows share, some bind mounts) must not stop the
   * server from starting over a permission bit.
   */
  private async restrictExistingFileMode(): Promise<void> {
    try {
      const stats = await fs.promises.stat(this.filePath);
      if ((stats.mode & 0o777) !== SECRET_FILE_MODE) {
        await fs.promises.chmod(this.filePath, SECRET_FILE_MODE);
      }
    } catch (err) {
      console.error("Could not restrict the config file's permissions (it holds the auth token):", err);
    }
  }

  getServerAuthToken(): string | undefined {
    return this.data.server.authToken;
  }

  async setServerAuthToken(token: string): Promise<void> {
    this.data.server.authToken = token;
    await this.persist();
  }

  getServerPublicUrl(): string | undefined {
    return this.data.server.publicUrl;
  }

  async setServerPublicUrl(url: string): Promise<void> {
    this.data.server.publicUrl = url;
    await this.persist();
  }

  /** `server.port` when it is a valid TCP port (0 = any free port), else undefined. */
  getServerPort(): number | undefined {
    const port = this.data.server.port;
    return typeof port === "number" && Number.isInteger(port) && port >= 0 && port <= 65535 ? port : undefined;
  }

  /** `server.host`: the interface to listen on ("0.0.0.0" = every one, "127.0.0.1" = this machine). */
  getServerHost(): string | undefined {
    const host = this.data.server.host;
    return typeof host === "string" && host.trim() ? host.trim() : undefined;
  }

  /**
   * `server.trustProxy`: how many reverse proxies stand in front (1 for one Caddy or nginx). Behind
   * a proxy every request comes from its address, so the PIN limit would be one bucket for all;
   * with it, the client's address is read from X-Forwarded-For, that many hops back. A number only:
   * trusting the whole chain would let a client forge its address and skip the limit.
   * Or the proxies' own addresses (`["127.0.0.1", "10.0.0.0/8"]`): only a request coming from one of them may name its
   * client; a peer that reaches the port directly keeps its own address (a count trusts any first hop). Anything else
   * (an invalid entry, `true`) is ignored as a whole.
   */
  getServerTrustProxy(): number | string[] | undefined {
    const parsed = TrustProxySchema.safeParse(this.data.server.trustProxy);
    if (!parsed.success) return undefined;
    return typeof parsed.data === "number" ? parsed.data : typeof parsed.data === "string" ? [parsed.data] : [...parsed.data];
  }

  // Survives restarts so a remote OAuth client (e.g. claude.ai's connector) that already completed
  // dynamic client registration doesn't get an InvalidClientError — and get treated as fully
  // unauthorized, forcing the user to redo the connect/approve dance — just because the process
  // restarted and an in-memory-only registry would otherwise have forgotten its client_id.
  getOAuthClients(): Record<string, unknown> {
    return this.data.server.oauthClients ?? {};
  }

  async setOAuthClients(clients: Record<string, unknown>): Promise<void> {
    this.data.server.oauthClients = clients;
    await this.persist();
  }

  getOAuthTokens(): unknown {
    return this.data.server.oauthTokens;
  }

  async setOAuthTokens(tokens: unknown): Promise<void> {
    this.data.server.oauthTokens = tokens;
    await this.persist();
  }

  getServerSecurity(): unknown {
    return this.data.server.security;
  }

  async setServerSecurity(security: unknown): Promise<void> {
    this.data.server.security = security;
    await this.persist();
  }

  /**
   * Read-only on purpose: nothing in this server writes `server.transports`, and a setter would
   * invite persisting a choice that belongs to a single invocation. A stored `stdio: true` would
   * make every later `node dist/index.js` — the container's CMD — start reading stdin, which is the
   * failure `resolveTransportConfig`'s environment-wins precedence exists to prevent. Editing the
   * file by hand is the supported way to set a default, and a flag still overrides it.
   */
  getServerTransports(): unknown {
    return this.data.server.transports;
  }

  getServerTools(): unknown {
    return this.data.server.tools;
  }

  async setServerTools(tools: unknown): Promise<void> {
    this.data.server.tools = tools;
    await this.persist();
  }

  getAuthState(): unknown {
    return this.data.server.auth;
  }

  getAuthSessions(): unknown {
    return this.data.server.sessions;
  }

  async setAuthSessions(sessions: unknown): Promise<void> {
    this.data.server.sessions = sessions;
    await this.persist();
  }

  async setAuthState(state: unknown): Promise<void> {
    this.data.server.auth = state;
    await this.persist();
  }

  getPasskeyState(): unknown {
    return this.data.server.passkeys;
  }

  async setPasskeyState(state: unknown): Promise<void> {
    this.data.server.passkeys = state;
    await this.persist();
  }

  getPluginConfig(id: string): unknown {
    return this.data.plugins[id];
  }

  async setPluginConfig(id: string, config: unknown): Promise<void> {
    const previous = this.data.plugins[id];
    this.data.plugins[id] = config;
    await this.persist(() => {
      if (this.data.plugins[id] === config) this.data.plugins[id] = previous;
    });
  }

  installationServerConfig(): PersistedConfigFile["server"] {
    return structuredClone(this.data.server);
  }

  /** Persist the selected server blocks and the installed plugin settings in one file write. */
  async saveInstallation(server: Partial<PersistedConfigFile["server"]>, pluginId: string, plugin?: () => unknown): Promise<void> {
    const result = this.writeQueue.then(async () => {
      const previousServer = this.data.server;
      const previousPlugin = this.data.plugins[pluginId];
      const installedPlugin = plugin?.();
      this.data.server = { ...previousServer, ...server };
      if (plugin) this.data.plugins[pluginId] = installedPlugin;
      try {
        await this.writeNow();
      } catch (error) {
        // Ordinary setters may have updated the rest of the file during the write.
        for (const key of Object.keys(server) as (keyof PersistedConfigFile["server"])[]) {
          if (this.data.server[key] === server[key]) {
            Object.assign(this.data.server, { [key]: previousServer[key] });
          }
        }
        if (plugin && this.data.plugins[pluginId] === installedPlugin) {
          this.data.plugins[pluginId] = previousPlugin;
        }
        throw error;
      }
    });
    this.writeQueue = result.catch(() => undefined);
    await result;
  }

  scoped(id: string): ScopedConfigStore {
    return {
      get: () => this.getPluginConfig(id),
      set: (config: unknown) => this.setPluginConfig(id, config),
    };
  }

  private persist(rollback?: () => void): Promise<void> {
    const result = this.writeQueue.then(() => this.writeNow()).catch((error: unknown) => {
      rollback?.();
      throw error;
    });
    // Keep the queue alive even if this write fails, so later writes aren't
    // permanently blocked behind a rejected promise.
    this.writeQueue = result.catch(() => undefined);
    return result;
  }

  private async writeNow(): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.promises.mkdir(dir, { recursive: true, mode: SECRET_DIR_MODE });
    const tmpPath = path.join(dir, path.basename(this.filePath) + ".tmp-" + crypto.randomBytes(8).toString("hex"));
    const json = JSON.stringify(this.data, null, 2);

    // Mode on the *temp* file, before any secret is written to it: open() applies it at creation,
    // whereas a chmod after the fact leaves a window where the content is already on disk and
    // world-readable. The mode survives the rename below.
    const handle = await fs.promises.open(tmpPath, "w", SECRET_FILE_MODE);
    try {
      await handle.writeFile(json, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }

    await fs.promises.rename(tmpPath, this.filePath);
  }
}
