/**
 * Song, setlist and timeline-follow commands, plus the cue sheet and Live Set exports.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { CommandError, type CommandContext, type CommandRegistry } from "./registry.js";
import type { Collection } from "../data/store.js";
import { slugify } from "../data/store.js";
import type { ShowRuntime } from "../show/runtime.js";
import type { Mapping } from "../midi/mapping.js";
import type { TempoClock } from "../timing/tempo.js";
import { cuesBetween, cueSheet, placeSections, sectionAt, sectionProgram, SetlistSchema, songEnd, SongSchema, type Section, type Setlist, type Song } from "../songs/songs.js";
import { songBoard } from "../songs/board.js";
import { writeMidiFile, type MidiFileEvent } from "../ableton/midi-file.js";
import { displayHex } from "../engine/display.js";
import { readAls, setLocators, setTempoSteps, setTrackClips, writeAls, type ClipSpec } from "../ableton/live-set.js";
import { say } from "../../../core/lang.js";
import { INTENTION_REFS_HELP, type AmbiguousRef } from "../knowledge/intentions.js";

export interface SongState {
  setlist?: string;
  song?: string;
  section?: string;
  follow: boolean;
  /** Internal transport (no MIDI clock): the song runs on the engine tempo from `offset` beats. */
  transport?: { playing: boolean; startBeats: number; offset: number };
  /** Song position in beats (MIDI clock or transport), while one of them runs. */
  position?: number;
}

export interface SongServices {
  runtime: ShowRuntime;
  songs: Collection<Song>;
  setlists: Collection<Setlist>;
  tempo: TempoClock;
  mappings: () => Mapping[];
  dataRoot: string;
  state: SongState;
  publish: (state: SongState) => void;
  /** Saves what is playing for a resume after a restart (the plugin's saveLive): called when the stage setlist is left. */
  persist: () => void;
  /** Runs a timeline action through the command layer (origin "timeline"). */
  run?: (command: string, args: Record<string, unknown>) => Promise<unknown>;
  /** What the words of a song's mood are shown as (T15b): the labels of the intentions they name, else the words (read once per call). */
  intentionLabels?: () => (mood: readonly string[]) => string[];
  /** The words of a mood several intentions answer to (T15b): warned of by song.put. */
  ambiguousMood?: (mood: string[]) => AmbiguousRef[];
  /** A song's mood as stored (T15b): words written by name become the id one intention only answers to. */
  migrateMood?: (mood: string[]) => string[];
  /** Last position seen, to fire the cues passed since (internal). */
  lastPosition?: { song: string; at: number };
}

/** Note that triggers a look, from the mappings (for cue sheets and the Live Set). */
export function noteForLook(mappings: Mapping[], lookId: string): { channel: number; note: number } | undefined {
  const m = mappings.find((x) => x.input.type === "note" && x.on.command === "look.go" && x.on.args.id === lookId);
  return m ? { channel: m.input.channel, note: m.input.number } : undefined;
}

/** Activates the rule program a section asks for (unknown program: ignored, reported by the lint). */
function applySectionProgram(s: SongServices, section: Section): void {
  const p = sectionProgram(section);
  if (!p) return;
  try {
    s.runtime.selectProgram(p);
  } catch {
    /* unknown program */
  }
}

