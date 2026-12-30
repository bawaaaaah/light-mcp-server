/**
 * The example conversation, played for real. A script stands in for the assistant's client: it connects over MCP and calls
 * the tools against the real server, which drives a simulated Art-Net node. It fails when a tool answers with an error or
 * when a value read back differs from what the assistant's comment says.
 *
 * Written by hand: the person's messages and the assistant's comments (templates). Everything that looks like a measurement
 * in a comment (an address, a level, a DMX value, a count) is read from a tool reply or from the node.
 */
import type { McpSession } from "./mcp-session.js";
import type { ArtNetSimulator } from "./simulator.js";
import { StepBuilder, type Badge, type Conversation, type Step, type ToolRow } from "./transcript.js";

interface Fixture {
  id: string;
  name: string;
  manufacturer: string;
  model: string;
  mode: string;
  universe: number;
  address: number;
  role: string;
  tags: string[];
  color: string;
  channels?: number;
}
interface Group { id: string; name: string; members: { fixtures: string[] }; limits?: { max?: number; mode?: string }; effectiveLevel?: number; fixtureCount?: number }
interface Rule { id: string; name: string; forbidTags?: string[]; onViolation: string }

// What the person asks for in the first step: the rig, as data (the message text is written from it).
const RIG = {
  washes: { model: "Wash RGBW", mode: "5 Channel", first: 1, step: 5, count: 4, role: "front", tag: "wash", color: "#ffb347", name: "Front wash" },
  bars: { model: "LED Bar", mode: "4 Channel", first: 31, step: 4, count: 2, role: "floor", tag: "bar", color: "#4aa3ff", name: "Floor bar" },
  spots: { model: "Spot", mode: "4 Channel", first: 101, step: 4, count: 2, role: "back", tag: "spot", color: "#c77dff", name: "Back spot" },
} as const;
type Kind = keyof typeof RIG;

// The looks (plain colours, so the output is the same at any moment).
const COLOURS = { opening: "#ff9a3c", ballad: "#2a4bd7", finale: "#ff2d95" } as const;

interface ChannelInfo { id: string; channels: { offset: number; name: string; attribute: string; ranges?: { min: number; max: number; name: string }[] }[] }

// The message the person pastes in step 5 (the text is built from this, so the comparison and the text cannot drift).
const VENUE_MESSAGE = {
  washes: [1, 6, 11, 16],
  bars: [31, 36],
  spots: [101, 109],
  noStrobe: true,
  frontMaxPercent: 80,
  order: ["Opening", "Ballad", "Finale"],
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
// the colour of each look button on the live page
const LOOK_BUTTON_COLOURS: Record<string, string> = { opening: "#ff9a3c", ballad: "#2a4bd7", finale: "#ff2d95", checker: "#00d4ff", breathe: "#7a3cff", pop: "#7cff4a" };
const pct = (level: number): string => `${Math.round(level * 100)}%`;
const list = (items: string[]): string => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** Calls `read` until `problem` finds nothing wrong with its answer, or fails with the last problem once the time is up. */
async function until<T>(read: () => Promise<T>, problem: (value: T) => string | undefined, what: string, timeoutMs = 6000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    const issue = problem(value);
    if (issue === undefined) return value;
    if (Date.now() > deadline) throw new Error(`${what}: ${issue}`);
    await sleep(100);
  }
}

