/**
 * QLC+ workspace (.qxw) import → neutral model: fixtures, functions (scenes, sequences, chasers,
 * collections, matrices), Virtual Console widgets with their MIDI inputs, solo frames (exclusive
 * groups) and speed dials. Pure: takes the XML text.
 *
 * QLC+ MIDI input channel numbering (plugins/midi/src/common/midiprotocol.h, QLC+ 4.14):
 *   CC n → n, Note n → 128+n, poly aftertouch → 256+n, program change → 384+n,
 *   channel aftertouch 512, pitch wheel 513, MIDI beat clock: playback 529, beat 530, stop 531;
 *   + 4096 × (MIDI channel − 1) when the plugin listens to all channels.
 */
import { XMLParser } from "fast-xml-parser";
import { say } from "../../../core/lang.js";

export interface QxwFixture {
  id: number;
  name: string;
  manufacturer: string;
  model: string;
  mode: string;
  universe: number;
  address: number; // 0-based
  channels: number;
}

export interface QxwStep {
  fadeIn: number;
  hold: number;
  fadeOut: number;
  /** fixtureId → (channel offset → value) */
  values: Map<number, Map<number, number>>;
  functionId?: number; // chaser steps
}

export interface QxwFunction {
  id: number;
  type: string;
  name: string;
  path: string;
  speed: { fadeIn: number; fadeOut: number; duration: number };
  runOrder?: string;
  direction?: string;
  speedModes?: { fadeIn: string; fadeOut: string; duration: string };
  boundScene?: number;
  steps: QxwStep[];
  /** Scene channel values: fixtureId → (channel → value) */
  values: Map<number, Map<number, number>>;
  /** Collection members */
  members: number[];
  /** EFX (moving-head movement), as QLC+ saves it (efx.cpp). */
  efx?: QxwEfx;
  /** RGB matrix (rgbmatrix.cpp): algorithm, colours, fixture group, script properties. */
  matrix?: QxwMatrix;
}

export interface QxwMatrix {
  /** "Plain", or the script name (« Stripes », « Plasma »…) */
  algorithm: string;
  /** start and end colours, 0xRRGGBB (undefined when not set) */
  colors: (number | undefined)[];
  fixtureGroup: number;
  properties: Record<string, string>;
}

/** A QLC+ fixture group: the grid an RGB matrix plays on. */
export interface QxwFixtureGroup {
  id: number;
  name: string;
  width: number;
  height: number;
  heads: { x: number; y: number; fixture: number; head: number }[];
}

export interface QxwEfx {
  algorithm: string;
  /** 0..127, half-amplitude on the 0..255 pan/tilt range */
  width: number;
  height: number;
  rotation: number;
  /** Parallel | Serial | Asymmetric */
  propagation: string;
  /** centre, 0..255 */
  xOffset: number;
  yOffset: number;
  /** mode: 0 position, 1 dimmer, 2 RGB */
  fixtures: { id: number; head: number; mode: number; direction?: string }[];
}

export type MidiBinding =
  | { kind: "note"; channel: number; note: number }
  | { kind: "cc"; channel: number; controller: number }
  | { kind: "programchange"; channel: number; program: number }
  | { kind: "polyaftertouch"; channel: number; note: number }
  | { kind: "clock"; what: "playback" | "beat" | "stop" }
  | { kind: "other"; raw: number };

export interface QxwWidget {
  kind: "button" | "slider" | "speeddial" | "cuelist" | "label" | "xypad" | "other";
  id: number;
  caption: string;
  /** Solo frame that makes this widget exclusive with its siblings. */
  soloFrame?: number;
  frames: string[]; // captions of enclosing frames
  /** Identity of the enclosing frame (path of frame ids): a Submaster doses the widgets of its frame. */
  frameKey: string;
  functionId?: number;
  action?: string;
  input?: { universe: number; channel: number; midi: MidiBinding };
  sliderMode?: string;
  levelChannels?: { fixture: number; channel: number }[];
  /** A level slider's low and high limits (DMX values its travel covers). */
  levelLimits?: { low: number; high: number };
  speedDialFunctions?: { id: number; fadeIn: number; fadeOut: number; duration: number }[];
}

