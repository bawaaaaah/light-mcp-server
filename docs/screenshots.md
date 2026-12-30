# How the documentation images are made

Every image of the [dashboard guide](ui/README.md) and of the [example conversation](examples/conversation.md) comes from one script:

```bash
npm run docs:screenshots                 # everything
npm run docs:screenshots -- --list       # the names
npm run docs:screenshots -- ui-venue     # only some images (several names allowed)
npm run docs:screenshots -- conversation # the whole conversation (all steps, both themes)
npm run docs:screenshots -- ui           # all the dashboard pages
```

Names: `conversation`, `conversation-<step>` (`setup`, `opening`, `front-level`, `songs`, `check`, `fix`, `sheet`, `doors`, `stage`), `ui`, `ui-<page>`. The conversation is always played in full, because the dashboard pages show the state it leaves; the names only choose which images are written. `manifest.json` and `docs/examples/conversation.md` are always rewritten, and the image check always runs.

## What it does

1. **Checks its prerequisites** at start: Node 22.6 or later, `tsx`, the built dashboard (`web/dist`, from `npm run build -w web`) and a Chromium.
2. **Starts a simulated Art-Net node** (`scripts/docs-screenshots/simulator.ts`). It speaks the real protocol: it answers ArtPoll and receives ArtDmx, with the codecs of the server. Its readout refreshes on a timer, like a real device, so every check **polls** it until the expected values show, with a time limit.
3. **Starts the real server** (`light serve`) on free ports, with its own temporary data folder, and the node as its only output. The folder is removed at the end, also on Ctrl-C.
4. **Plays the conversation** as a real MCP client (`mcp-session.ts`, the MCP SDK over HTTP). The user messages and the assistant's comments are written by hand in `scenario.ts`; everything else (tool names, arguments, figures, names) comes from real replies. The script **stops with an error** if a tool fails or if a value read back differs from what a comment claims.
5. **Renders each step** as a neutral chat page (light and dark) and screenshots it.
6. **Screenshots the dashboard** (1440 px wide, device scale factor 2) on the state the conversation left, and fails if the text it expects on a page is missing.
7. **Writes** `docs/screenshots/*.png`, `docs/screenshots/manifest.json` (the alternative text of every image) and `docs/examples/conversation.md`, then **checks every image in `README.md` and `docs/**/*.md`**: it must exist and its alternative text must equal the manifest.

## Vocabulary

In the tool tables of the conversation, **written, then read back** means the server's own list, or the simulated node, showed the value afterwards. **Set (not read back)** would mark a write nobody read back (there is none in this conversation). **Dry run** is a call that writes nothing.

## Prerequisites and environment

- The Chromium already installed is used; do not run `playwright install`. The script looks at `DOCS_CHROMIUM`, then at the Playwright default, then at `/opt/pw-browsers/chromium`.
- No hardware, no network: everything runs on `127.0.0.1` and `127.0.0.2` (the node).
- The server starts with `x-light-lang: en` so replies, the cue sheet and the board are in English.

## What varies between runs

Nothing in the conversation images is random. In the dashboard images, the date of the show, frame and packet counters, the recent activity, the MIDI timing figures and the port on the AI connection page change at every run (see [the guide](ui/README.md#things-that-vary-between-runs)). Some words come from the product's French built-in data (the dashboard tab “Principal”, the theme examples on the Show page).
