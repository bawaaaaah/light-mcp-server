import { wholeChannelOf } from "../../src/plugins/light/show/fader-channel.js";
import type { ZoomTarget } from "../../src/plugins/light/show/zoom-target.js";
import type { ChannelFader } from "./widgets/env";
import { cmd } from "./api";
import { gamepadInput, GAMEPAD_SIDES, steppedAxis, neutralInput, standardGamepad, type GamepadInput, type GamepadSide } from "./gamepad";
import { GAMEPAD_FACE_BUTTONS, overlapsZoom, type Assignments, type GamepadFader, type GamepadLayout } from "./gamepad-scenes";
import { createThrottledSender } from "./throttled-sender";
import { control } from "./ws";
import type { MotionHead } from "./hooks/useMotionHeads";

export type GamepadHead = MotionHead & { zoom?: ZoomTarget };
type SideState = { id: string; centered: boolean; input: GamepadInput; triggerPull: number; triggerValue: number; zoomFader?: string | null };

const MAX_PENDING_PRESSES = 8;

type GamepadStatus = "center" | "active" | "missing" | "stopped";

interface GamepadOptions {
  scope: string;
  layout: GamepadLayout;
  mayTrigger: boolean;
  requireFullNeutral: boolean;
  heads: GamepadHead[];
  faders: GamepadFader[];
  mayZoom: boolean;
  mayCreateFader: boolean;
  status: (status: GamepadStatus, error?: string) => void;
  assign: (assignments: Assignments) => void;
}

const emptyInput = { pan: 0, tilt: 0, trigger: 0, bumper: false };
const assigned = (id: string, bumper = false): SideState => ({ id, centered: false, input: { ...emptyInput, bumper }, triggerPull: 0, triggerValue: 0 });

