# Live

The page used during a show. Everything is one touch away.

![Live page of the Showcase night show: the safety bar (Neutral panic, Blackout, Tap, tempo 124, Stop all), six look buttons, each in its own colour, with Pop lit in bright green, a Doors open snapshot button, faders for the Front wash (60%, range 0 to 80%), Floor bars (40%) and Back spots (70%) groups and the grand master, a live stage preview of the eight fixtures, and the moving-head pad labelled Back spots.](../screenshots/ui-live.png)

Hovering a look shows what it will do before it is launched:

![Live page with the pointer over the Finale look: a hover preview shows what it would do on each of the eight fixtures, pink and cyan alternating in pairs, while the six coloured look buttons stay in place and Pop stays lit.](../screenshots/ui-live-preview.png)

Right-click a look button (long-press on a tablet) to edit it in place: its colour, label, mode, exclusive group and MIDI note:

![Live page after a right-click on the Checker look button: its menu shows a preview of the look on the eight fixtures (orange and blue squares), the label, a palette to colour the button, the mode (on / off latch), the exclusive group, the two-press confirm option and MIDI learn.](../screenshots/ui-live-menu.png)

## What you see

- The safety bar: **Neutral panic** recalls the show's safe state (a Blackout here, since none is set), **Blackout**, **Tap** with the tempo and 🎤 (tempo from the microphone), **Stop all**, and ◀ ▶ to step through the songs.
- **Looks**: one press starts a look, and the lit one is playing. With *Preview before launch* (on by default on touch screens) a press first shows a preview, then Start or Cancel. *Hover preview* shows a look under the mouse. *Flash-free previews* freezes fast flashes in previews only, never on stage.
- Each group has a DCA fader: **Front wash** at 60 %, **Floor bars** at 40 % and **Back spots** at 70 %. On Front wash, the red tick and `0–80 %` are the group's own limit, set in step 6 of the [example conversation](../examples/conversation.md), so the fader cannot push it past 80 %. **M** mutes it and **F** flashes it while held.
- **Doors open** is a snapshot button, **Grand master** scales everything, and the preview draws the eight fixtures with the colours they are sending now.
- The moving-head **pad** (Back spots) aims pan and tilt; 💾 saves the position under a name. **Return to rest** glides the heads home. **Hand back** releases the strongest layer holding them, and is greyed out here because only the rest position is left. **Heads free ▾** in the top bar freezes every moving head, for example while someone works near the rig.
- **Stage plan** shows the output on a top, face or 3D view, even on standby, to rehearse without the rig. **Gamepad** drives the heads with a game controller. ⛶ goes full screen with the screen kept awake, and ✎ edits the layout (undo, redo, *Generate from the show*).
- The dashboard shown is the one generated from the show; the product calls its first tab “1. Principal”, in French.

## Good to know

The BPM field is narrow at this width and shows `124.0` cut short. That is how the page lays out at 1440 px.

[← Dashboard guide](README.md)
