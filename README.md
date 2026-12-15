[![M8ven Score](https://m8ven.ai/badge/mcp/bawaaaaah-light-mcp-server-1ese9f)](https://m8ven.ai/mcp/bawaaaaah-light-mcp-server-1ese9f?s=readme)
# light-mcp-server

Open-source DMX lighting controller (Art-Net 4, sACN, DMX USB) that an AI assistant can operate **within the rules you set**. Everything (a dashboard button, a MIDI note from Ableton, an OSC message, a song's timeline, the `light` CLI, or one of the 270-plus MCP tools) goes through **one command layer**: same rights, same safety rules, same activity log. Bring an existing QLC+ show, run it from a tablet, and let an assistant patch the rig, check it against the venue's notes and fix what is wrong, with a dry run first.

> **Status: in development (v0).** Install and first steps: [`docs/install.md`](docs/install.md) (sources, Docker; in French) or [`docs/install-npm.md`](docs/install-npm.md) (the `@bawaaaaah/light-mcp-server` package on GitHub Packages; image `ghcr.io/bawaaaaah/light-mcp-server`; in French). A menu-bar app starts and watches the server on a Mac ([`macos/README.md`](macos/README.md)) and in the Windows notification area ([`windows/README.md`](windows/README.md)).

## Ask your assistant
Connected over MCP, an assistant can set up a rig, write looks and songs, check the show against a message from the venue, fix what is wrong (previewing each change with a dry run, then reading the result back from the node) and produce a sheet for the crew. Below, the check step: the assistant reads the show without changing anything and sorts each request into OK, to fix or missing. The [whole conversation](docs/examples/conversation.md) lists every tool call.

<a href="docs/examples/conversation.md"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/conversation-5-check-dark.png"><img alt="Chat, step 5, Check against the venue&#x27;s message. The person writes: “got this from the venue, can you check it against what we have? don&#x27;t change anything, just tell me what&#x27;s ok, what&#x27;s wrong and what&#x27;s missing”. It pastes a message from the venue (7 lines). The assistant calls light_venue_fixture_list, light_group_list, light_rule_list, light_setlist_list, light_venue_patch_check, light_show_lint and answers: “Nothing changed, this was read-only. Compared with what is in the show:”" src="docs/screenshots/conversation-5-check-light.png" width="760"></picture></a>

And the colourful part, once the show is checked: the assistant adds a checkerboard, a breathing blue and a pop look, snapshots the state, maps three MIDI pads and takes a backup.

<a href="docs/examples/conversation.md"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/conversation-8-doors-dark.png"><img alt="Chat, step 8, Before the doors open. The person writes: “last bits before doors. add a checkerboard look in the opening colours, a slow breathing blue for the ballad, and a colourful pop one, pink cyan yellow green, then switch to it so i can see it. dim the floor bars to 40 % and the back spots to 70 %. save how it is now as a snapshot called Doors open and use it when the show starts. note that spot 2 needs a new gel, and that the ballad should fade over 8 bars. put my pad controller (notes 36, 37, 38 on channel 1) on the three main looks. then back it all up”. The assistant calls light_look_put x3, light_group_level x2, light_snapshot_save, light_show_settings_set, light_notes_set x2, light_midi_mapping_put x3, light_backup_create, light_dashboard_generate, light_dashboard_put, light_look_stop, light_look_go, light_look_list, light_snapshot_list, light_notes_search, light_midi_mapping_list, light_backup_list, light_dashboard_list and answers: “Done. Three new looks: Checker (a checkerboard of the Opening amber and the Ballad blue), Breathe (a slow blue that breathes) and Pop (pink, cyan, yellow and green), and the live page has a button for each of the 6 looks. Pop is running on its own (I stopped Opening first): on the simulated light the washes and bars now show 4 different colours.”" src="docs/screenshots/conversation-8-doors-light.png" width="760"></picture></a>

The example is replayed by a scripted MCP client, with no language model in the loop: the messages and comments are hand-written, but every tool call and every figure is real, run against the real server driving a simulated Art-Net node, and the script stops if a value it reads back differs from what a comment claims ([how it is made](docs/screenshots.md)).

## The dashboard at a glance
A real-time web dashboard for desktop, tablet and phone: your own pages of look buttons, faders and pads, every DMX value in plain view, the patch, the songs. Select a screenshot to open its page of the [dashboard guide](docs/ui/README.md). The dashboard has a dark theme only.

<a href="docs/ui/live.md"><img alt="Live page of the Showcase night show: the safety bar (Neutral panic, Blackout, Tap, tempo 124, Stop all), six look buttons, each in its own colour, with Pop lit in bright green, a Doors open snapshot button, faders for the Front wash (60%, range 0 to 80%), Floor bars (40%) and Back spots (70%) groups and the grand master, a live stage preview of the eight fixtures, and the moving-head pad labelled Back spots." src="docs/screenshots/ui-live.png" width="380"></a> <a href="docs/ui/live.md"><img alt="Live page with the pointer over the Finale look: a hover preview shows what it would do on each of the eight fixtures, pink and cyan alternating in pairs, while the six coloured look buttons stay in place and Pop stays lit." src="docs/screenshots/ui-live-preview.png" width="380"></a>
<a href="docs/ui/live.md"><img alt="Live page after a right-click on the Checker look button: its menu shows a preview of the look on the eight fixtures (orange and blue squares), the label, a palette to colour the button, the mode (on / off latch), the exclusive group, the two-press confirm option and MIDI learn." src="docs/screenshots/ui-live-menu.png" width="380"></a> <a href="docs/ui/console.md"><img alt="DMX console, universe 1: one strip of faders per patched fixture showing the values being sent by the Pop look, with varied red, green and blue levels on the washes and bars." src="docs/screenshots/ui-console.png" width="380"></a>
<a href="docs/ui/venue.md"><img alt="Venue page, Live stage section: a top view of the eight fixtures in a row, each drawn in the colour it is sending now (pink and cyan washes, olive bars, amber spots), with the view buttons Top, Front and 3D and the options to place fixtures, move zones and aim the moving heads." src="docs/screenshots/ui-venue-stage.png" width="380"></a> <a href="docs/ui/venue.md"><img alt="Venue page, Live stage section in the 3D view: the stage as a lit floor seen in perspective, the four front washes in pink and cyan along its front edge, the two bars in olive across the middle and the two back spots in amber hung at the back, with their beams." src="docs/screenshots/ui-venue-stage-3d.png" width="380"></a>
<a href="docs/ui/show.md"><img alt="Show page, looks and groups: the six looks Opening, Ballad, Finale, Checker, Breathe and Pop with their techniques, and the groups Front wash, Floor bars and Back spots." src="docs/screenshots/ui-show-looks.png" width="380"></a> <a href="docs/ui/songs.md"><img alt="Songs page: Opening at 124 BPM (Joy), Ballad at 68 BPM (Calm) and Finale at 132 BPM (Party), each with its sections and cues, and the setlist Showcase night." src="docs/screenshots/ui-songs.png" width="380"></a>

## Highlights
- **An AI with guard-rails.** Over 270 MCP tools plus MCP resources. Rules can target the assistant ("it may not launch a look above 60 % UV"); a change can be previewed with `show.diff` or proposed for a human to apply; the assistant's live adjustments stay off until the operator allows them; the activity log says who did what.
- **One command layer** shared by the dashboard, MIDI, OSC, MCP, song timelines, the CLI and the SDK: no surface bypasses the rules of another.
- **Bring your QLC+ show.** Imports `.qxw` workspaces and `.qxf` fixture definitions, rebuilds looks, faders and MIDI mappings, and self-tests the result. A standby mode lets QLC+ keep the network until you take over ([`docs/bascule-qlc.md`](docs/bascule-qlc.md), in French).
- **Output:** Art-Net 4 with node discovery, sACN, and DMX USB (Open DMX, USB Pro). Up to 16 universes.
- **Venue, stage and canvas:** write an effect once on an abstract canvas, render it on each venue's rig. Zones, heights, orientations and roles are readable by the AI.
- **Looks and effects:** step techniques (checkerboard, rotating palette, masks, storm…) and waveform effects, with attack and cadence locked to the BPM; moving heads with pan/tilt, aim at a zone and guided calibration.
- **Groups like DCAs:** sub-groups, proportional master, exclusivity, limits.
- **Safety rules:** forbidden modes, UV maximum, protected zones, no-intensity scenes, strobe policy, a neutral Panic and Blackout; "Check the show" flags address overlaps and missing definitions.
- **Tempo and sync:** MIDI (local and RTP-MIDI, Trigger / Latch / Momentary modes, feedback), MIDI clock, AbleSet, tap tempo; Ableton MIDI Effect Rack export.
- **Songs and setlists:** sections, cues and a timeline, a cue sheet for the crew and an SVG storyboard.
- **Like a lighting console:** shows, daily backups, previous versions and recoverable deletions; users and roles (PIN, password, security keys, OAuth for claude.ai) enforced in the dashboard and over MCP; text-file data (git-friendly), `.lightshow` archives, a `light` CLI, a script SDK and plugins.
- Architecture shared with [bawaaaaah/wing-mcp-server](https://github.com/bawaaaaah/wing-mcp-server): Node/TypeScript, a generic `core/` and a `light` plugin.

## Quick start
Requires Node 22.6 or later.

```bash
git clone https://github.com/bawaaaaah/light-mcp-server.git && cd light-mcp-server
npm install                       # more on native modules and npm 12: docs/install.md (French)
npm run build && npm start        # http://localhost:8790 ; MCP at /mcp
npm run light -- token            # the authentication token (never written to the logs)
```
Sign in to the dashboard with that **token**, with a **security key** (YubiKey, passkey; through `localhost` or the public HTTPS address only), or with the **PIN or password** of a user picked from the list. Users are managed in **Settings**. The port and the listening interface are set in `data/machine/config.json` (`server.port`, `server.host`): see [install.md](docs/install.md#port-et-interface-réseau).

## Connect an MCP client
The server speaks MCP over **streamable HTTP** at `/mcp`, with the token in an `Authorization: Bearer` header. The token carries the administrator's rights, and the show's rules apply to the assistant as they do to the dashboard. The **AI connection** page ([guide](docs/ui/connect.md)) shows the address, the token and the steps for each client.

```bash
claude mcp add --transport http light http://<machine>:8790/mcp \
  --header "Authorization: Bearer YOUR_TOKEN"
```

Claude Desktop: Settings → Connectors → Add custom connector, with the address and the header. If your version has no header field, go through `mcp-remote`:

```json
{
  "mcpServers": {
    "light": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://lumiere.example.com/mcp", "--header", "Authorization: Bearer YOUR_TOKEN"]
    }
  }
}
```

Local stdio (the client starts its own server, no network, no token):

```bash
claude mcp add light -- node /path/to/light-mcp-server/dist/cli/main.js serve --stdio --no-http
```

Not while the HTTP server runs on the same data: the show would have two writers.

From outside the local network, and for claude.ai: [remote access](docs/remote-access.md).

## More
- [Dashboard guide](docs/ui/README.md): one page per tab.
- [Example conversation](docs/examples/conversation.md).
- [How the screenshots are made](docs/screenshots.md): `npm run docs:screenshots`.
- License: [LICENSE](LICENSE).
- Project documents (in French): [handoff](docs/HANDOFF.md), [roadmap](docs/roadmap.md), [architecture](docs/architecture.md), [specifications](docs/specs/), [decisions](docs/decisions.md).