export interface QxwWorkspace {
  qlcVersion: string;
  fixtures: QxwFixture[];
  functions: Map<number, QxwFunction>;
  widgets: QxwWidget[];
  soloFrames: { id: number; caption: string; members: number[] }[];
  fixtureGroups: QxwFixtureGroup[];
}

const ARRAYS = new Set(["Fixture", "Function", "Step", "FixtureVal", "Universe", "Frame", "SoloFrame", "Button", "Slider", "SpeedDial", "CueList", "Label", "XYPad", "Channel", "Input"]);
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  parseTagValue: false,
  isArray: (name) => ARRAYS.has(name),
});

type Node = Record<string, unknown>;
/** A scalar read as text; anything else (a missing value, a nested node) is "". */
const str = (v: unknown): string => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : "");
const txt = (v: unknown): string => (typeof v === "object" && v !== null ? str((v as Node)["#text"]) : str(v)).trim();
const num = (v: unknown, d = 0): number => {
  const n = Number(txt(v));
  return Number.isFinite(n) ? n : d;
};

export function decodeMidiInput(channel: number): MidiBinding {
  const midiChannel = (channel >> 12) + 1;
  const c = channel & 0x0fff;
  if (c === 529) return { kind: "clock", what: "playback" };
  if (c === 530) return { kind: "clock", what: "beat" };
  if (c === 531) return { kind: "clock", what: "stop" };
  if (c < 128) return { kind: "cc", channel: midiChannel, controller: c };
  if (c < 256) return { kind: "note", channel: midiChannel, note: c - 128 };
  if (c < 384) return { kind: "polyaftertouch", channel: midiChannel, note: c - 256 };
  if (c < 512) return { kind: "programchange", channel: midiChannel, program: c - 384 };
  return { kind: "other", raw: channel };
}

/** "0:7,103,8,9:1:7,255" → fixture → channel → value */
export function parseStepValues(raw: string): Map<number, Map<number, number>> {
  const out = new Map<number, Map<number, number>>();
  const parts = raw.trim().split(":");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const fixture = Number(parts[i]);
    const nums = parts[i + 1]!.split(",").filter(Boolean).map(Number);
    const map = new Map<number, number>();
    for (let k = 0; k + 1 < nums.length; k += 2) map.set(nums[k]!, nums[k + 1]!);
    out.set(fixture, map);
  }
  return out;
}

