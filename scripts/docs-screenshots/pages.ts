/**
 * The dashboard captures. They are taken after the conversation, on the state it left, with the Chromium already installed.
 * Every capture names a text that must be on the page: when a page or a title is renamed or removed, the run fails and says which.
 * The interface has a dark theme only (no light one exists in its style sheet), so there is one image per capture.
 */
import { chromium, type Page } from "@playwright/test";
import { chromiumPath, TOKEN } from "./runtime.js";

export interface PageShot {
  name: string;
  /** The address fragment of the page. */
  hash: string;
  /** A text that must be visible once the page has loaded. */
  expect: string;
  /** Click this tab (button text) before the capture. */
  tab?: string;
  /** Scroll so that this text is at the top of the capture. */
  scrollTo?: string;
  /** Move the pointer over the button with this text once the page is settled (the hover preview of a look shows then). */
  hover?: string;
  /** Right-click the button with this text once the page is settled (the look's menu opens). */
  rightClick?: string;
  /** Press the button with this text after the scroll (a view switch such as 3D), then wait for it to draw. */
  press?: string;
  /** Height of the capture in CSS pixels (the width is 1440). */
  height: number;
  /** What the image shows, word for word: it is the alternative text used in the documentation. */
  alt: string;
}

export const PAGE_SHOTS: PageShot[] = [
  { name: "live", hash: "live", expect: "Neutral panic", height: 600, alt: "Live page of the Showcase night show: the safety bar (Neutral panic, Blackout, Tap, tempo 124, Stop all), six look buttons, each in its own colour, with Pop lit in bright green, a Doors open snapshot button, faders for the Front wash (60%, range 0 to 80%), Floor bars (40%) and Back spots (70%) groups and the grand master, a live stage preview of the eight fixtures, and the moving-head pad labelled Back spots." },
  { name: "live-preview", hash: "live", expect: "Neutral panic", hover: "Finale", height: 600, alt: "Live page with the pointer over the Finale look: a hover preview shows what it would do on each of the eight fixtures, pink and cyan alternating in pairs, while the six coloured look buttons stay in place and Pop stays lit." },
  { name: "live-menu", hash: "live", expect: "Neutral panic", rightClick: "Checker", height: 680, alt: "Live page after a right-click on the Checker look button: its menu shows a preview of the look on the eight fixtures (orange and blue squares), the label, a palette to colour the button, the mode (on / off latch), the exclusive group, the two-press confirm option and MIDI learn." },
  { name: "songs", hash: "songs", expect: "Showcase night", height: 560, alt: "Songs page: Opening at 124 BPM (Joy), Ballad at 68 BPM (Calm) and Finale at 132 BPM (Party), each with its sections and cues, and the setlist Showcase night." },
  { name: "show", hash: "show", expect: "Snapshots", height: 400, alt: "Show page, top: safe state, the startup snapshot Doors open, merge and glide settings, the Check the show and Automatic presets buttons, and the snapshot list with Doors open marked startup." },
  { name: "show-looks", hash: "show", expect: "Looks (6)", scrollTo: "Looks (6)", height: 560, alt: "Show page, looks and groups: the six looks Opening, Ballad, Finale, Checker, Breathe and Pop with their techniques, and the groups Front wash, Floor bars and Back spots." },
  { name: "venue", hash: "venue", expect: "Patch (8)", height: 640, alt: "Venue page, Patch tab: the eight patched fixtures with their colour dot, mode, universe and address (Front wash 1 to 4 at 1, 6, 11 and 16, Floor bar 1 and 2 at 31 and 36, Back spot 1 and 2 at 101 and 109), each marked To confirm." },
  { name: "venue-stage", hash: "venue", expect: "Live stage", scrollTo: "Live stage", height: 640, alt: "Venue page, Live stage section: a top view of the eight fixtures in a row, each drawn in the colour it is sending now (pink and cyan washes, olive bars, amber spots), with the view buttons Top, Front and 3D and the options to place fixtures, move zones and aim the moving heads." },
  { name: "venue-stage-3d", hash: "venue", expect: "Live stage", scrollTo: "Live stage", press: "3D", height: 720, alt: "Venue page, Live stage section in the 3D view: the stage as a lit floor seen in perspective, the four front washes in pink and cyan along its front edge, the two bars in olive across the middle and the two back spots in amber hung at the back, with their beams." },
  { name: "venue-rules", hash: "venue", expect: "No strobe", scrollTo: "Rules and limits", height: 620, alt: "Venue page, Rules and limits section: the locked engine rule Reset channel protection and the show rule No strobe, which forbids strobe ranges." },
  { name: "library", hash: "library", expect: "Library (4)", height: 560, alt: "Library page: the four fixture definitions, three Example models (LED Bar, Spot, Wash RGBW) used by the show and the built-in Generic dimmer." },
  { name: "console", hash: "console", expect: "Patched channels", height: 640, alt: "DMX console, universe 1: one strip of faders per patched fixture showing the values being sent by the Pop look, with varied red, green and blue levels on the washes and bars." },
  { name: "midi", hash: "midi", expect: "Mappings (3)", scrollTo: "Inputs", height: 520, alt: "MIDI page, lower part: the inputs list (none detected on this machine), the monitor of received messages (empty), and the three mappings: pads 36, 37 and 38 on channel 1 triggering the Opening, Ballad and Finale looks." },
  { name: "osc", hash: "osc", expect: "OSC", height: 450, alt: "OSC page, first entries: the search box and the address table of the OSC input with each address, its arguments and its description." },
  { name: "connect", hash: "connect", expect: "Connect an AI client (MCP)", height: 650, alt: "AI connection page: the MCP endpoint, the masked access token with Reveal and Copy buttons, the client picker with the Claude Code command, and the reverse proxy example." },
  { name: "import", hash: "import", expect: "Fixture definitions (.qxf)", height: 700, alt: "Import page: fixture definitions (4 in the library), QLC+ workspace import into the open show Showcase night, rebuilding into editable techniques, and the self-test." },
  { name: "files", hash: "files", expect: "Backups", height: 1080, alt: "Files page: the open show Showcase night, the shows list, new show form, the intention library with Calm, Joy and Party, and the backup buttons with the backup before-doors." },
  { name: "notes", hash: "notes", expect: "Notes", height: 300, alt: "Notes page: a search box and two notes, one on the fixture Back spot 2 and one on the song Ballad." },
  { name: "settings", hash: "settings", expect: "Art-Net nodes", height: 880, alt: "Settings page, top: DMX output with the Go on standby button, the Art-Net route of universe 1 sent to the discovered node Sim node at 127.0.0.2, and the node list." },
  { name: "account", hash: "account", expect: "My account", height: 340, alt: "My account page: signed in as Venue administrator with the token, and the form to create an administrator account." },
];