function expectEqual(actual: unknown, expected: unknown, what: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

/** The five channels of a wash, the four of a bar or a spot, as the node shows them (1-based address). */
const channelsAt = (view: Uint8Array, address: number, count: number): number[] => Array.from(view.slice(address - 1, address - 1 + count));

interface Context { s: McpSession; node: ArtNetSimulator }

/** Silent preparation: the starting state is checked (and emptied where needed) before the conversation begins. */
export async function prepare({ s, node }: Context): Promise<void> {
  const silent = { silent: true };
  // the installation is partly set up: a node answers on the network and universe 1 is routed to it
  await until(() => s.call<unknown[]>("light_nodes_list", {}, silent), (nodes) => (nodes.length === 1 ? undefined : `${nodes.length} nodes discovered, 1 expected`), "Art-Net discovery", 15_000);
  const empties: [string, string][] = [["light_venue_fixture_list", "fixtures"], ["light_group_list", "groups"], ["light_look_list", "looks"], ["light_song_list", "songs"], ["light_setlist_list", "setlists"], ["light_fader_list", "channel faders"], ["light_palette_list", "palettes"], ["light_target_list", "targets"], ["light_venue_canvas_list", "canvases"], ["light_position_preset_list", "named positions"], ["light_midi_mapping_list", "MIDI mappings"], ["light_snapshot_list", "snapshots"], ["light_colour_preset_list", "colour presets"]];
  for (const [tool, what] of empties) {
    const items = await s.call<unknown[] | { items?: unknown[] }>(tool, {}, silent);
    const count = Array.isArray(items) ? items.length : (items.items?.length ?? 0);
    if (count !== 0) throw new Error(`The starting state is not clean: ${count} ${what} left over`);
  }
  const rules = await s.call<{ venue: unknown[]; show: unknown[] }>("light_rule_list", {}, silent);
  if (rules.venue.length + rules.show.length !== 0) throw new Error("The starting state is not clean: rules left over");
  const settings = await s.call<{ grandMaster: number }>("light_show_settings", {}, silent);
  expectEqual(settings.grandMaster, 1, "grand master at the start");
  await s.call("light_look_stopall", {}, silent);
  const dmx = await s.call<{ values: number[] }>("light_dmx_get", { universe: 1 }, silent);
  if (dmx.values.some((v) => v !== 0)) throw new Error("The starting state is not clean: the output is not dark");
  await node.waitFor((view) => view.every((v) => v === 0), "a dark universe at the start");
}

/** Plays the whole conversation and returns what the images and the guide are built from. */
export async function playConversation({ s, node }: Context): Promise<Conversation> {
  const steps: Step[] = [];
  const finish = (b: StepBuilder): void => { steps.push(b.build()); };

  /** A write: acknowledged by the server, `set` until a read-back flips it to `verified`. */
  const write = async <T>(b: StepBuilder, tool: string, args: Record<string, unknown>, summary: (reply: T) => string): Promise<{ reply: T; row: ToolRow }> => {
    const reply = await s.call<T>(tool, args);
    return { reply, row: b.row(tool, "set", summary(reply)) };
  };
  const verified = (batch: ToolRow[]): void => {
    for (const row of batch) row.badge = "verified" satisfies Badge;
  };

  // ───────────────────────── Step 1 · set up the rig ─────────────────────────
  {
    const b = new StepBuilder("setup", "Set up the rig", "new show, call it Showcase night. 4 wash pars on the front truss from address 1, 5ch each. 2 led bars on the floor from 31, 4ch. 2 spots at the back from 101. name them properly, give them colours so i can tell them apart on the plan, and put front / floor / back in groups");
    const fixtures: Fixture[] = [];
    for (const kind of Object.keys(RIG) as Kind[]) {
      const spec = RIG[kind];
      for (let i = 0; i < spec.count; i++) {
        fixtures.push({ id: `${spec.tag}-${i + 1}`, name: `${spec.name} ${i + 1}`, manufacturer: "Example", model: spec.model, mode: spec.mode, universe: 1, address: spec.first + i * spec.step, role: spec.role, tags: [spec.tag], color: spec.color });
      }
    }
    const rows: ToolRow[] = [];
    const named = await write<{ name: string }>(b, "light_show_settings_set", { name: "Showcase night" }, (r) => `show named “${r.name}”`);
    rows.push(named.row);
    for (const fixture of fixtures) rows.push((await write(b, "light_venue_fixture_put", { fixture, create: true }, () => `${fixture.id} @${fixture.address}`)).row);
    const groups: Group[] = (Object.keys(RIG) as Kind[]).map((kind) => ({
      id: RIG[kind].role,
      name: { washes: "Front wash", bars: "Floor bars", spots: "Back spots" }[kind],
      members: { fixtures: fixtures.filter((f) => f.role === RIG[kind].role).map((f) => f.id) },
    }));
    const groupRows: ToolRow[] = [];
    for (const group of groups) groupRows.push((await write(b, "light_group_put", { group: { ...group, color: RIG[(Object.keys(RIG) as Kind[]).find((k) => RIG[k].role === group.id)!].color } }, () => `${group.id} (${group.members.fixtures.length})`)).row);

    // read back: the patch as the server holds it, and the patch check
    const patched = await until(() => s.call<Fixture[]>("light_venue_fixture_list"), (got) => {
      if (got.length !== fixtures.length) return `${got.length} fixtures, ${fixtures.length} expected`;
      for (const f of fixtures) {
        const g = got.find((x) => x.id === f.id);
        if (!g) return `${f.id} missing`;
        for (const key of ["name", "model", "mode", "universe", "address", "role", "color"] as const) if (g[key] !== f[key]) return `${f.id}.${key} is ${String(g[key])}, expected ${String(f[key])}`;
      }
      return undefined;
    }, "patch read back");
    b.row("light_venue_fixture_list", "read", `${patched.length} fixtures, every address, mode, role and colour as asked`);
    const settingsNow = await s.call<{ name: string }>("light_show_settings");
    expectEqual(settingsNow.name, "Showcase night", "show name");
    b.row("light_show_settings", "read", `name “${settingsNow.name}”`);
    verified(rows);
    const readGroups = await s.call<Group[]>("light_group_list");
    for (const g of groups) expectEqual(readGroups.find((x) => x.id === g.id)?.members.fixtures, g.members.fixtures, `group ${g.id} members`);
    b.row("light_group_list", "read", readGroups.map((g) => `${g.name}: ${g.fixtureCount}`).join(" · "));
    verified(groupRows);
    const check = await s.call<{ overlaps: unknown[]; beyondUniverse: unknown[]; missingDefinitions: unknown[]; info: { unconfirmedModes: unknown[] } }>("light_venue_patch_check");
    expectEqual([check.overlaps.length, check.beyondUniverse.length, check.missingDefinitions.length], [0, 0, 0], "patch check problems");
    b.row("light_venue_patch_check", "read", `no overlaps, nothing past channel 512, no missing definition · ${check.info.unconfirmedModes.length} modes still to confirm`);

    const byRole = (role: string): Fixture[] => patched.filter((f) => f.role === role).sort((x, y) => x.address - y.address);
    const line = (role: string, label: string): string => `${label} ${byRole(role).length} at ${list(byRole(role).map((f) => String(f.address)))} (${byRole(role)[0].channels} ch each)`;
    b.say([
      `Done. The show is named “${named.reply.name}” and ${patched.length} fixtures are patched on universe 1: ${line("front", "front washes")}, ${line("floor", "floor bars")}, ${line("back", "back spots")}.`,
      `I read the patch back from the server: every address, mode, role and colour matches what you asked, and the patch check found no overlapping channels. The three groups hold ${readGroups.map((g) => `${g.fixtureCount} (${g.name})`).join(", ")}.`,
      `One thing I cannot do from here: ${check.info.unconfirmedModes.length} fixtures are still marked “to confirm”. Someone has to check on each unit that it is really set to the mode patched here.`,
    ]);
    finish(b);
  }

  // ───────────────────────── Step 2 · the opening look ─────────────────────────
  {
    const b = new StepBuilder("opening", "A first look", "make an opening look, warm amber on everything, and fire it");
    const ids = (await s.call<Fixture[]>("light_venue_fixture_list", {}, { silent: true })).map((f) => f.id);
    const canvas = await write<{ cells: number }>(b, "light_venue_canvas_auto", { id: "stage", name: "Stage", fixtures: ids }, (r) => `canvas “stage”: ${r.cells} cells`);
    const look = await write<{ id: string; technique: { color: string } }>(b, "light_look_put", { look: { id: "opening", name: "Opening", canvas: "stage", technique: { kind: "plat", color: COLOURS.opening } } }, (r) => `look “${r.id}” ${r.technique.color}`);
    const go = await write(b, "light_look_go", { id: "opening" }, () => "started");
    const washes = RIG.washes;
    const bars = RIG.bars;
    const spots = RIG.spots;
    const addressOf = (kind: Kind, i: number): number => RIG[kind].first + i * RIG[kind].step;
    // the node's readout is refreshed on a timer: poll until it shows the look (the washes' RGB, at full)
    const want: Record<number, number> = {};
    for (let i = 0; i < washes.count; i++) Object.assign(want, { [addressOf("washes", i)]: 255, [addressOf("washes", i) + 1]: 255, [addressOf("washes", i) + 2]: 154, [addressOf("washes", i) + 3]: 60, [addressOf("washes", i) + 4]: 0 });
    await node.waitForChannels(want);
    const view = node.readout();
    b.node(`washes ${list(Array.from({ length: washes.count }, (_, i) => `U1.${addressOf("washes", i)}`))}: ${channelsAt(view, 1, 5).join(", ")}`);
    const wash = channelsAt(view, addressOf("washes", 0), 5);
    for (let i = 0; i < washes.count; i++) expectEqual(channelsAt(view, addressOf("washes", i), 5), wash, `wash ${i + 1} on the node`);
    for (let i = 0; i < bars.count; i++) expectEqual(channelsAt(view, addressOf("bars", i), 4), wash.slice(0, 4), `bar ${i + 1} on the node`);
    const spot = channelsAt(view, addressOf("spots", 0), 4);
    for (let i = 0; i < spots.count; i++) expectEqual(channelsAt(view, addressOf("spots", i), 4), spot, `spot ${i + 1} on the node`);
    // the Amber slot comes from the fixture's own channel list
    const channelInfo = await s.call<ChannelInfo[]>("light_venue_fixture_channels");
    const wheel = channelInfo.find((f) => f.id === "spot-1")!.channels.find((c) => c.attribute === "colorWheel")!;
    const amber = wheel.ranges!.find((r) => r.name === "Amber")!;
    b.row("light_venue_fixture_channels", "read", `spot colour wheel: ${wheel.ranges!.map((r) => `${r.name} ${r.min}–${r.max}`).join(", ")}`);
    if (spot[2] < amber.min || spot[2] > amber.max) throw new Error(`The spots' colour wheel is at ${spot[2]}, outside the Amber slot ${amber.min}-${amber.max}`);
    expectEqual([spot[0], spot[1], spot[3]], [128, 128, 255], "the spots' pan, tilt and dimmer");
    const canvases = await s.call<{ id: string; cells: number }[]>("light_venue_canvas_list");
    expectEqual(canvases.find((c) => c.id === "stage")?.cells, ids.length, "canvas cells");
    b.row("light_venue_canvas_list", "read", `“stage”: ${canvases[0].cells} cells`);
    const look2 = await s.call<{ id: string; active?: boolean; swatch?: string }[]>("light_look_list");
    if (!look2.find((l) => l.id === "opening")?.active) throw new Error(`The look list does not show Opening as playing: ${JSON.stringify(look2)}`);
    expectEqual(look2.find((l) => l.id === "opening")?.swatch, COLOURS.opening, "Opening colour");
    b.row("light_look_list", "read", `Opening is playing, colour ${look2[0].swatch}`);
    verified([canvas.row, look.row, go.row]);
    b.say([
      `Opening is on. I put a plain amber (${COLOURS.opening}) on a canvas of all ${canvas.reply.cells} fixtures and started it.`,
      `Checked on the node, not just in the show: all four washes show dimmer ${wash[0]}, red ${wash[1]}, green ${wash[2]}, blue ${wash[3]}, white ${wash[4]}; the bars show the same four values; the spots sit at the middle of their pan and tilt (${spot[0]} and ${spot[1]}), with the colour wheel on ${spot[2]}, inside the ${amber.name} slot (${amber.min}–${amber.max}) as their channel list defines it, and the dimmer at ${spot[3]}.`,
    ]);
    finish(b);
  }

  // ───────────────────────── Step 3 · the front wash level ─────────────────────────
  {
    const b = new StepBuilder("front-level", "Bring the front down", "front is too hot, bring it down to 60%");
    const level = await write<{ effectiveLevel: number }>(b, "light_group_level", { id: "front", level: 0.6 }, (r) => `front master ${pct(r.effectiveLevel)}`);
    const groups = await until(() => s.call<Group[]>("light_group_list"), (got) => (got.find((g) => g.id === "front")?.effectiveLevel === 0.6 ? undefined : "front level not 60% yet"), "front level read back");
    b.row("light_group_list", "read", `Front wash level ${pct(groups.find((g) => g.id === "front")!.effectiveLevel!)}`);
    const dimmers: Record<number, number> = {};
    for (let i = 0; i < RIG.washes.count; i++) dimmers[RIG.washes.first + i * RIG.washes.step] = Math.round(255 * 0.6);
    const [first] = await node.waitForChannels(dimmers);
    const after = node.readout();
    b.node(`wash dimmers ${list(Object.keys(dimmers).map((a) => `U1.${a}`))} = ${first}; bars and spots unchanged`);
    const others = [channelsAt(after, RIG.bars.first, 1)[0], channelsAt(after, RIG.spots.first, 4)[3]];
    expectEqual(others, [255, 255], "the bars and spots stay at full");
    for (let i = 0; i < RIG.washes.count; i++) expectEqual(channelsAt(after, RIG.washes.first + i * RIG.washes.step + 1, 4), [255, 154, 60, 0], `wash ${i + 1} colour channels`);
    verified([level.row]);
    b.say([
      `Front wash master is at ${pct(level.reply.effectiveLevel)}. The group list confirms it, and on the node the four wash dimmers now read ${first} (60% of 255) while their colour channels did not move. The bars and spots are untouched at full.`,
    ]);
    finish(b);
  }

  // ───────────────────────── Step 4 · the other numbers, the setlist, the buttons ─────────────────────────
  {
    const b = new StepBuilder("songs", "The other numbers", "now ballad, slow and deep blue that breathes towards violet, and finale, a hot pink and cyan checkerboard. put the 3 numbers in a setlist in that order, opening is 124, ballad 68, finale 132. tag them joy / calm / party, start the tempo at 124, and give me buttons for them on the live page");
    const looks = [
      { id: "ballad", name: "Ballad", color: COLOURS.ballad, technique: { kind: "respiration", colors: [COLOURS.ballad, "#7a3cff"], steps: 8, depth: 0.6 } },
      { id: "finale", name: "Finale", color: COLOURS.finale, technique: { kind: "damier", colors: [COLOURS.finale, "#00d4ff"], block: 2 } },
    ];
    const lookRows: ToolRow[] = [];
    for (const l of looks) lookRows.push((await write(b, "light_look_put", { look: { id: l.id, name: l.name, canvas: "stage", technique: l.technique } }, () => `${l.id}: ${l.technique.kind}`)).row);
    // the moods are the person's own words: three intentions of the show, so the songs carry them as people read them
    const moods = [
      { id: "joy", label: "Joy", colors: [COLOURS.opening, "#ffd24a"], energy: "dynamique" },
      { id: "calm", label: "Calm", colors: [COLOURS.ballad, "#7a8cff"], energy: "pose" },
      { id: "party", label: "Party", colors: [COLOURS.finale, "#ffd24a"], energy: "survolte" },
    ];
    const moodRows: ToolRow[] = [];
    for (const m of moods) moodRows.push((await write(b, "light_intention_put", { intention: m, scope: "personal" }, () => `${m.id} “${m.label}”`)).row);
    const songs = [
      { id: "opening", title: "Opening", bpm: 124, mood: ["joy"], sections: [{ id: "intro", name: "Intro", look: "ballad", bars: 8, cue: "slow blue build, house to half" }, { id: "verse", name: "Verse", look: "opening", bars: 16, cue: "warm amber comes up" }, { id: "chorus", name: "Chorus", look: "finale", bars: 16, cue: "everything in, pink and cyan" }] },
      { id: "ballad", title: "Ballad", bpm: 68, mood: ["calm"], sections: [{ id: "verse", name: "Verse", look: "ballad", bars: 16, cue: "slow fade to blue" }, { id: "bridge", name: "Bridge", look: "ballad", bars: 8, cue: "spots only" }, { id: "outro", name: "Outro", look: "ballad", bars: 8, cue: "fade to black" }] },
      { id: "finale", title: "Finale", bpm: 132, mood: ["party"], sections: [{ id: "chorus", name: "Chorus", look: "finale", bars: 16, cue: "full on the downbeat" }, { id: "outro", name: "Outro", look: "finale", bars: 4, cue: "hold, then blackout" }] },
    ];
    const songRows: ToolRow[] = [];
    for (const song of songs) songRows.push((await write(b, "light_song_put", { song }, () => `${song.title} ${song.bpm} BPM`)).row);
    const setlist = { id: "showcase", name: "Showcase night", songs: songs.map((x) => x.id) };
    const setlistRow = (await write(b, "light_setlist_put", { setlist }, () => `${setlist.songs.length} songs`)).row;
    const tempo = await write<{ bpm: number }>(b, "light_tempo_set", { bpm: 124 }, (r) => `tempo ${r.bpm} BPM`);
    // the buttons: generated from the show, then the pad of the moving heads gets its own English label
    const generated = await write<{ id: string; widgets: { id: string; kind: string; label?: string; target?: string }[] }>(b, "light_dashboard_generate", {}, (r) => `${r.widgets.filter((w) => w.kind === "look").length} look buttons`);
    const dashboard = { ...generated.reply, widgets: generated.reply.widgets.map((w) => (w.kind === "xy" ? { ...w, label: "Back spots" } : w)) };
    const relabelled = await write(b, "light_dashboard_put", { dashboard }, () => "pad labelled “Back spots”");

    const readLooks = await until(() => s.call<{ id: string; name: string; active?: boolean; swatch?: string }[]>("light_look_list"), (got) => (looks.every((l) => got.some((x) => x.id === l.id)) ? undefined : "looks not listed yet"), "looks read back");
    for (const l of looks) expectEqual(l.technique.colors.includes(readLooks.find((x) => x.id === l.id)?.swatch ?? ""), true, `look ${l.id} swatch is one of its colours`);
    expectEqual(readLooks.filter((x) => x.active).map((x) => x.id), ["opening"], "the looks that are playing");
    b.row("light_look_list", "read", `${readLooks.map((l) => l.name).join(" · ")}; colours as sent, only Opening playing`);
    verified(lookRows);
    const library = JSON.stringify(await s.call("light_intention_library"));
    for (const m of moods) if (!library.includes(`"${m.label}"`)) throw new Error(`The intention library does not list “${m.label}”: ${library.slice(0, 600)}`);
    b.row("light_intention_library", "read", `moods ${list(moods.map((m) => m.label))} listed`);
    verified(moodRows);
    const readSongs = await s.call<{ id: string; title: string; bpm: number; sections: { look?: string; bars: number }[] }[]>("light_song_list");
    for (const song of songs) {
      const got = readSongs.find((x) => x.id === song.id);
      expectEqual([got?.title, got?.bpm, got?.sections.map((x) => x.look)], [song.title, song.bpm, song.sections.map((x) => x.look)], `song ${song.id}`);
    }
    b.row("light_song_list", "read", readSongs.map((x) => `${x.title} ${x.bpm}`).join(" · "));
    verified(songRows);
    const readSetlists = await s.call<{ id: string; songs: string[] }[]>("light_setlist_list");
    expectEqual(readSetlists.find((x) => x.id === "showcase")?.songs, setlist.songs, "setlist order");
    b.row("light_setlist_list", "read", `${readSetlists[0].songs.length} songs in order`);
    verified([setlistRow]);
    const tempoNow = await s.call<{ bpm: number; source: string }>("light_tempo_get");
    expectEqual([tempoNow.bpm, tempoNow.source], [124, "manual"], "tempo");
    b.row("light_tempo_get", "read", `${tempoNow.bpm} BPM (${tempoNow.source})`);
    verified([tempo.row]);
    const readDashboards = await s.call<{ id: string; widgets: { kind: string; target?: string; label?: string }[] }[]>("light_dashboard_list");
    const live = readDashboards.find((d) => d.id === dashboard.id);
    const buttons = live?.widgets.filter((w) => w.kind === "look").map((w) => w.target);
    expectEqual(buttons, ["opening", "ballad", "finale"], "look buttons on the dashboard");
    expectEqual(live?.widgets.find((w) => w.kind === "xy")?.label, "Back spots", "pad label");
    b.row("light_dashboard_list", "read", `${live!.widgets.length} widgets, buttons: ${list(buttons as string[])}`);
    verified([generated.row, relabelled.row]);
    const faders = live!.widgets.filter((w) => w.kind === "group-fader").length;
    b.say([
      `Done. Ballad (${COLOURS.ballad}) and Finale (${COLOURS.finale}) are new looks on the same canvas, and the setlist “${setlist.name}” holds ${list(readSetlists[0].songs.map((id) => readSongs.find((x) => x.id === id)!.title))} in that order, at ${list(songs.map((x) => `${x.bpm}`))} BPM. I read the looks, the songs, the setlist and the live page back from the server and they match.`,
      `The live page now has one button per look (${list(buttons as string[])}), ${faders} master fader${faders === 1 ? "" : "s"} (the group that has a master) and a pad for the back spots. The tempo starts at ${tempoNow.bpm} BPM as you said. I did not start Ballad or Finale: Opening is still the look that is playing.`,
    ]);
    finish(b);
  }

  // ───────────────────────── Step 5 · check against the venue's message ─────────────────────────
  const findings: { fix: string[]; ok: string[]; missing: string[] } = { fix: [], ok: [], missing: [] };
  {
    const m = VENUE_MESSAGE;
    const pasted = [
      "Hi, rig recap for Saturday:",
      `• Front: ${m.washes.length} RGBW washes on ${list(m.washes.map(String))}`,
      `• Floor: ${m.bars.length} LED bars on ${list(m.bars.map(String))}`,
      `• Back: ${m.spots.length} spots on ${list(m.spots.map(String))}`,
      "• No strobe at any point",
      `• Front wash never above ${m.frontMaxPercent}%`,
      `• Running order: ${list(m.order)}`,
    ];
    const b = new StepBuilder("check", "Check against the venue's message", "got this from the venue, can you check it against what we have? don't change anything, just tell me what's ok, what's wrong and what's missing", pasted);
    const fixtures = await s.call<Fixture[]>("light_venue_fixture_list");
    b.row("light_venue_fixture_list", "read", `${fixtures.length} fixtures`);
    const groups = await s.call<Group[]>("light_group_list");
    b.row("light_group_list", "read", `${groups.length} groups`);
    const rules = await s.call<{ venue: Rule[]; show: Rule[] }>("light_rule_list");
    b.row("light_rule_list", "read", `${rules.venue.length + rules.show.length} rules besides the engine's own`);
    const setlists = await s.call<{ id: string; songs: string[] }[]>("light_setlist_list");
    const songs = await s.call<{ id: string; title: string }[]>("light_song_list");
    b.row("light_setlist_list", "read", `${setlists.length} setlist`);
    const check = await s.call<{ overlaps: unknown[] }>("light_venue_patch_check");
    b.row("light_venue_patch_check", "read", `${check.overlaps.length} overlaps`);
    const lint = await s.call<{ ok: boolean; issues: { level: string; where: string; message: string }[] }>("light_show_lint");
    const notInfo = lint.issues.filter((x) => x.level !== "info");
    b.row("light_show_lint", "read", `${notInfo.length} warnings or errors · ${lint.issues.length} notes`);

    const compare = (role: string, label: string, wanted: number[]): void => {
      const have = fixtures.filter((f) => f.role === role).sort((x, y) => x.address - y.address);
      expectEqual(have.length, wanted.length, `number of ${label}`);
      const wrong = have.map((f, i) => ({ f, want: wanted[i] })).filter((x) => x.f.address !== x.want);
      if (wrong.length === 0) findings.ok.push(`${label}: ${have.length} fixtures at ${list(have.map((f) => String(f.address)))}, as in the message.`);
      for (const { f, want } of wrong) findings.fix.push(`${f.name} is patched at ${f.address}; the message says ${want}.`);
    };
    compare("front", "Front washes", m.washes);
    compare("floor", "Floor bars", m.bars);
    compare("back", "Back spots", m.spots);
    const forbidsStrobe = [...rules.venue, ...rules.show].some((r) => r.forbidTags?.includes("strobe"));
    if (m.noStrobe && !forbidsStrobe) findings.missing.push("No strobe rule exists in the show or the venue yet: nothing would stop a strobe from a future fixture or look.");
    const front = groups.find((g) => g.id === "front")!;
    if (!front.limits?.max || front.limits.max > m.frontMaxPercent / 100) findings.missing.push(`The Front wash group has no cap at ${m.frontMaxPercent}% (its master sits at ${pct(front.effectiveLevel ?? 1)}, but nothing stops it going higher).`);
    const order = setlists[0].songs.map((id) => songs.find((x) => x.id === id)!.title);
    if (JSON.stringify(order) === JSON.stringify(m.order)) findings.ok.push(`Running order: ${list(order)}, as in the message.`);
    else findings.fix.push(`The setlist runs ${list(order)}; the message says ${list(m.order)}.`);
    const noPosition = lint.issues.filter((x) => /moving head without a position/i.test(x.message) || /without a (stage )?position/i.test(x.message));
    if (noPosition.length) findings.missing.push(`The back spots have no stage position yet (${noPosition.length} lint note${noPosition.length > 1 ? "s" : ""}), so aiming and the beam preview are off. The message does not cover it, I left it alone.`);
    if (notInfo.length) throw new Error(`The lint reports ${notInfo.length} warnings or errors before the fixes: ${JSON.stringify(notInfo)}`);

    expectEqual(findings.missing.length, 2, "the safeguards the assistant says it will add");
    b.say([
      "Nothing changed, this was read-only. Compared with what is in the show:",
    ], [
      ...findings.ok.map((text) => ({ mark: "ok" as const, text })),
      ...findings.fix.map((text) => ({ mark: "fix" as const, text })),
      ...findings.missing.map((text) => ({ mark: "missing" as const, text })),
    ]);
    b.say([`The lint finds no warning or error in the show as it stands, and the patch check no overlap. Say the word and I will fix the ${findings.fix.length} addresses and add the two missing safeguards.`]);
    finish(b);
  }

  // ───────────────────────── Step 6 · the fixes ─────────────────────────
  const final: { fixtures: Fixture[]; setlistId: string } = { fixtures: [], setlistId: "showcase" };
  {
    const b = new StepBuilder("fix", "Fix what is wrong", "yes fix all that. and test the cap for real before you tell me it works");
    const fixtures = await s.call<Fixture[]>("light_venue_fixture_list", {}, { silent: true });
    const strip = (f: Fixture): Fixture => ({ id: f.id, name: f.name, manufacturer: f.manufacturer, model: f.model, mode: f.mode, universe: f.universe, address: f.address, role: f.role, tags: f.tags, color: f.color });
    const moves: { id: string; name: string; from: number; to: number; fixture: Fixture }[] = [];
    for (const [role, wanted] of [["floor", VENUE_MESSAGE.bars], ["back", VENUE_MESSAGE.spots]] as const) {
      const have = fixtures.filter((f) => f.role === role).sort((x, y) => x.address - y.address);
      have.forEach((f, i) => { if (f.address !== wanted[i]) moves.push({ id: f.id, name: f.name, from: f.address, to: wanted[i], fixture: { ...strip(f), address: wanted[i] } }); });
    }
    expectEqual(moves.length, findings.fix.length, "number of address fixes");
    // dry runs first: what each write would change, nothing written
    for (const move of moves) {
      const diff = await s.call<{ valid: boolean; changes: { path: string; before: unknown; after: unknown }[] }>("light_show_diff", { command: "venue.fixture.put", args: { fixture: move.fixture } });
      expectEqual(diff.changes.map((c) => [c.path, c.before, c.after]), [["address", move.from, move.to]], `dry run for ${move.id}`);
      b.row("light_show_diff", "dry-run", `${move.id}: address ${move.from} → ${move.to}`);
    }
    const rule = { id: "no-strobe", name: "No strobe", level: "show", target: { tag: "strobe" }, forbidTags: ["strobe"], onViolation: "clamp" };
    const ruleDiff = await s.call<{ valid: boolean; new?: boolean }>("light_show_diff", { command: "rule.put", args: { where: "show", rule } });
    if (!ruleDiff.valid || ruleDiff.new !== true) throw new Error(`The dry run does not say the strobe rule is valid and new: ${JSON.stringify(ruleDiff)}`);
    b.row("light_show_diff", "dry-run", `rule “${rule.name}”: new`);
    // the stored group as listed, without the figures the list computes, so its master level and its colour stay as they are
    const { effectiveLevel: _level, fixtureCount: _count, fixtureIds: _ids, ...stored } = (await s.call<(Group & { fixtureIds?: string[] })[]>("light_group_list", {}, { silent: true })).find((g) => g.id === "front")!;
    const groupArgs = { group: { ...stored, limits: { max: VENUE_MESSAGE.frontMaxPercent / 100, mode: "clamp" } } };
    const groupDiff = await s.call<{ valid: boolean; changes: { path: string; before: unknown; after: unknown }[] }>("light_show_diff", { command: "group.put", args: groupArgs });
    expectEqual(groupDiff.valid, true, "dry run for the group cap is valid");
    expectEqual(groupDiff.changes.some((c) => c.path.startsWith("limits")), true, "dry run for the group cap");
    b.row("light_show_diff", "dry-run", `group front: cap ${pct(VENUE_MESSAGE.frontMaxPercent / 100)}`);

    // the writes
    const moveRows: ToolRow[] = [];
    for (const move of moves) moveRows.push((await write(b, "light_venue_fixture_put", { fixture: move.fixture }, () => `${move.id} → ${move.to}`)).row);
    const ruleRow = (await write(b, "light_rule_put", { where: "show", rule }, () => `“${rule.name}”`)).row;
    const capRow = (await write(b, "light_group_put", groupArgs, () => `front max ${pct(VENUE_MESSAGE.frontMaxPercent / 100)}`)).row;

    // read back: the patch, the rule and the group
    const patched = await until(() => s.call<Fixture[]>("light_venue_fixture_list"), (got) => {
      for (const move of moves) if (got.find((f) => f.id === move.id)?.address !== move.to) return `${move.id} not at ${move.to} yet`;
      return undefined;
    }, "moved fixtures read back");
    b.row("light_venue_fixture_list", "read", moves.map((x) => `${x.id} @${patched.find((f) => f.id === x.id)!.address}`).join(" · "));
    verified(moveRows);
    const checkAfter = await s.call<{ overlaps: unknown[]; beyondUniverse: unknown[] }>("light_venue_patch_check");
    expectEqual([checkAfter.overlaps.length, checkAfter.beyondUniverse.length], [0, 0], "patch check after the address changes");
    b.row("light_venue_patch_check", "read", "no overlaps, nothing past channel 512");
    const rulesNow = await s.call<{ show: Rule[] }>("light_rule_list");
    expectEqual(rulesNow.show.map((r) => [r.id, r.forbidTags]), [["no-strobe", ["strobe"]]], "show rules");
    b.row("light_rule_list", "read", `show rule: ${rulesNow.show[0].name}`);
    verified([ruleRow]);
    const groupsNow = await s.call<Group[]>("light_group_list");
    expectEqual(groupsNow.find((g) => g.id === "front")?.limits?.max, 0.8, "front cap");
    b.row("light_group_list", "read", `front: max ${pct(groupsNow.find((g) => g.id === "front")!.limits!.max!)}, master ${pct(groupsNow.find((g) => g.id === "front")!.effectiveLevel!)}`);
    verified([capRow]);

    // on the wire: the moved fixtures now show the look at their new addresses, and their old addresses are dark
    const bar2 = moves.find((x) => x.id === "bar-2")!;
    const spot2 = moves.find((x) => x.id === "spot-2")!;
    const wheel = channelsAt(node.readout(), RIG.spots.first, 4)[2]; // the spot that did not move shows the Amber slot
    await node.waitForChannels({
      [bar2.to]: 255, [bar2.to + 1]: 255, [bar2.to + 2]: 154, [bar2.to + 3]: 60, [bar2.from]: 0,
      [spot2.to]: 128, [spot2.to + 1]: 128, [spot2.to + 2]: wheel, [spot2.to + 3]: 255, [spot2.from]: 0, [spot2.from + 1]: 0, [spot2.from + 2]: 0, [spot2.from + 3]: 0,
    });
    b.node(`U1.${bar2.to}–${bar2.to + 3} show the look, U1.${bar2.from} and U1.${spot2.from}–${spot2.from + 3} are dark, U1.${spot2.to}–${spot2.to + 3} show the look`);

    // the cap, tested for real: push the master to 100%, see what the node shows, put it back
    const washAddresses = Array.from({ length: RIG.washes.count }, (_, i) => RIG.washes.first + i * RIG.washes.step);
    const before = groupsNow.find((g) => g.id === "front")!.effectiveLevel!;
    await s.call("light_group_level", { id: "front", level: 1 });
    const testRow = b.row("light_group_level", "set", "front master 100% (test)");
    await node.waitFor((v) => washAddresses.every((a) => v[a - 1] === Math.round(255 * 0.8)), "the capped wash dimmers (204)");
    const capped = washAddresses.map((a) => node.readout()[a - 1]);
    b.node(`wash dimmers at master 100%: ${list([...new Set(capped.map(String))])}`);
    await s.call("light_group_level", { id: "front", level: before });
    const backRow = b.row("light_group_level", "set", `front master back to ${pct(before)}`);
    await node.waitFor((v) => washAddresses.every((a) => v[a - 1] === Math.round(255 * before)), "the wash dimmers back at their master level");
    const restored = washAddresses.map((a) => node.readout()[a - 1]);
    b.node(`wash dimmers back at master ${pct(before)}: ${list([...new Set(restored.map(String))])}`);
    verified([testRow, backRow]);
    const levelBack = (await s.call<Group[]>("light_group_list")).find((g) => g.id === "front")!.effectiveLevel;
    expectEqual(levelBack, before, "front master restored");
    b.row("light_group_list", "read", `front master ${pct(levelBack!)} again`);

    const channelsNow = await s.call<ChannelInfo[]>("light_venue_fixture_channels");
    const strobeChannels = channelsNow.flatMap((f) => f.channels.filter((c) => c.attribute === "strobe").map((c) => `${f.id}:${c.name}`));
    b.row("light_venue_fixture_channels", "read", `${strobeChannels.length} strobe channels among ${channelsNow.length} fixtures`);
    const lintAfter = await s.call<{ ok: boolean; issues: { level: string }[] }>("light_show_lint");
    const problems = lintAfter.issues.filter((x) => x.level !== "info");
    if (problems.length) throw new Error(`The lint reports problems after the fixes: ${JSON.stringify(problems)}`);
    b.row("light_show_lint", "read", `${problems.length} warnings or errors`);
    final.fixtures = patched;
    b.say([
      `Fixed and checked. ${moves.map((x) => `${x.name} moved from ${x.from} to ${x.to}`).join(", ")}: I previewed each move first with a dry run, applied it, and read the patch back from the server. On the node the look now shows at U1.${bar2.to} and U1.${spot2.to}, and the old addresses (U1.${bar2.from} and U1.${spot2.from}–${spot2.from + 3}) read zero.`,
      `The “${rulesNow.show[0].name}” rule is in the show (read back), and the Front wash group is capped at ${pct(0.8)}.`,
      `I tested the cap on the wire rather than trusting the setting: with the master pushed to 100% the four wash dimmers read ${list([...new Set(capped.map(String))])} on the node (${pct(capped[0] / 255)} of full, so the cap holds). I put the master back to ${pct(before)}, and they read ${list([...new Set(restored.map(String))])} again.`,
      `The lint finds no warnings or errors. I could only read the strobe rule back, not test it on the node: ${strobeChannels.length === 0 ? `none of the ${channelsNow.length} fixtures has a strobe channel, so the rule has nothing to hold back yet` : `${strobeChannels.length} strobe channels exist`}.`,
    ]);
    finish(b);
  }

  // ───────────────────────── Step 7 · the crew sheet ─────────────────────────
  {
    const b = new StepBuilder("sheet", "The sheet for the crew", "perfect. now a sheet i can forward to the crew: patch, cue sheet, and the opening board if you can");
    const fixtures = await s.call<Fixture[]>("light_venue_fixture_list");
    b.row("light_venue_fixture_list", "read", `${fixtures.length} fixtures`);
    const cues = await s.call<string>("light_export_cuesheet", { setlist: final.setlistId });
    b.row("light_export_cuesheet", "read", `${cues.split("\n").filter((l) => l.startsWith("## ")).length} songs`);
    const boardSongs = [{ id: "opening", title: "Opening" }];
    const boards: string[] = [];
    for (const song of boardSongs) {
      boards.push(await s.call<string>("light_export_board", { song: song.id }));
      b.row("light_export_board", "read", `storyboard of ${song.title} (SVG)`);
    }
    const titles = ["Opening", "Ballad", "Finale"];
    for (const t of titles) if (!cues.includes(`## ${t}`)) throw new Error(`The cue sheet lacks ${t}`);
    if (boards.some((x) => !x.startsWith("<svg"))) throw new Error("A board is not an SVG");
    const patchRows = [...fixtures].sort((x, y) => x.address - y.address);
    const patchTable = ["| Fixture | Model | Mode | Universe | Address | Channels | Role |", "|---|---|---|--:|--:|--:|---|", ...patchRows.map((f) => `| ${f.name} | ${f.manufacturer} ${f.model} | ${f.mode} | ${f.universe} | ${f.address} | ${f.channels} | ${f.role} |`)].join("\n");
    // the sheet's patch is the server's: every row is checked against the list it was built from
    for (const f of patchRows) if (!patchTable.includes(`| ${f.name} | `) || !patchTable.includes(`| ${f.address} |`)) throw new Error(`The patch table lacks ${f.name}`);
    const doc: Step["document"] = [
      { kind: "markdown", title: "Patch (built from light_venue_fixture_list)", content: patchTable },
      { kind: "markdown", title: "Cue sheet (light_export_cuesheet, as returned)", content: cues.trim() },
      ...boardSongs.map((song, i): { kind: "markdown" | "svg"; title: string; content: string } => ({ kind: "svg", title: `${song.title} board (light_export_board, as returned)`, content: boards[i] })),
    ];
    b.document = doc;
    b.say([
      `Here it is. The patch table is built from the fixture list I just read (${fixtures.length} fixtures, addresses as corrected), the cue sheet is the server's own export for the setlist “Showcase night” (${titles.length} songs, with their sections, cues and looks), and the board is the storyboard it draws for Opening, each section in the colours of its look: a blue-violet that breathes, flat amber, a pink and cyan checkerboard.`,
      "Both exports are ready to copy into a message or print. Nothing in the show was changed for this.",
    ]);
    finish(b);
  }

  // ───────────────────────── Step 8 · before the doors open ─────────────────────────
  {
    const b = new StepBuilder("doors", "Before the doors open", "last bits before doors. add a checkerboard look in the opening colours, a slow breathing blue for the ballad, and a colourful pop one, pink cyan yellow green, then switch to it so i can see it. dim the floor bars to 40 % and the back spots to 70 %. save how it is now as a snapshot called Doors open and use it when the show starts. note that spot 2 needs a new gel, and that the ballad should fade over 8 bars. put my pad controller (notes 36, 37, 38 on channel 1) on the three main looks. then back it all up");
    const more = [
      { id: "checker", name: "Checker", technique: { kind: "damier", colors: [COLOURS.opening, COLOURS.ballad], block: 2 } },
      { id: "breathe", name: "Breathe", technique: { kind: "respiration", colors: [COLOURS.ballad, "#7a3cff"], steps: 8, depth: 0.5 } },
      { id: "pop", name: "Pop", technique: { kind: "palette", colors: [COLOURS.finale, "#00d4ff", "#ffe600", "#7cff4a"], block: 2 } },
    ];
    const lookRows: ToolRow[] = [];
    for (const l of more) lookRows.push((await write(b, "light_look_put", { look: { id: l.id, name: l.name, canvas: "stage", technique: l.technique } }, () => `${l.id}: ${l.technique.kind}`)).row);
    const dims = [{ id: "floor", level: 0.4 }, { id: "back", level: 0.7 }];
    for (const d of dims) {
      const done = await write<{ effectiveLevel: number }>(b, "light_group_level", d, (r) => `${d.id} master ${pct(r.effectiveLevel)}`);
      expectEqual(done.reply.effectiveLevel, d.level, `${d.id} level`);
    }
    const snap = await write<{ id: string }>(b, "light_snapshot_save", { name: "Doors open" }, (r) => `snapshot “Doors open” (${r.id})`);
    const startup = await write(b, "light_show_settings_set", { startupSnapshot: snap.reply.id }, () => "started with “Doors open”");
    const noteRows: ToolRow[] = [];
    const notes = [{ collection: "fixtures", id: "spot-2", notes: "New gel needed before doors" }, { collection: "songs", id: "ballad", notes: "Fade over 8 bars" }];
    for (const n of notes) noteRows.push((await write(b, "light_notes_set", n, () => `${n.collection.slice(0, -1)} ${n.id}`)).row);
    const pads = [{ number: 36, look: "opening" }, { number: 37, look: "ballad" }, { number: 38, look: "finale" }];
    const padRows: ToolRow[] = [];
    for (const pad of pads) padRows.push((await write(b, "light_midi_mapping_put", { mapping: { id: `pad-${pad.number}`, label: `Pad ${pad.number}: ${pad.look[0].toUpperCase()}${pad.look.slice(1)}`, input: { type: "note", channel: 1, number: pad.number }, mode: "trigger", on: { command: "look.go", args: { id: pad.look } } } }, () => `note ${pad.number} → ${pad.look}`)).row);
    const backup = await write<{ file?: string; name?: string }>(b, "light_backup_create", { label: "before-doors" }, () => "backup “before-doors”");
    // the live page gets a button for every look, so it is generated again from the show (the pad label as before)
    const generated = await write<{ id: string; widgets: { id: string; kind: string; label?: string; target?: string; y: number }[] }>(b, "light_dashboard_generate", {}, (r) => `${r.widgets.filter((w) => w.kind === "look").length} look buttons`);
    // the generated page is filled out: the grand master, a snapshot button, a live preview beside the group faders
    const faderRow = Math.min(...generated.reply.widgets.filter((w) => w.kind === "group-fader").map((w) => (w as { y: number }).y));
    const extra = [
      { id: "master", kind: "grand-master", x: 3, y: faderRow, w: 1, h: 4 },
      { id: "snap-doors", kind: "snapshot", target: snap.reply.id, label: "Doors open", x: 4, y: faderRow, w: 2, h: 1 },
      { id: "stage-preview", kind: "preview", x: 4, y: faderRow + 1, w: 5, h: 3 },
    ];
    const dashboard = { ...generated.reply, widgets: [...generated.reply.widgets.map((w) => (w.kind === "xy" ? { ...w, label: "Back spots" } : w.kind === "look" && w.target ? { ...w, color: LOOK_BUTTON_COLOURS[w.target] } : w)), ...extra] };
    const relabelled = await write(b, "light_dashboard_put", { dashboard }, () => "pad labelled “Back spots”");

    // the pop look goes on last, once the snapshot has kept the state with Opening playing
    const openingStop = await write(b, "light_look_stop", { id: "opening" }, () => "Opening stopped");
    const popGo = await write(b, "light_look_go", { id: "pop" }, () => "Pop started");

    // read back
    const looksNow = await until(() => s.call<{ id: string; name: string; active?: boolean }[]>("light_look_list"), (got) => (more.every((l) => got.some((x) => x.id === l.id)) ? undefined : "new looks not listed yet"), "looks read back");
    expectEqual(looksNow.filter((x) => x.active).map((x) => x.id), ["pop"], "the looks that are playing");
    b.row("light_look_list", "read", `${looksNow.length} looks, only Pop playing`);
    verified([...lookRows, openingStop.row, popGo.row]);
    // on the node the washes and bars show several colours, not one: count the distinct colours of the eight fixtures
    const colours = await until(async () => {
      const view = node.readout();
      const washes = Array.from({ length: RIG.washes.count }, (_, i) => channelsAt(view, RIG.washes.first + i * RIG.washes.step, 5).slice(1, 4).join("/"));
      const bars = Array.from({ length: RIG.bars.count }, (_, i) => channelsAt(view, RIG.bars.first + i * RIG.bars.step, 4).slice(1, 4).join("/"));
      return new Set([...washes, ...bars]);
    }, (got) => (got.size >= 3 ? undefined : `only ${got.size} distinct colours on the node`), "Pop on the node");
    b.node(`the washes and bars show ${colours.size} different colours`);
    const snaps = await s.call<{ id: string; name: string }[]>("light_snapshot_list");
    expectEqual(snaps.find((x) => x.id === snap.reply.id)?.name, "Doors open", "snapshot name");
    const settings = await s.call<{ startupSnapshot?: string | null }>("light_show_settings");
    expectEqual(settings.startupSnapshot, snap.reply.id, "startup snapshot");
    b.row("light_snapshot_list", "read", "“Doors open” saved, used at startup");
    verified([snap.row, startup.row]);
    const found = JSON.stringify(await s.call("light_notes_search"));
    for (const n of notes) if (!found.includes(n.notes)) throw new Error(`The note “${n.notes}” is not found by the notes search`);
    b.row("light_notes_search", "read", `${notes.length} notes found`);
    verified(noteRows);
    const mappings = await s.call<{ id: string; on?: { command: string; args?: { id?: string } } }[]>("light_midi_mapping_list");
    for (const pad of pads) expectEqual(mappings.find((m) => m.id === `pad-${pad.number}`)?.on?.args?.id, pad.look, `mapping of note ${pad.number}`);
    b.row("light_midi_mapping_list", "read", `${mappings.length} mappings: notes 36, 37, 38 → three looks`);
    verified(padRows);
    const backups = JSON.stringify(await s.call("light_backup_list"));
    if (!backups.includes("before-doors")) throw new Error("The backup list does not show “before-doors”");
    b.row("light_backup_list", "read", "“before-doors” is in the list");
    verified([backup.row]);
    const dashboards = await s.call<{ id: string; widgets: { kind: string; target?: string; label?: string }[] }[]>("light_dashboard_list");
    const live = dashboards.find((d) => d.id === dashboard.id);
    const targets = live?.widgets.filter((w) => w.kind === "look").map((w) => w.target).sort();
    expectEqual(targets, ["ballad", "breathe", "checker", "finale", "opening", "pop"], "look buttons on the dashboard");
    expectEqual(live?.widgets.find((w) => w.kind === "xy")?.label, "Back spots", "pad label");
    b.row("light_dashboard_list", "read", `${live!.widgets.length} widgets, ${targets!.length} look buttons`);
    verified([generated.row, relabelled.row]);
    b.say([
      `Done. Three new looks: Checker (a checkerboard of the Opening amber and the Ballad blue), Breathe (a slow blue that breathes) and Pop (pink, cyan, yellow and green), and the live page has a button for each of the ${targets!.length} looks. Pop is running on its own (I stopped Opening first): on the simulated light the washes and bars now show ${colours.size} different colours.`,
      "The tool replied 40 % for the floor bars and 70 % for the back spots (these two were set, not read back). The live page now has a fader for each group, plus the grand master, a Doors open button and a live preview of the rig. The state as it is now is saved as the snapshot “Doors open”, and the show starts from it. Spot 2 carries the note about its gel, and the Ballad one about its 8-bar fade. Notes 36, 37 and 38 on channel 1 start Opening, Ballad and Finale, and there is a backup called “before-doors”.",
      "I cannot press your pad from here: play each note once and the look should start.",
    ]);
    finish(b);
  }

  // ───────────────────────── Step 9 · the stage plan ─────────────────────────
  {
    const b = new StepBuilder("stage", "Put the rig on the stage plan", "now put the lights on the stage plan: washes along the front, the bars across the middle and the back spots hung at the back. the stage is 10 metres wide and 6 deep");
    const zone = await write<{ id: string }>(b, "light_stage_zone_put", { zone: { id: "stage", name: "Stage", type: "stage", polygon: [[-5, 0], [5, 0], [5, 6], [-5, 6]] } }, () => "zone “Stage”, 10 × 6 m");
    const all = await s.call<(Fixture & { position?: { x: number; y: number; z: number } })[]>("light_venue_fixture_list");
    const idsOf = (role: string): string[] => all.filter((f) => f.role === role).map((f) => f.id);
    const placements = [{ role: "front", name: "Front washes", edge: "front" }, { role: "floor", name: "Floor bars", edge: "middle" }, { role: "back", name: "Back spots", edge: "back", height: 5 }];
    const placedRows: ToolRow[] = [];
    for (const p of placements) placedRows.push((await write(b, "light_venue_fixture_arrange", { fixtures: idsOf(p.role), zone: "stage", edge: p.edge, ...(p.height ? { height: p.height } : {}) }, () => `${p.name}: ${p.edge === "middle" ? "across the middle" : `along the ${p.edge}`}`)).row);
    const after = await s.call<(Fixture & { position?: { x: number; y: number; z: number } })[]>("light_venue_fixture_list");
    for (const f of after) if (!f.position) throw new Error(`${f.name} has no position after the arrangement`);
    const front = after.filter((f) => f.role === "front").map((f) => f.position!.x);
    const back = after.filter((f) => f.role === "back");
    if (!(front[0]! < front[front.length - 1]!)) throw new Error("The front washes are not spread across the stage");
    b.row("light_venue_fixture_list", "read", `${after.length} fixtures with a position; back spots hung at ${back[0]!.position!.z} m`);
    verified([zone.row, ...placedRows]);
    b.say([
      `The stage is a 10 × 6 m zone. The four washes are spread along the front edge, the two bars across the middle and the two spots at the back, hung at ${back[0]!.position!.z} m. The fixture list now gives every one of the ${after.length} fixtures a position.`,
      "The stage plan on the live and venue pages draws them where they are, in the colour they are sending, and the 3D view uses the same positions.",
    ]);
    finish(b);
  }

  const allRows = steps.flatMap((step) => step.blocks.flatMap((block) => (block.kind === "tools" ? block.rows.filter((row) => !row.node) : [])));
  const total = (badge: Badge): number => allRows.filter((row) => row.badge === badge).reduce((sum, row) => sum + row.count, 0);
  if (process.env.DOCS_DEBUG_CALLS) {
    const rec: Record<string, number> = {};
    for (const c of s.calls) rec[c.tool] = (rec[c.tool] ?? 0) + 1;
    for (const r of allRows) rec[r.tool] = (rec[r.tool] ?? 0) - r.count;
    console.log("unlisted:", JSON.stringify(Object.fromEntries(Object.entries(rec).filter(([, n]) => n !== 0))));
  }
  return { steps, facts: { tools: s.toolNames.length, toolListBytes: s.toolListBytes, instructionsChars: s.instructionsLength, toolCalls: s.calls.length, listedCalls: allRows.reduce((sum, row) => sum + row.count, 0), verifiedWrites: total("verified"), writesSetOnly: total("set") } };
}
