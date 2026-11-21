import { InstallationMachine } from "./plugins/light/data/install-machine.js";
/**
 * Bootstrap (same shape as wing-mcp-server): machine config → EventBus → plugins → HTTP gateway
 * and/or stdio MCP endpoint.
 */
import { configPath, dataRoot, webRoot } from "./core/paths.js";
import { AuthService, resolveAuthToken } from "./core/auth.js";
import { ConfigStore } from "./core/config-store.js";
import { publishListener } from "./core/server-listener.js";
import { resolveListen } from "./core/env.js";
import { PasskeyService } from "./core/passkeys.js";
import { createOAuthIntegration, type OAuthIntegration } from "./core/oauth.js";
import { EventBus } from "./core/event-bus.js";
import { Gateway } from "./core/gateway.js";
import { redirectConsoleToStderr, StdioEndpoint } from "./core/stdio-endpoint.js";
import { ToolVisibilityController } from "./core/tool-visibility-controller.js";
import { LightPlugin, PLUGIN_ID, type LightPluginOptions } from "./plugins/light/light-plugin.js";

export interface BootstrapOptions {
  configPath?: string;
  port?: number;
  host?: string;
  http?: boolean;
  stdio?: boolean;
  log?: (msg: string) => void;
  /** Overrides for the light plugin (data root, test seams). */
  light?: Pick<LightPluginOptions, "dataRoot" | "midiNative" | "serial" | "tickerRateHz" | "standby">;
}

export interface Running {
  gateway?: Gateway;
  stdio?: StdioEndpoint;
  light: LightPlugin;
  auth: AuthService;
  /** The master token now (it can be renewed while the server runs). */
  readonly masterToken: string;
  stop(): Promise<void>;
}


export async function bootstrap(opts: BootstrapOptions = {}): Promise<Running> {
  const log = opts.log ?? ((m: string) => console.error(m));
  if (opts.stdio) redirectConsoleToStderr();
  const configStore = new ConfigStore({ filePath: opts.configPath ?? configPath() });
  await configStore.load();
  const masterToken = await resolveAuthToken(configStore);
  const auth = new AuthService(masterToken, configStore);
  const publicUrl = configStore.getServerPublicUrl();
  const publicURL = parsePublicUrl(publicUrl);
  const passkeys = new PasskeyService(configStore, publicURL);
  const eventBus = new EventBus();
  const light = new LightPlugin({
    eventBus, config: configStore.scoped(PLUGIN_ID), auth, dataRoot: dataRoot(),
    installMachine: (runtime) => new InstallationMachine({
      config: configStore, auth, passkeys, pluginId: PLUGIN_ID,
      lightConfig: () => runtime.getInstallationConfig(),
      applyLightConfig: (config) => runtime.applyInstallationConfig(config),
    }),
    ...opts.light,
  });
  const plugins = [light];
  const toolVisibility = new ToolVisibilityController(plugins, configStore);
  await light.start();

  let gateway: Gateway | undefined;
  let forgetListener: (() => void) | undefined;
  if (opts.http !== false) {
    const listen = resolveListen({ port: configStore.getServerPort(), host: configStore.getServerHost() }, { port: opts.port, host: opts.host });
    let oauth: OAuthIntegration | undefined;
    if (publicURL) {
      try {
        oauth = createOAuthIntegration(publicURL, auth, configStore, passkeys);
      } catch (err) {
        log(`OAuth désactivé (server.publicUrl doit être en HTTPS) : ${(err as Error).message}`);
      }
    }
    gateway = new Gateway({ plugins, eventBus, auth, toolVisibility, ...listen, publicUrl, passkeys, oauth, trustProxy: configStore.getServerTrustProxy(), webRoot: webRoot(), log });
    await gateway.start();
    try {
      const bound = gateway.address;
      if (!bound) throw new Error("Adresse HTTP indisponible après le démarrage");
      forgetListener = publishListener(opts.light?.dataRoot ?? dataRoot(), bound);
    } catch (error) {
      await gateway.stop();
      await light.stop();
      throw error;
    }
  }
  let stdio: StdioEndpoint | undefined;
  if (opts.stdio) {
    stdio = new StdioEndpoint({ plugins, toolVisibility, onClientDisconnect: () => void running.stop().then(() => process.exit(0)) });
    await stdio.start();
  }
  const running: Running = {
    gateway,
    stdio,
    light,
    auth,
    get masterToken() {
      return configStore.getServerAuthToken() ?? masterToken;
    },
    async stop() {
      await stdio?.stop();
      await gateway?.stop();
      await light.stop();
      forgetListener?.();
    },
  };
  return running;
}

/** `server.publicUrl` as a URL; a malformed one is reported and ignored. */
function parsePublicUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    return new URL(value);
  } catch {
    console.warn(`server.publicUrl ignorée (adresse invalide) : ${value}`);
    return undefined;
  }
}