export async function takeShots(baseUrl: string, shots: PageShot[], outDir: string): Promise<void> {
  const browser = await chromium.launch({ executablePath: chromiumPath(), args: ["--no-sandbox"] });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, locale: "en-US", reducedMotion: "reduce" });
    await context.addInitScript(([token]) => { sessionStorage.setItem("token", token); localStorage.setItem("lang", "en"); }, [TOKEN]);
    const page = await context.newPage();
    await page.goto(baseUrl);
    await page.getByText("Neutral panic").first().waitFor({ timeout: 20_000 });
    for (const shot of shots) {
      await page.setViewportSize({ width: 1440, height: shot.height });
      await page.goto(`${baseUrl}/#${shot.hash}`);
      await settle(page, shot);
      await page.screenshot({ path: `${outDir}/ui-${shot.name}.png` });
    }
  } finally {
    await browser.close();
  }
}

async function settle(page: Page, shot: PageShot): Promise<void> {
  const need = async (text: string): Promise<void> => {
    try { await page.getByText(text, { exact: false }).first().waitFor({ timeout: 15_000 }); } catch { throw new Error(`Capture “${shot.name}”: the text “${text}” is not on the page #${shot.hash} any more (renamed or removed?)`); }
  };
  if (shot.tab) await page.getByText(shot.tab, { exact: true }).first().click();
  await need(shot.expect);
  if (shot.scrollTo) {
    const target = page.getByText(shot.scrollTo, { exact: false }).last(); // the last match: a tab of the same name can come first
    const y = await target.evaluate((el) => el.getBoundingClientRect().top + window.scrollY);
    await page.evaluate((top) => window.scrollTo(0, top), Math.max(0, y - 72));
  } else await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(700);
  if (shot.press) {
    await page.getByRole("button", { name: shot.press, exact: true }).first().click();
    await page.waitForTimeout(2500);
  }
  if (shot.rightClick) {
    await page.getByRole("button", { name: shot.rightClick, exact: true }).first().click({ button: "right" });
    await page.waitForTimeout(1200);
  }
  if (shot.hover) {
    await page.getByRole("button", { name: shot.hover, exact: true }).first().hover();
    await page.waitForTimeout(1500);
  }
}
