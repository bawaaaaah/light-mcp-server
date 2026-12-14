/**
 * Follows an incoming MIDI clock (24 PPQN) plus Start/Continue/Stop and Song Position Pointer.
 * Pure state machine: callers feed messages with their timestamp (ms), so it is fully testable and
 * the same code runs on every MIDI source.
 *
 * Tempo is a straight line fitted to the tick times of the last beat. Ticks are stamped when the
 * server handles them, not when they were sent: a busy event loop or a network packet delivers
 * several at once after a hole. So the fit is only taken while every tick sits on the line: a stall,
 * a lost tick or a tempo change keeps the last tempo until it has left the window (one beat).
 */
import type { MidiMessage } from "../midi/parse.js";

export const PPQN = 24;
const CLOCKS_PER_SIXTEENTH = PPQN / 4;
/** Fewer intervals than this tell nothing yet. */
const MIN_INTERVALS = PPQN / 2;
/** Never regular for this many ticks: a very jittery link, read over all of them. */
const LONG_WINDOW = 4 * PPQN;
/** The tempo that can be set or followed: outside, a reading is not a tempo. */
export const TEMPO_BOUNDS = { min: 20, max: 400 } as const;

/** Least squares over tick times: their mean interval, and how far the worst tick is from that line. */
function fit(times: readonly number[]): { intervalMs: number; worstMs: number } {
  const n = times.length;
  const middle = (n - 1) / 2;
  const mean = times.reduce((sum, t) => sum + t, 0) / n;
  const intervalMs = times.reduce((sum, t, i) => sum + (i - middle) * (t - mean), 0) / ((n * (n * n - 1)) / 12);
  const worstMs = times.reduce((worst, t, i) => Math.max(worst, Math.abs(t - mean - intervalMs * (i - middle))), 0);
  return { intervalMs, worstMs };
}

export interface MidiClockOptions {
  /** Number of tick intervals the tempo is read over. */
  window?: number;
  /** A tick further than this (ms) from the fitted line makes the window irregular. */
  toleranceMs?: number;
  /** No tick for this long (ms) means the clock is gone. */
  timeoutMs?: number;
}

export interface MidiClockState {
  running: boolean;
  /** Ticks are arriving (regardless of transport state). */
  receiving: boolean;
  bpm: number | null;
  /** Position in quarter-note beats since song start, from SPP + ticks. */
  beats: number;
  /** Beats of clock counted since creation, except after a Stop: never moved by SPP or Start. */
  played: number;
  /** Ticks arrive and no Stop was said: they are the beat count, Start heard or not. */
  following: boolean;
}

export class MidiClockFollower {
  private readonly window: number;
  private readonly toleranceMs: number;
  private readonly timeoutMs: number;
  private ticks: number[] = [];
  private irregular = 0;
  private bpm: number | null = null;
  private lastTick: number | null = null;
  private running = false;
  private stopped = false;
  private sixteenths = 0;
  private ticksSincePosition = 0;
  private ticksPlayed = 0;

  constructor(options: MidiClockOptions = {}) {
    this.window = options.window ?? PPQN;
    this.toleranceMs = options.toleranceMs ?? 10;
    this.timeoutMs = options.timeoutMs ?? 500;
  }

  handle(msg: MidiMessage, nowMs: number): void {
    switch (msg.type) {
      case "clock":
        this.tick(nowMs);
        return;
      case "start":
        this.running = true;
        this.stopped = false;
        this.sixteenths = 0;
        this.ticksSincePosition = 0;
        return;
      case "continue":
        this.running = true;
        this.stopped = false;
        return;
      case "stop":
        this.running = false;
        this.stopped = true;
        return;
      case "songposition":
        this.sixteenths = msg.sixteenths;
        this.ticksSincePosition = 0;
        return;
      default:
        return;
    }
  }

  private tick(nowMs: number): void {
    this.measure(nowMs);
    this.lastTick = nowMs;
    if (!this.stopped) this.ticksPlayed += 1;
    if (this.running) {
      this.ticksSincePosition += 1;
      if (this.ticksSincePosition >= CLOCKS_PER_SIXTEENTH) {
        this.sixteenths += Math.floor(this.ticksSincePosition / CLOCKS_PER_SIXTEENTH);
        this.ticksSincePosition %= CLOCKS_PER_SIXTEENTH;
      }
    }
  }

  private measure(nowMs: number): void {
    if (this.lastTick !== null && nowMs - this.lastTick > this.timeoutMs) {
      // the clock stopped: what came before says nothing of the tempo to come
      this.ticks = [];
      this.irregular = 0;
      this.bpm = null;
    }
    this.ticks.push(nowMs);
    if (this.ticks.length > Math.max(this.window, LONG_WINDOW) + 1) this.ticks.shift();
    if (this.ticks.length <= MIN_INTERVALS) return;
    const recent = fit(this.ticks.slice(-this.window - 1));
    const regular = recent.worstMs <= this.toleranceMs;
    this.irregular = regular ? 0 : this.irregular + 1;
    if (!regular && this.irregular <= LONG_WINDOW) return;
    const bpm = 60000 / ((regular ? recent : fit(this.ticks)).intervalMs * PPQN);
    if (bpm >= TEMPO_BOUNDS.min && bpm <= TEMPO_BOUNDS.max) this.bpm = bpm;
  }

  state(nowMs: number): MidiClockState {
    const receiving = this.lastTick !== null && nowMs - this.lastTick <= this.timeoutMs;
    return {
      running: this.running && receiving,
      receiving,
      bpm: receiving ? this.bpm : null,
      beats: this.sixteenths / 4 + this.ticksSincePosition / PPQN,
      played: this.ticksPlayed / PPQN,
      following: receiving && !this.stopped,
    };
  }
}
