/**
 * WebSocket client for the hub (envelope {t, id, topic, data}; docs/architecture.md).
 * Two connections: control topics in JSON, DMX frames on the stream channel in msgpack (bytes
 * travel as native binary). The hub uses one codec per connection in both directions.
 * The connection itself is ws-channel.ts; here, the browser's ticket, socket and timers.
 */
import { wsTicket } from "./api";
import { Channel, type ChannelDeps, type SocketLike } from "./ws-channel";

const browser: ChannelDeps = {
  ticket: wsTicket,
  socket: (ticket, protocol, previous) => {
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const replaces = previous ? `&previous=${encodeURIComponent(previous)}` : "";
    return new WebSocket(`${scheme}://${location.host}/api/ws?ticket=${encodeURIComponent(ticket)}${replaces}`, protocol) as SocketLike;
  },
  later: (fn, ms) => setTimeout(fn, ms),
  cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout> | undefined),
};

export const control = new Channel("control", "json", browser);
export const stream = new Channel("stream", "msgpack", browser);

// The command events stay followed for as long as the link lives. A page subscribing them anew reads its lists while the
// hub may not have taken the subscription yet: a change made in between would be neither read nor heard, and the list
// would stay stale until the next one.
control.subscribe("light:command", () => undefined);
