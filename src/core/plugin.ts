// Adapted from wing-mcp-server (MIT, https://github.com/bawaaaaah/wing-mcp-server), src/core/plugin.ts.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Router } from "express";
import type { PluginToolCatalogue } from "./tool-catalogue.js";

export interface PluginHealth {
  status: "HEALTHY" | "DEGRADED" | "ERROR";
  detail?: Record<string, unknown>;
  errorMessage?: string;
}

/** Which WebSocket connection kind carries a live topic — see docs/websocket-protocol.md. */
export type LiveChannel = "control" | "stream";

/**
 * One topic a plugin offers over the WebSocket hub (core/ws-hub.ts), addressed by clients as
 * `"<pluginId>:<name>"`. The hub owns the sockets; a topic only says what a subscriber gets.
 */
export interface LiveTopic {
  /**
   * `control` topics are never dropped and share the connection with REST-over-WS replies;
   * `stream` topics are high-rate, superseded by the next frame, and dropped under backpressure.
   */
  channel: LiveChannel;
  /** The EventBus event type this topic is built from. Defaults to the topic's own name. */
  source?: string;
  /** Whether the frame is worth handing to permessage-deflate. Default true. */
  compress?: boolean;
  /**
   * Validates a subscription's params (throw to refuse them, with a message the client sees) and
   * returns what the hub needs: `key` groups subscribers whose params are equivalent, so each
   * frame is built and serialized once per group rather than once per socket; `ack` is returned
   * to the subscriber. Absent: the topic takes no params and every subscriber shares one group.
   */
  subscribe?(params: unknown): { key: string; params: unknown; ack?: unknown };
  /**
   * Builds a group's frame from the bus event's payload, or returns null to send nothing. Absent:
   * the payload as-is. Runs on the EventBus publisher's stack: it must be synchronous and cheap.
   */
  encode?(payload: unknown, params: unknown): unknown;
}

export interface McpPlugin {
  readonly id: string;
  readonly name: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  getHealth(): Promise<PluginHealth>;
  registerTools(server: McpServer): void;
  /** The right a tool needs (its command's): an MCP session lists only the tools its user may call. */
  toolRight?(toolName: string): string | undefined;
  /**
   * Guidance returned to the client in `initialize`, telling a model how this plugin's tools are
   * meant to be used before it has called any of them. Optional, and composed with the other
   * plugins' by the gateway — the gateway itself knows nothing about any particular console.
   */
  getInstructions?(): string;
  getConfigSchema(): object;
  getConfig(): unknown;
  setConfig(config: unknown): Promise<void>;
  registerHttpRoutes?(router: Router): void;
  /**
   * Routes reached without a bearer token, mounted on `/api/plugins/<id>/public` before the authenticated ones. A
   * route here must carry its own proof (a one-time download token): a plain link cannot send an `Authorization`
   * header, and the master token never goes into a URL.
   */
  registerPublicHttpRoutes?(router: Router): void;
  /**
   * Static description of this plugin's tool surface, for the dashboard's tool-visibility page
   * and for `GET /api/tools`. Must not touch a device or a live connection — it describes what
   * the code registers, not the state of any console — so the gateway can build it once at boot
   * and reuse it for every session. A plugin that omits this still gets per-tool toggling; its
   * tools are reported under the synthetic "other" group with no named profiles.
   */
  getToolCatalogue?(): Promise<PluginToolCatalogue>;
  /**
   * The topics this plugin offers over the WebSocket hub, keyed by topic name. Read once when the
   * gateway starts. A plugin that omits this offers none.
   */
  liveTopics?(): Record<string, LiveTopic>;
  /**
   * A live connection closed (a tab closed, a browser cut from the network, or replaced by the same browser's new one):
   * what it relayed is gone with it. Its id is the one its « hello » gave, which a request made over that connection
   * carries (`wsConnectionOf`). Never called when the server stops: the show stops as it stands.
   */
  liveConnectionClosed?(id: string): void;
  /**
   * Routes whose requests over a live connection carry a sustained flow (a browser's Web MIDI): each an exact path relative
   * to `/api/plugins/<id>/` (no prefix match, no query), whatever the method, on control connections only (a stream
   * connection serves no request). Routes of one plugin share a bucket per connection. The hub answers excess
   * requests with 429 and calls `liveRequestDropped`, leaving the connection open (a flood far past the rate closes it,
   * ws-hub.ts `lossyCeiling`). Read once at startup.
   */
  liveLossyRoutes?(): readonly string[];
  /**
   * Read for each request, including on existing connections. Defaults to 400 requests/s with a burst of 800.
   * `uncappedFlood`: a flood is only dropped, however far past the rate, never closing the connection.
   */
  liveLossyLimits?(): { ratePerSecond: number; burst: number; uncappedFlood?: boolean };
  /** A request to a lossy route dropped (its rate exceeded), for the plugin to count and show. */
  liveRequestDropped?(route: string, connectionId: string): void;
}