export function registerSongCommands(reg: CommandRegistry, s: SongServices): void {
  const id = z.object({ id: z.string() });
  const song = (songId?: string) => {
    const sid = songId ?? s.state.song;
    const found = sid ? s.songs.get(sid) : undefined;
    if (!found) throw new Error(sid ? say(`chant inconnu : ${sid}`, `unknown song: ${sid}`) : say("aucun chant sélectionné", "no song selected"));
    return found;
  };
  /** Keep the caller when a section launches a look and its children. */
  const goSection = (sg: Song, sectionId: string, caller: CommandContext) => {
    const sec = sg.sections.find((x) => x.id === sectionId);
    if (!sec) throw new Error(say(`section inconnue : ${sectionId}`, `unknown section: ${sectionId}`));
    if (sec.look) s.runtime.go(sec.look, { origin: caller.origin, role: caller.role });
    applySectionProgram(s, sec);
    s.state.song = sg.id;
    s.state.section = sec.id;
    s.publish({ ...s.state });
    return { song: sg.id, section: sec.id, look: sec.look };
  };

  /** A song's mood as people read it (T15b): the intentions' labels. */
  const labeller = () => s.intentionLabels?.() ?? ((mood: readonly string[]) => [...mood]);
  /** A song as an export shows it: its mood by the intentions' labels (cue sheet, board). */
  const shownWith = (label: (mood: readonly string[]) => string[]) => (sg: Song): Song => ({ ...sg, mood: label(sg.mood) });
  const shown = (sg: Song): Song => shownWith(labeller())(sg);
  reg.register({
    name: "song.list",
    title: "Chants",
    titleEn: "Songs",
    description: "Songs of the show with their sections (look, cue, idea, position in bars). mood holds intentions by id (or a word); moodLabels says them as people read them (two of one label each with where it lives: “Joie (shipped)”).",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["design", "live"],
    schema: z.object({}),
    run: () => {
      const label = labeller();
      return s.songs.list().map((sg) => ({ ...sg, moodLabels: label(sg.mood) }));
    },
  });
  reg.register({
    name: "song.put",
    title: "Chant",
    titleEn: "Song",
    hints: "DI",
    changes: ["songs"],
    description: "Creates or updates a song: title, key, BPM, mood (intentions: their id as knowledge.get gives it, or a name: a name one intention only answers to is stored as its id, an unknown word stays a word; guard rail), palette, sections (name, look, cue « repère », idea, bars, optional atBar), timeline actions (cues: any non-song command with its args, at a 0-based bar and beat, fired in playback), start position in the DAW (startBeat). A name several intentions answer to stays a name and is returned in ambiguous (the one it goes to, the candidates). " + INTENTION_REFS_HELP,
    right: "show:write",
    profiles: ["design"],
    schema: z.object({ song: SongSchema }),
    run: ({ song: given }) => {
      const sg = s.migrateMood ? { ...given, mood: s.migrateMood(given.mood) } : given;
      for (const sec of sg.sections) {
        if (sec.look && !s.runtime.looks.get(sec.look)) throw new Error(say(`section ${sec.id} : look inconnu ${sec.look}`, `section ${sec.id}: unknown look ${sec.look}`));
        if (sec.program && !s.runtime.programs.get(sec.program)) throw new Error(say(`section ${sec.id} : programme inconnu ${sec.program}`, `section ${sec.id}: unknown program ${sec.program}`));
      }
      for (const c of sg.cues) {
        const def = reg.get(c.command);
        if (!def) throw new Error(say(`action ${c.id} : commande inconnue ${c.command}`, `cue ${c.id}: unknown command ${c.command}`));
        if (/^song\.|^setlist\./.test(c.command)) throw new Error(say(`action ${c.id} : une action de chant ne peut pas piloter les chants (${c.command})`, `cue ${c.id}: a song cue cannot drive songs (${c.command})`));
        const parsed = def.schema.safeParse(c.args);
        if (!parsed.success) throw new Error(say(`action ${c.id} (${c.command}) : ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join(", ")}`, `cue ${c.id} (${c.command}): ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join(", ")}`));
      }
      const saved = s.songs.put(sg);
      // a name several intentions answer to stays a name (T15b): said, with which one it goes to
      const ambiguous = s.ambiguousMood?.(saved.mood) ?? [];
      return ambiguous.length ? { ...saved, ambiguous } : saved;
    },
  });
  reg.register({ name: "song.delete", title: "Supprimer un chant", titleEn: "Delete a song", hints: "DI", changes: ["songs"], description: "Deletes a song.", right: "show:write", profiles: ["design"], schema: id, run: ({ id: i }) => ({ deleted: s.songs.delete(i) }) });
  reg.register({
    name: "song.select",
    title: "Sélectionner un chant",
    titleEn: "Select a song",
    hints: "I",
    changes: ["playback", "rules"],
    description: "Makes a song current (sets the manual tempo to its BPM unless the tempo follows the MIDI clock) and starts its first section.",
    right: "commands:trigger",
    profiles: ["live"],
    schema: z.object({ id: z.string(), start: z.boolean().default(true) }),
    run: ({ id: i, start }, ctx) => {
      const sg = song(i);
      s.state.song = sg.id;
      s.state.section = undefined;
      s.state.transport = undefined;
      if (s.tempo.state().source !== "midi") s.tempo.setBpm(sg.bpm);
      if (start && sg.sections[0]) return goSection(sg, sg.sections[0].id, ctx);
      s.publish({ ...s.state });
      return { song: sg.id };
    },
  });
  reg.register({
    name: "song.play",
    title: "Lecture du chant",
    titleEn: "Play the song",
    hints: "",
    changes: ["playback", "rules"],
    description:
      "Internal transport, for playing without a DAW: the song runs on the engine tempo (its BPM unless the tempo follows the MIDI clock) from a section or a bar, sections start by themselves and timeline actions fire. Stops at the end of the song. A running MIDI clock (DAW playing) always takes precedence.",
    right: "commands:trigger",
    profiles: ["live"],
    schema: z.object({ song: z.string().optional(), section: z.string().optional(), bar: z.number().min(0).optional() }),
    run: ({ song: sid, section, bar }) => {
      const sg = song(sid);
      if (s.tempo.state().source !== "midi") s.tempo.setBpm(sg.bpm);
      const placed = placeSections(sg);
      const offset = section !== undefined ? placed.find((p) => p.section.id === section)?.startBeat : bar !== undefined ? bar * sg.beatsPerBar : 0;
      if (offset === undefined) throw new Error(say(`section inconnue : ${section}`, `unknown section: ${section}`));
      s.state.song = sg.id;
      s.state.section = undefined;
      s.state.transport = { playing: true, startBeats: s.tempo.state().beats, offset };
      s.lastPosition = { song: sg.id, at: offset - 1e-9 }; // an action placed exactly at the start fires
      followPosition(s);
      return { song: sg.id, fromBeat: offset, section: s.state.section };
    },
  });
  reg.register({
    name: "song.stop",
    title: "Arrêter la lecture",
    titleEn: "Stop playback",
    hints: "I",
    changes: ["playback"],
    description: "Stops the internal transport (the looks keep playing).",
    right: "commands:trigger",
    profiles: ["live"],
    schema: z.object({}),
    run: () => {
      const was = Boolean(s.state.transport?.playing);
      s.state.transport = undefined;
      s.state.position = undefined;
      s.publish({ ...s.state });
      return { stopped: was };
    },
  });
  reg.register({
    name: "export.mid",
    title: "Fichier MIDI d'un chant",
    titleEn: "Song MIDI file",
    hints: "I",
    changes: [],
    description:
      "Standard MIDI file of a song (96 ticks per beat, its tempo and metre): at each section, the trigger note of its look (from the MIDI mappings, 1/16 long) and the Program Change of its rule program. Drop it on a MIDI track. Note: Live most likely ignores Program Changes inside imported MIDI files (to check on the Mac) — the program clips (export.ableton.programs) carry them reliably. Writes data/exports/<song>.mid.",
    right: "show:write",
    profiles: ["setup", "design"],
    schema: z.object({ song: z.string().optional(), inline: z.boolean().default(false) }),
    run: ({ song: sid, inline }) => {
      const sg = song(sid);
      const ppq = 96;
      const events: MidiFileEvent[] = [];
      const missing: string[] = [];
      for (const p of placeSections(sg)) {
        const tick = Math.round(p.startBeat * ppq);
        const program = p.section.program ? s.runtime.programs.get(p.section.program) : undefined;
        if (program?.programChange !== undefined) events.push({ tick, bytes: [0xc0 | (program.channel - 1), program.programChange] });
        else if (p.section.program) missing.push(`${p.section.name} : programme sans Program Change`);
        if (!p.section.look) continue;
        const n = noteForLook(s.mappings(), p.section.look);
        if (!n) {
          missing.push(`${p.section.name} : aucune note ne lance « ${p.section.look} »`);
          continue;
        }
        events.push({ tick, bytes: [0x90 | (n.channel - 1), n.note, 100] }, { tick: tick + ppq / 4, bytes: [0x80 | (n.channel - 1), n.note, 64] });
      }
      const bytes = writeMidiFile({ name: sg.title, bpm: sg.bpm, beatsPerBar: sg.beatsPerBar, ppq, events, endTick: Math.round(songEnd(sg) * ppq) });
      const outDir = path.join(s.dataRoot, "exports");
      mkdirSync(outDir, { recursive: true });
      const file = path.join(outDir, `${slugify(sg.title)}.mid`);
      writeFileSync(file, bytes);
      // name: what a download saves it under, the song's own title (file is the slug kept in data/exports)
      return { file: path.relative(s.dataRoot, file), name: `${sg.title}.mid`, events: events.length, missing, ...(inline ? { base64: Buffer.from(bytes).toString("base64") } : {}) };
    },
  });
  reg.register({
    name: "export.board",
    title: "Planche d'un chant",
    titleEn: "Song board",
    description: "Storyboard of a song as SVG: one band per section (height by length), the first steps of its look in colour on the canvas, cadence, cue and timeline actions. Printable.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["design"],
    schema: z.object({ song: z.string().optional() }),
    run: ({ song: sid }) =>
      songBoard(shown(song(sid)), (lookId) => {
        const look = s.runtime.looks.get(lookId);
        if (!look) return undefined;
        let steps: (string | null)[][] = [];
        try {
          steps = s.runtime.shownStepsOf(look).map((st) => st.map((c) => (c ? displayHex(c) : null)));
        } catch {
          steps = [];
        }
        const e = look.timing.every;
        const cadence = `${"beats" in e ? `${e.beats} ${say("t", "beats")}` : `${e.seconds} s`} ${say("par pas", "per step")} · ${look.timing.attack < 0.2 ? say("claque", "snap") : look.timing.attack > 0.8 ? say("respire", "breathe") : say(`attaque ${Math.round(look.timing.attack * 100)} %`, `attack ${Math.round(look.timing.attack * 100)}%`)} · ${look.technique.kind}`;
        return { name: look.name, steps, cadence };
      }),
  });
  reg.register({ name: "song.section.go", title: "Lancer une section", titleEn: "Launch a section", hints: "I", changes: ["playback", "rules"], description: "Starts a section of a song (its look; exclusive groups release the previous one).", right: "commands:trigger", profiles: ["live"], schema: z.object({ song: z.string().optional(), section: z.string() }), run: ({ song: sid, section }, ctx) => goSection(song(sid), section, ctx) });
  const step = (dir: 1 | -1) => (_args: unknown, ctx: CommandContext) => {
    const sg = song();
    const i = sg.sections.findIndex((x) => x.id === s.state.section);
    const next = sg.sections[Math.max(0, Math.min(sg.sections.length - 1, i + dir))];
    if (!next) throw new Error(say("chant sans section", "song without sections"));
    return goSection(sg, next.id, ctx);
  };
  reg.register({ name: "song.next", title: "Section suivante", titleEn: "Next section", hints: "", changes: ["playback", "rules"], description: "Next section of the current song.", right: "commands:trigger", profiles: ["live"], schema: z.object({}), run: step(1) });
  reg.register({ name: "song.prev", title: "Section précédente", titleEn: "Previous section", hints: "", changes: ["playback", "rules"], description: "Previous section of the current song.", right: "commands:trigger", profiles: ["live"], schema: z.object({}), run: step(-1) });
  reg.register({ name: "song.state", title: "Chant courant", titleEn: "Current song", description: "Current setlist, song and section, and whether the position follows the MIDI clock.", right: "dashboards:view", readOnly: true, profiles: ["live"], schema: z.object({}), run: () => ({ ...s.state }) });
  reg.register({
    name: "song.follow",
    title: "Suivre la position MIDI",
    titleEn: "Follow the MIDI position",
    hints: "I",
    changes: ["playback"],
    description: "When on, the section under the MIDI clock position (SPP from the DAW) is started automatically, so a scrub in the middle of a section re-establishes the right look.",
    right: "commands:trigger",
    profiles: ["live"],
    schema: z.object({ on: z.boolean() }),
    run: ({ on }) => {
      s.state.follow = on;
      s.publish({ ...s.state });
      return { follow: on };
    },
  });

  reg.register({ name: "setlist.list", title: "Setlists", titleEn: "Setlists", description: "Setlists of the show.", right: "dashboards:view", readOnly: true, profiles: ["design", "live"], schema: z.object({}), run: () => s.setlists.list() });
  reg.register({ name: "setlist.put", title: "Setlist", titleEn: "Setlist", hints: "DI", changes: ["songs"], description: "Creates or updates a setlist (ordered song ids). mustExist: true makes it an update only: refused (detail.gone) when no setlist has that id any more, so an editor open on a setlist another client deleted cannot bring it back.", right: "show:write", profiles: ["design"], schema: z.object({ setlist: SetlistSchema, mustExist: z.boolean().optional() }), run: ({ setlist, mustExist }) => {
    if (mustExist && !s.setlists.get(setlist.id)) throw new CommandError("failed", say(`setlist inconnue : ${setlist.id}`, `unknown setlist: ${setlist.id}`), { gone: true });
    return s.setlists.put(setlist);
  } });
  reg.register({
    name: "setlist.delete",
    title: "Supprimer une setlist",
    titleEn: "Delete a setlist",
    hints: "DI",
    changes: ["songs", "playback"],
    description: "Deletes a setlist (its songs stay); the last copy stays in the history (history.deleted, history.restore with collection setlists). Deleting the setlist on the stage goes back to no setlist on the stage: the current song stays as it is.",
    right: "show:write",
    profiles: ["design"],
    schema: id,
    run: ({ id: i }) => {
      const deleted = s.setlists.delete(i);
      if (deleted && s.state.setlist === i) {
        delete s.state.setlist;
        s.publish({ ...s.state });
        s.persist();
      }
      return { deleted };
    },
  });
  const setlistStep = (dir: 1 | -1) => () => {
    const sl = s.state.setlist ? s.setlists.get(s.state.setlist) : undefined;
    if (!sl) throw new Error(say("aucune setlist sélectionnée", "no setlist selected"));
    const i = sl.songs.indexOf(s.state.song ?? "");
    const next = sl.songs[Math.max(0, Math.min(sl.songs.length - 1, i + dir))];
    if (!next) throw new Error(say("setlist vide", "empty setlist"));
    return reg.invoke("song.select", { id: next }, { origin: "system", can: () => true });
  };
  reg.register({
    name: "setlist.select",
    title: "Sélectionner une setlist",
    titleEn: "Select a setlist",
    hints: "I",
    changes: ["playback", "rules"],
    description: "Makes a setlist current and selects its first song. An empty id (\"\") goes back to no setlist on the stage: the current song stays as it is, setlist.next and setlist.prev are refused until one is chosen again.",
    right: "commands:trigger",
    profiles: ["live"],
    schema: z.object({ id: z.string().describe("setlist id, or empty for none") }),
    run: async ({ id: i }) => {
      if (i === "") {
        delete s.state.setlist;
        s.publish({ ...s.state });
        s.persist();
        return { setlist: null };
      }
      const sl = s.setlists.get(i);
      if (!sl) throw new Error(say(`setlist inconnue : ${i}`, `unknown setlist: ${i}`));
      s.state.setlist = i;
      if (sl.songs[0]) return reg.invoke("song.select", { id: sl.songs[0] }, { origin: "system", can: () => true });
      // an empty setlist selects no song (which publishes): the new setlist is published here, or the pages would not see it
      s.publish({ ...s.state });
      return { setlist: i };
    },
  });
  reg.register({ name: "setlist.next", title: "Chant suivant", titleEn: "Next song", hints: "", changes: ["playback", "rules"], description: "Next song of the current setlist.", right: "commands:trigger", profiles: ["live"], schema: z.object({}), run: setlistStep(1) });
  reg.register({ name: "setlist.prev", title: "Chant précédent", titleEn: "Previous song", hints: "", changes: ["playback", "rules"], description: "Previous song of the current setlist.", right: "commands:trigger", profiles: ["live"], schema: z.object({}), run: setlistStep(-1) });

  reg.register({
    name: "export.cuesheet",
    title: "Feuille de conduite",
    titleEn: "Cue sheet",
    description: "Cue sheet in Markdown for a setlist (or every song): per section, bar, cue, look, trigger note and idea.",
    right: "dashboards:view",
    readOnly: true,
    profiles: ["design", "live"],
    schema: z.object({ setlist: z.string().optional() }),
    run: ({ setlist }) => {
      const ids = setlist ? (s.setlists.get(setlist)?.songs ?? []) : s.songs.list().map((x) => x.id);
      const songs = ids.map((x) => s.songs.get(x)).filter((x): x is Song => Boolean(x));
      return cueSheet(songs.map(shownWith(labeller())), (lookId) => s.runtime.looks.get(lookId)?.name, (lookId) => {
        const n = noteForLook(s.mappings(), lookId);
        return n ? `${n.note} (ch ${n.channel})` : undefined;
      });
    },
  });

  reg.register({
    name: "export.liveset",
    title: "Poser la setlist dans un Live Set",
    titleEn: "Put the setlist in a Live Set",
    hints: "I",
    changes: [],
    description:
      "Writes a copy of a Live Set (data/private/<als>) with one locator per song (+ STOP), one autonomous clip per section carrying its trigger note on the given track, and a flat tempo per song. Live must be closed. Output: data/exports/<name>.als.",
    right: "show:write",
    profiles: ["design"],
    schema: z.object({ setlist: z.string(), als: z.string(), track: z.string(), name: z.string().default("setlist"), gapBars: z.number().int().min(0).default(10) }),
    run: ({ setlist, als, track, name, gapBars }) => {
      const sl = s.setlists.get(setlist);
      if (!sl) throw new Error(say(`setlist inconnue : ${setlist}`, `unknown setlist: ${setlist}`));
      const src = path.resolve(s.dataRoot, "private", als);
      if (!src.startsWith(path.resolve(s.dataRoot, "private") + path.sep) || !existsSync(src)) throw new Error(say(`Live Set introuvable : data/private/${als}`, `Live Set not found: data/private/${als}`));
      const locators: { time: number; name: string }[] = [];
      const clips: ClipSpec[] = [];
      const tempo: { start: number; end: number; bpm: number }[] = [];
      const missing: string[] = [];
      let t = 0;
      for (const songId of sl.songs) {
        const sg = s.songs.get(songId);
        if (!sg) continue;
        const start = t;
        locators.push({ time: start, name: sg.title });
        for (const p of placeSections(sg)) {
          const note = p.section.look ? noteForLook(s.mappings(), p.section.look) : undefined;
          if (p.section.look && !note) missing.push(`${sg.title} · ${p.section.name}`);
          clips.push({ name: `${sg.title} · ${p.section.name}`, start: start + p.startBeat, end: start + p.endBeat, notes: note ? [{ time: 0, note: note.note, duration: 1 }] : [] });
          t = Math.max(t, start + p.endBeat);
        }
        locators.push({ time: t, name: "STOP" });
        tempo.push({ start, end: t, bpm: sg.bpm });
        const bar = sg.beatsPerBar;
        t = Math.ceil((t / bar + gapBars) / 10) * 10 * bar; // ≥ gap, restart on a round ten of bars
      }
      let xml = readAls(readFileSync(src));
      xml = setLocators(xml, locators);
      xml = setTrackClips(xml, track, clips);
      xml = setTempoSteps(xml, tempo);
      const outDir = path.join(s.dataRoot, "exports");
      mkdirSync(outDir, { recursive: true });
      const out = path.join(outDir, `${slugify(name)}.als`);
      writeFileSync(out, writeAls(xml));
      return { file: path.relative(s.dataRoot, out), locators: locators.length, clips: clips.length, sectionsWithoutNote: missing };
    },
  });
}

