/**
 * How the CLI reaches the command layer (docs/specs/data-cli-sdk.md): over HTTP when a server is
 * running (master token), otherwise by opening the data folders in-process — never both, so there
 * is never a second writer on a show a server is using.
 */
import { recoverDefinitionMigrationOnStartup } from "../plugins/light/data/definition-migration-journal.js";
import { AuthService, newMasterToken, resolveAuthToken } from "../core/auth.js";
import { PasskeyService } from "../core/passkeys.js";
import { InstallationMachine } from "../plugins/light/data/install-machine.js";
import { ConfigStore } from "../core/config-store.js";
import { activeListenerUrl } from "../core/server-listener.js";
import { localBaseUrl, resolveListen } from "../core/env.js";
import { EventBus } from "../core/event-bus.js";
import { LightPlugin, PLUGIN_ID } from "../plugins/light/light-plugin.js";
import { reserveDataWriter } from "../plugins/light/venue/definition-lock.js";
import { systemContext } from "../plugins/light/commands/registry.js";

export interface Caller {
  mode: "server" | "offline";
  call<T = unknown>(command: string, args?: unknown): Promise<T>;
  /** Raw HTTP to the plugin routes (archive); offline: undefined. */
  http?: (route: string, init?: RequestInit) => Promise<Response>;
  /** Offline only: the data folders, for pack/unpack. */
  plugin?: LightPlugin;
  close(): Promise<void>;
}

export class CliError extends Error {}

/** The address of this machine's server, from its config (LIGHT_URL overrides it). */
export function localServerUrl(store: ConfigStore): string {
  return (process.env.LIGHT_URL ?? localBaseUrl(resolveListen({ port: store.getServerPort(), host: store.getServerHost() }))).replace(/\/$/, "");
}

/** A running server answers its health check within a short delay. */
export async function reachable(base: string): Promise<boolean> {
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function connect(opts: { configPath: string; dataRoot: string; url?: string; token: () => Promise<string>; offline?: boolean; installation?: string }): Promise<Caller> {
  const store = new ConfigStore({ filePath: opts.configPath });
  if (opts.installation && opts.offline && opts.url) throw new CliError("--offline et --url désignent deux destinations différentes");
  const explicit = opts.url ?? process.env.LIGHT_URL;
  const active = !explicit || opts.offline ? activeListenerUrl(opts.dataRoot) : undefined;
  if (opts.offline && active) throw new CliError("Un serveur utilise ces données. Retirez --offline pour l’appeler.");
  if (!explicit && !active) await store.load();
  const base = explicit?.replace(/\/$/, "") ?? active ?? localServerUrl(store);
  if (!opts.offline && (await reachable(base))) {
    const token = await opts.token();
    // x-light-origin: the activity log says « CLI », not « interface »
    const http = (route: string, init: RequestInit = {}) => fetch(`${base}/api/plugins/light${route}`, { ...init, headers: { authorization: `Bearer ${token}`, "x-light-origin": "cli", ...(init.headers ?? {}) } });
    return {
      mode: "server",
      http,
      async call<T>(command: string, args: unknown = {}): Promise<T> {
        const res = await http(`/commands/${command}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });
        const body = (await res.json().catch(() => ({}))) as { result?: T; error?: string };
        if (!res.ok) throw new CliError(`${command} : ${body.error ?? res.statusText}`);
        return body.result as T;
      },
      close: async () => undefined,
    };
  }
  if (opts.installation && !opts.offline && (explicit || active)) {
    throw new CliError(explicit ? "Serveur explicitement désigné injoignable. Vérifiez --url ou LIGHT_URL." : "Le serveur de cette installation est encore actif mais injoignable.");
  }
  let release: () => void;
  try { release = reserveDataWriter(opts.dataRoot).release; }
  catch (error) { throw new CliError(error instanceof Error ? error.message : String(error)); }
  try {
    // An older server has a listener record but no root lease. Recheck after claiming the root.
    if (activeListenerUrl(opts.dataRoot)) throw new CliError("Un serveur utilise ces données. Retirez --offline pour l’appeler.");
    recoverDefinitionMigrationOnStartup(opts.dataRoot);
    await store.load();
    const installationToken = opts.installation === "export" ? await resolveAuthToken(store)
      : opts.installation === "import" ? (store.getServerAuthToken() || process.env.MCP_AUTH_TOKEN || newMasterToken())
      : undefined;
    const auth = installationToken ? new AuthService(installationToken, store) : undefined;
    const publicUrl = store.getServerPublicUrl();
    const plugin = new LightPlugin({
      eventBus: new EventBus(), config: store.scoped(PLUGIN_ID), dataRoot: opts.dataRoot, midiNative: null,
      definitionReviewKey: () => resolveAuthToken(store),
      installMachine: auth ? (light) => new InstallationMachine({
        config: store, auth, pluginId: PLUGIN_ID,
        passkeys: new PasskeyService(store, publicUrl ? URL.parse(publicUrl) ?? undefined : undefined),
        reserveOutput: () => light.reserveInstallationOutput(),
        lightConfig: () => light.getInstallationConfig(),
        applyLightConfig: (config) => light.applyInstallationConfig(config),
      }) : undefined,
    });
    const pending = new Set<Promise<unknown>>();
    let closing: Promise<void> | undefined;
    return {
      mode: "offline",
      plugin,
      async call<T>(command: string, args: unknown = {}): Promise<T> {
        if (closing) throw new CliError("Cette CLI est fermée.");
        const work = plugin.commands.invoke(command, args, systemContext("cli"));
        pending.add(work);
        try { return (await work) as T; }
        catch (error) { throw new CliError(`${command} : ${(error as Error).message}`); }
        finally { pending.delete(work); }
      },
      close() {
        return closing ??= (async () => {
          try { await Promise.allSettled(pending); await plugin.stop(); }
          finally { release(); }
        })();
      },
    };
  } catch (error) {
    release();
    throw error;
  }
}