export function startLiveGamepad(options: GamepadOptions): () => void {
  const lifetime = new AbortController();
  const scope = { showGeneration: options.scope, signal: lifetime.signal };
  const { layout } = options;
  const sides: [SideState, SideState] = [assigned(layout.assignments[0]), assigned(layout.assignments[1])];
  const mappedButtons = options.mayTrigger ? GAMEPAD_FACE_BUTTONS.filter(({ index }) => layout.looks[index]) : [];
  let pressed = new Set<number>();
  let buttonsCentered = false;
  let armed = !options.requireFullNeutral;
  const launches: string[] = [];
  const eligible = () => !lifetime.signal.aborted && !document.hidden && control.online;
  let frame = 0;
  let status: GamepadStatus | undefined;
  const report = (next: GamepadStatus) => {
    if (status === next) return;
    status = next;
    options.status(next);
  };
  const stop = () => {
    lifetime.abort();
    cancelAnimationFrame(frame);
    void sender.drop();
    window.removeEventListener("gamepaddisconnected", disconnect);
  };
  const disconnected = () => {
    stop();
    report("missing");
  };
  const pad = eligible() && typeof navigator.getGamepads === "function" ? Array.from(navigator.getGamepads()).find(standardGamepad) : undefined;
  if (!pad) {
    report("missing");
    return () => undefined;
  }
  const { id: padId, index: padIndex } = pad;
  const disconnect = (event: GamepadEvent) => {
    if (event.gamepad.index === padIndex) disconnected();
  };
  const valid = (side: GamepadSide, entry: SideState) => eligible() && sides[side] === entry && entry.centered;
  const setZoom = async (side: GamepadSide, entry: SideState, head: GamepadHead) => {
    if (!options.mayZoom || !head.zoom || entry.triggerValue === entry.input.trigger || entry.zoomFader === null) return;
    const { offset, opens } = head.zoom;
    if (entry.zoomFader === undefined) {
      const pull = entry.triggerPull;
      const faders = await cmd<ChannelFader[]>("fader.list", {}, scope);
      if (!valid(side, entry) || entry.triggerValue === entry.input.trigger) return;
      const existing = faders.find((f) => wholeChannelOf(f, head.id) === offset);
      entry.zoomFader = existing?.id;
      if (!existing && !options.mayCreateFader) {
        if (entry.triggerPull === pull) entry.zoomFader = null;
        return;
      }
    }
    const value = entry.input.trigger;
    const level = opens ? value / 255 : (255 - value) / 255;
    if (entry.zoomFader === undefined) {
      const fader = await cmd<{ id: string; created: boolean }>("fader.channel", { fixture: head.id, offset, level, zoom: head.zoom }, scope);
      entry.zoomFader = fader.id;
      if (fader.created) {
        entry.triggerValue = value;
        return;
      }
      if (!valid(side, entry) || entry.input.trigger !== value) return;
    }
    await cmd("fader.level", { id: entry.zoomFader, level, zoom: head.zoom }, scope);
    entry.triggerValue = value;
  };
  const moves = (entry: SideState) => entry.centered && entry.id && (entry.input.pan || entry.input.tilt);
  const needsTrigger = (side: GamepadSide, entry: SideState) => {
    if (!entry.centered || !options.mayZoom || entry.triggerValue === entry.input.trigger) return false;
    const trigger = layout.triggers[side];
    return trigger.kind === "fader" || (trigger.kind === "zoom" && entry.zoomFader !== null &&
      options.heads.some(({ id, zoom }) => id === entry.id && zoom));
  };

  const sender = createThrottledSender(async () => {
    const current: typeof sides = [...sides];
    const fixtures = GAMEPAD_SIDES.flatMap((side) => {
      const entry = current[side];
      return moves(entry) || (layout.triggers[side].kind === "zoom" && needsTrigger(side, entry)) ? [entry.id] : [];
    });
    if (!eligible()) return;
    try {
      const heads = fixtures.length ? await cmd<GamepadHead[]>("position.list", { fixtures }, scope) : [];
      for (const side of GAMEPAD_SIDES) {
        const entry = current[side];
        const head = heads.find(({ id }) => id === entry.id);
        if (!valid(side, entry)) continue;
        const { pan, tilt } = entry.input;
        if (head?.sent && head.motion?.lock !== "hard" && (pan || tilt)) {
          await cmd("position.set", {
            fixtures: [head.id],
            ...(pan ? { pan: steppedAxis(head.sent.pan, pan) } : {}),
            ...(tilt ? { tilt: steppedAxis(head.sent.tilt, tilt) } : {}),
          }, scope);
        }
        if (!valid(side, entry) || !needsTrigger(side, entry)) continue;
        const trigger = layout.triggers[side];
        if (trigger.kind === "zoom" && head) await setZoom(side, entry, head);
        if (trigger.kind === "fader") {
          const value = entry.input.trigger;
          await cmd("fader.level", { id: trigger.id, level: value / 255, patchedOnly: true }, scope);
          entry.triggerValue = value;
        }
      }
      const queued = launches.length;
      for (let sent = 0; sent < queued && eligible() && buttonsCentered; sent++) {
        const id = launches.shift();
        if (!id) break;
        await cmd("look.go", { id }, scope);
      }
    } catch (error) {
      if (!eligible()) return;
      stop();
      options.status("stopped", error instanceof Error ? error.message : String(error));
    }
  }, { now: () => performance.now(), setTimer: (fn, ms) => window.setTimeout(fn, ms), clearTimer: (timer) => window.clearTimeout(timer) });

  const cycle = (side: GamepadSide, entry: SideState) => {
    const otherSide = side === 0 ? 1 : 0;
    const otherTrigger = layout.triggers[otherSide];
    const otherFader = options.mayZoom && layout.triggers[side].kind === "zoom" && otherTrigger.kind === "fader"
      ? options.faders.find(({ id }) => id === otherTrigger.id)
      : undefined;
    const choices = options.heads.filter(({ id, zoom }) => id !== sides[otherSide].id && !overlapsZoom(zoom, otherFader));
    if (choices.length < 2) return;
    const next = choices[(choices.findIndex(({ id }) => id === entry.id) + 1) % choices.length]!;
    sides[side] = assigned(next.id, true);
    buttonsCentered = false;
    launches.length = 0;
    options.assign([sides[0].id, sides[1].id]);
  };
  const tick = () => {
    if (!eligible()) {
      stop();
      report("stopped");
      return;
    }
    const next = navigator.getGamepads()[padIndex] ?? null;
    if (!standardGamepad(next) || next.id !== padId) {
      disconnected();
      return;
    }
    const inputs = [gamepadInput(next, 0), gamepadInput(next, 1)] as const;
    const nextPressed = new Set<number>(mappedButtons.filter(({ index }) => next.buttons[index]?.pressed).map(({ index }) => index));
    const boundSide = (side: GamepadSide) => sides[side].id || layout.triggers[side].kind === "fader";
    armed ||= !nextPressed.size && GAMEPAD_SIDES.every((side) => !boundSide(side) || neutralInput(inputs[side]));
    if (!armed) {
      frame = requestAnimationFrame(tick);
      return;
    }
    for (const side of GAMEPAD_SIDES) {
      const entry = sides[side];
      if (!boundSide(side)) continue;
      const input = inputs[side];
      if (entry.centered && input.bumper && !entry.input.bumper) {
        cycle(side, entry);
      }
      // A level-only operator looks up a newly created fader on their next trigger pull.
      if (!input.trigger && entry.zoomFader === null) entry.zoomFader = undefined;
      if (input.trigger && !entry.input.trigger) entry.triggerPull++;
      entry.input = input;
      entry.centered ||= neutralInput(input);
    }
    const sidesCentered = GAMEPAD_SIDES.every((side) => !boundSide(side) || sides[side].centered);
    if (sidesCentered && buttonsCentered) for (const { index } of mappedButtons) {
      if (!nextPressed.has(index) || pressed.has(index)) continue;
      if (launches.length === MAX_PENDING_PRESSES) launches.shift();
      launches.push(layout.looks[index]);
    }
    pressed = nextPressed;
    buttonsCentered ||= sidesCentered && !pressed.size;
    report(sidesCentered && buttonsCentered ? "active" : "center");
    if (launches.length || GAMEPAD_SIDES.some((side) => moves(sides[side]) || needsTrigger(side, sides[side]))) sender.send(undefined);
    frame = requestAnimationFrame(tick);
  };
  window.addEventListener("gamepaddisconnected", disconnect);
  report("center");
  frame = requestAnimationFrame(tick);
  return stop;
}