function parseFunction(f: Node): QxwFunction {
  const speed = (f.Speed as Node | undefined) ?? {};
  const sm = f.SpeedModes as Node | undefined;
  const fn: QxwFunction = {
    id: num(f["@_ID"]),
    type: String(f["@_Type"]),
    name: str(f["@_Name"]),
    path: str(f["@_Path"]),
    speed: { fadeIn: num(speed["@_FadeIn"]), fadeOut: num(speed["@_FadeOut"]), duration: num(speed["@_Duration"]) },
    runOrder: f.RunOrder !== undefined ? txt(f.RunOrder) : undefined,
    direction: f.Direction !== undefined ? txt(f.Direction) : undefined,
    speedModes: sm ? { fadeIn: String(sm["@_FadeIn"]), fadeOut: String(sm["@_FadeOut"]), duration: String(sm["@_Duration"]) } : undefined,
    boundScene: f["@_BoundScene"] !== undefined ? num(f["@_BoundScene"]) : undefined,
    steps: [],
    values: new Map(),
    members: [],
  };
  for (const s of (f.Step as Node[] | undefined) ?? []) {
    const body = txt(s);
    const isChaserStep = fn.type === "Chaser" || (!body.includes(":") && /^\d+$/.test(body));
    fn.steps.push({
      fadeIn: num(s["@_FadeIn"]),
      hold: num(s["@_Hold"]),
      fadeOut: num(s["@_FadeOut"]),
      values: isChaserStep ? new Map<number, Map<number, number>>() : parseStepValues(body),
      functionId: isChaserStep ? Number(body) : undefined,
    });
  }
  for (const fv of (f.FixtureVal as Node[] | undefined) ?? []) {
    const nums = txt(fv).split(",").filter(Boolean).map(Number);
    const map = new Map<number, number>();
    for (let k = 0; k + 1 < nums.length; k += 2) map.set(nums[k]!, nums[k + 1]!);
    fn.values.set(num(fv["@_ID"]), map);
  }
  if (fn.type === "EFX") {
    const axes = ([] as Node[]).concat((f.Axis as Node | Node[] | undefined) ?? []);
    const axis = (name: string) => axes.find((a) => String(a["@_Name"]) === name);
    fn.efx = {
      algorithm: txt(f.Algorithm) || "Circle",
      width: f.Width !== undefined ? num(f.Width) : 127,
      height: f.Height !== undefined ? num(f.Height) : 127,
      rotation: num(f.Rotation),
      propagation: txt(f.PropagationMode) || "Parallel",
      xOffset: axis("X")?.Offset !== undefined ? num(axis("X")!.Offset) : 127,
      yOffset: axis("Y")?.Offset !== undefined ? num(axis("Y")!.Offset) : 127,
      fixtures: ((f.Fixture as Node[] | undefined) ?? []).map((x) => ({ id: num(x.ID), head: num(x.Head), mode: num(x.Mode), direction: x.Direction !== undefined ? txt(x.Direction) : undefined })),
    };
  }
  if (fn.type === "RGBMatrix") {
    const alg = f.Algorithm as Node | string | undefined;
    const type = typeof alg === "object" ? str(alg["@_Type"]) : "";
    const colors: (number | undefined)[] = [];
    for (const c of list(f.Color)) colors[num(c["@_Index"])] = Number(txt(c)) & 0xffffff;
    fn.matrix = {
      algorithm: type === "Script" ? txt(alg) : type || txt(alg) || "Plain",
      colors,
      fixtureGroup: num(f.FixtureGroup),
      properties: Object.fromEntries(list(f.Property).map((p) => [String(p["@_Name"]), String(p["@_Value"])])),
    };
  }
  const fns = f.Function;
  if (fn.type === "Collection" && fns) fn.members = (Array.isArray(fns) ? fns : [fns]).map((x) => num(x));
  return fn;
}

/** A child that may appear once or many times, as an array. */
const list = (v: unknown): Node[] => (v === undefined ? [] : ([] as Node[]).concat(v as Node | Node[]));

function inputOf(w: Node): QxwWidget["input"] {
  const inputs = w.Input as Node[] | undefined;
  const input = inputs?.[0];
  if (!input) return undefined;
  const channel = num(input["@_Channel"]);
  return { universe: num(input["@_Universe"]), channel, midi: decodeMidiInput(channel) };
}