/**
 * Called on every frame: follows the song position — the MIDI clock while the DAW plays (SPP),
 * otherwise the internal transport — into the current song: the section under the position starts
 * (MIDI: when « suivre » is on), and the timeline actions passed since the last frame fire.
 * A jump (scrub, SPP, new start) fires nothing: only normal playback does.
 */
export function followPosition(s: SongServices): void {
  if (!s.state.song) return;
  const sg = s.songs.get(s.state.song);
  if (!sg) return;
  const t = s.tempo.state();
  let pos: number | undefined;
  let follow = false;
  if (t.source === "midi" && t.running && t.position !== null) {
    pos = t.position - (sg.startBeat ?? 0);
    follow = s.state.follow;
  } else if (s.state.transport?.playing) {
    pos = t.beats - s.state.transport.startBeats + s.state.transport.offset;
    follow = true;
    if (pos >= songEnd(sg)) {
      s.state.transport = undefined;
      s.state.position = undefined;
      s.lastPosition = undefined;
      s.publish({ ...s.state });
      return;
    }
  }
  if (pos === undefined) {
    s.lastPosition = undefined;
    return;
  }
  let changed = false;
  if (follow) {
    const sec = sectionAt(sg, pos);
    if (sec && sec.id !== s.state.section) {
      s.state.section = sec.id;
      if (sec.look) {
        try {
          s.runtime.go(sec.look, { origin: "timeline" }); // automatic: a « manuel seulement » look is left to the operator
        } catch {
          /* manual only or unknown look: the section is followed, the look is not started */
        }
      }
      applySectionProgram(s, sec);
      changed = true;
    }
  }
  const last = s.lastPosition?.song === sg.id ? s.lastPosition.at : undefined;
  if (last !== undefined && pos > last && pos - last < 2 && s.run) {
    for (const cue of cuesBetween(sg, last, pos)) void s.run(cue.command, cue.args).catch(() => undefined);
  }
  s.lastPosition = { song: sg.id, at: pos };
  // publish the position at most every half beat, and on section changes
  if (changed || s.state.position === undefined || Math.abs(pos - s.state.position) >= 0.5) {
    s.state.position = Math.round(pos * 100) / 100;
    s.publish({ ...s.state });
  }
}