function walkVc(node: Node, frames: string[], solo: number | undefined, out: QxwWidget[], soloFrames: QxwWorkspace["soloFrames"], frameKey = ""): void {
  for (const b of (node.Button as Node[] | undefined) ?? []) {
    const fnRaw = b.Function as Node | Node[] | undefined;
    const fn = Array.isArray(fnRaw) ? fnRaw[0] : fnRaw;
    out.push({ kind: "button", id: num(b["@_ID"]), caption: str(b["@_Caption"]), soloFrame: solo, frames, frameKey, functionId: fn ? num(fn["@_ID"]) : undefined, action: txt(b.Action), input: inputOf(b) });
  }
  for (const s of (node.Slider as Node[] | undefined) ?? []) {
    const level = s.Level as Node | undefined;
    const chans = ((level?.Channel as unknown[]) ?? []).map((c) => ({ fixture: num((c as Node)["@_Fixture"]), channel: num(c) }));
    // Playback sliders play a function at their level (4294967295 = none)
    const playedRaw = (s.Playback as Node | undefined)?.Function;
    const played: unknown = Array.isArray(playedRaw) ? (playedRaw as unknown[])[0] : playedRaw;
    const playedId = played !== undefined && txt(played) !== "" ? Number(txt(played)) : undefined;
    const limit = (k: string, fallback: number) => (level?.[k] === undefined ? fallback : Math.max(0, Math.min(255, num(level[k]))));
    const levelLimits = { low: limit("@_LowLimit", 0), high: limit("@_HighLimit", 255) };
    out.push({ kind: "slider", id: num(s["@_ID"]), caption: str(s["@_Caption"]), soloFrame: solo, frames, frameKey, sliderMode: txt(s.SliderMode), input: inputOf(s), levelChannels: chans, levelLimits, functionId: playedId !== undefined && playedId !== 4294967295 ? playedId : undefined });
  }
  for (const d of (node.SpeedDial as Node[] | undefined) ?? []) {
    const fns = d.Function;
    const dialFunctions = (Array.isArray(fns) ? fns : fns ? [fns] : []) as Node[];
    const tap = d.Tap as Node | undefined;
    out.push({
      kind: "speeddial",
      id: num(d["@_ID"]),
      caption: str(d["@_Caption"]),
      frames,
      frameKey,
      input: tap ? inputOf(tap) : undefined,
      speedDialFunctions: dialFunctions.map((f) => ({ id: num(f), fadeIn: num(f["@_FadeIn"]), fadeOut: num(f["@_FadeOut"]), duration: num(f["@_Duration"]) })),
    });
  }
  for (const c of (node.CueList as Node[] | undefined) ?? []) out.push({ kind: "cuelist", id: num(c["@_ID"]), caption: str(c["@_Caption"]), frames, frameKey, input: inputOf(c) });
  for (const f of (node.Frame as Node[] | undefined) ?? []) walkVc(f, [...frames, str(f["@_Caption"])], solo, out, soloFrames, `${frameKey}/${str(f["@_ID"] ?? f["@_Caption"])}`);
  for (const f of (node.SoloFrame as Node[] | undefined) ?? []) {
    const id = num(f["@_ID"]);
    const before = out.length;
    walkVc(f, [...frames, str(f["@_Caption"])], id, out, soloFrames, `${frameKey}/${id}`);
    soloFrames.push({ id, caption: str(f["@_Caption"]), members: out.slice(before).filter((w) => w.kind === "button" && w.soloFrame === id).map((w) => w.id) });
  }
}

export function parseQxw(xml: string): QxwWorkspace {
  const ws = (parser.parse(xml) as { Workspace?: Node }).Workspace;
  if (!ws) throw new Error(say("Ce fichier n’est pas un espace de travail QLC+ (.qxw).", "This file is not a QLC+ workspace (.qxw)."));
  const engine = ws.Engine as Node;
  const fixtures: QxwFixture[] = ((engine.Fixture as Node[]) ?? []).map((f) => ({
    id: num(f.ID),
    name: txt(f.Name),
    manufacturer: txt(f.Manufacturer),
    model: txt(f.Model),
    mode: txt(f.Mode),
    universe: num(f.Universe),
    address: num(f.Address),
    channels: num(f.Channels),
  }));
  const functions = new Map<number, QxwFunction>();
  for (const f of (engine.Function as Node[]) ?? []) {
    const fn = parseFunction(f);
    functions.set(fn.id, fn);
  }
  const widgets: QxwWidget[] = [];
  const soloFrames: QxwWorkspace["soloFrames"] = [];
  const vc = ws.VirtualConsole as Node | undefined;
  if (vc) for (const frame of (vc.Frame as Node[] | undefined) ?? []) walkVc(frame, [], undefined, widgets, soloFrames);
  const fixtureGroups: QxwFixtureGroup[] = list(engine.FixtureGroup).map((g) => {
    const size = g.Size as Node | undefined;
    return {
      id: num(g["@_ID"]),
      name: txt(g.Name),
      width: num(size?.["@_X"]),
      height: num(size?.["@_Y"]),
      heads: list(g.Head).map((h) => ({ x: num(h["@_X"]), y: num(h["@_Y"]), fixture: num(h["@_Fixture"]), head: num(txt(h)) })),
    };
  });
  return { qlcVersion: txt((ws.Creator as Node | undefined)?.Version), fixtures, functions, widgets, soloFrames, fixtureGroups };
}
