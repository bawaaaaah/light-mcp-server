import { expect } from "chai";
import { WidgetSchema } from "../src/plugins/light/dashboards/dashboards.js";
import { added, autoColored, clone, colorOf, confirmable, defaultSize, dragged, dropCell, holdable, holdableOffTrack, KINDS, minHeight, reach, EMPTY_ROWS_BELOW, stepDown, stepTaller, minimal, restored, neutral, pressable, settle, shared, SUB, targetListOf, targetRequired, type Dashboard, type Drag, type Widget, type WidgetKind } from "../web/src/dashboard-layout.js";

const widget = (id: string, x: number, y: number, w = 2, h = 1, more: Partial<Widget> = {}): Widget => ({ id, kind: "look", x, y, w, h, ...more });
/** A drag of the widget `w`, taken at (100, 100) px, on cells of 50 × 40 px. */
const drag = (w: Widget, mode: Drag["mode"]): Drag => ({ id: w.id, mode, x0: w.x, y0: w.y, w0: w.w, h0: w.h, px: 100, py: 100, cw: 50, rh: 40 });

describe("dashboard layout", () => {
  it("offers every kind once in the palette, each at a size that fits a dashboard", () => {
    // WidgetKind is derived from KINDS: a kind missing here is missing from the type, and the registry
    // (Record<WidgetKind, …>) would not compile with a kind the palette does not offer
    const every: Record<WidgetKind, true> = Object.fromEntries(KINDS.map((k) => [k, true])) as Record<WidgetKind, true>;
    expect(Object.keys(every)).to.have.length(KINDS.length); // no kind twice
    for (const k of KINDS) {
      const { w, h } = defaultSize(k);
      expect(w, k).to.be.within(1, 12);
      expect(h, k).to.be.at.least(1);
    }
    expect(defaultSize("look")).to.deep.equal({ w: 2, h: 1 }); // a button, by default
  });

  it("offers the kinds the server accepts, in the palette's order", () => {
    expect(WidgetSchema.shape.kind.options).to.deep.equal([...KINDS]);
  });

  it("copies a dashboard deeply: the copy kept for undo does not change with it", () => {
    const d: Dashboard = { id: "d", name: "D", columns: 12, widgets: [widget("a", 0, 0)] };
    const copy = clone(d);
    d.widgets[0]!.x = 3;
    expect(copy.widgets[0]!.x).to.equal(0);
  });

  describe("settle", () => {
    it("pushes what a widget lands on down, in cascade", () => {
      const ws = [widget("a", 0, 0), widget("b", 0, 1), widget("c", 1, 2), widget("d", 4, 0)];
      const moved = settle([{ ...ws[0]!, h: 2 }, ...ws.slice(1)], "a");
      expect(moved.map((w) => [w.id, w.y])).to.deep.equal([["a", 0], ["b", 2], ["c", 3], ["d", 0]]); // b under a, c under b, d untouched
    });

    it("leaves the widgets given as they are, and those that only touch", () => {
      const ws = [widget("a", 0, 0), widget("b", 2, 0), widget("c", 0, 1)];
      const out = settle(ws, "a");
      expect(out).to.deep.equal(ws);
      expect(out[0]).to.not.equal(ws[0]); // copies
    });

    it("stops on an unknown id", () => {
      const ws = [widget("a", 0, 0), widget("b", 0, 0)];
      expect(settle(ws, "nope")).to.deep.equal(ws);
    });
  });

  describe("dragged", () => {
    const w = widget("a", 2, 3, 2, 2);
    it("moves by whole cells on the magnetic grid, by quarters off it", () => {
      expect(dragged(drag(w, "move"), 100 + 60, 100 + 45, 1, 12)).to.deep.equal({ x: 3, y: 4, w: 2, h: 2 }); // 1.2 cells → 1, 1.125 → 1
      expect(dragged(drag(w, "move"), 100 + 60, 100 + 45, 1 / SUB, 12)).to.deep.equal({ x: 3.25, y: 4.25, w: 2, h: 2 });
    });

    it("keeps the widget within the columns and below the top", () => {
      expect(dragged(drag(w, "move"), 100 - 500, 100 - 500, 1, 12)).to.deep.equal({ x: 0, y: 0, w: 2, h: 2 });
      expect(dragged(drag(w, "move"), 100 + 5000, 100, 1, 12)).to.deep.equal({ x: 10, y: 3, w: 2, h: 2 });
    });

    it("resizes by a corner, the opposite corner staying put", () => {
      expect(dragged(drag(w, "se"), 100 + 100, 100 + 80, 1, 12)).to.deep.equal({ x: 2, y: 3, w: 4, h: 4 });
      expect(dragged(drag(w, "nw"), 100 - 50, 100 - 40, 1, 12)).to.deep.equal({ x: 1, y: 2, w: 3, h: 3 });
      expect(dragged(drag(w, "ne"), 100 + 50, 100 + 40, 1, 12)).to.deep.equal({ x: 2, y: 4, w: 3, h: 1 });
      expect(dragged(drag(w, "sw"), 100 + 50, 100 + 40, 1, 12)).to.deep.equal({ x: 3, y: 3, w: 1, h: 3 });
    });

    it("never makes a widget smaller than a step, nor wider than the dashboard", () => {
      expect(dragged(drag(w, "se"), 100 - 500, 100 - 500, 1, 12)).to.deep.equal({ x: 2, y: 3, w: 1, h: 1 });
      expect(dragged(drag(w, "nw"), 100 + 500, 100 + 500, 1 / SUB, 12)).to.deep.equal({ x: 3.75, y: 4.75, w: 0.25, h: 0.25 });
      expect(dragged(drag(w, "se"), 100 + 5000, 100, 1, 4)).to.deep.equal({ x: 0, y: 3, w: 4, h: 2 });
    });

    it("moves or stretches a widget at most 8 empty rows under the others (the page scrolling near the edge stops there)", () => {
      expect(EMPTY_ROWS_BELOW).to.equal(8);
      const ws = [w, widget("b", 0, 0, 4, 6), widget("c", 6, 2, 2, 7)]; // the others end at row 9
      expect(reach(ws, "a")).to.deep.equal({ maxY: 17, maxBottom: 17 });
      expect(reach([widget("a", 0, 30, 2, 2), widget("b", 0, 0, 2, 3)], "a")).to.deep.equal({ maxY: 30, maxBottom: 32 }); // lower already: never pulled up
      expect(reach([widget("a", 0, 0, 2, 2)], "a")).to.deep.equal({ maxY: 8, maxBottom: 8 }); // alone: 8 rows down
      const held = { ...drag(w, "move"), ...reach(ws, "a") };
      expect(dragged(held, 100, 100 + 40 * 40, 1, 12)).to.deep.equal({ x: 2, y: 17, w: 2, h: 2 });
      expect(dragged(held, 100, 100 + 40 * 2, 1, 12)).to.deep.equal({ x: 2, y: 5, w: 2, h: 2 }); // above it, as before
      // a lower corner: the bottom stops there, the top stays
      expect(dragged({ ...drag(w, "se"), ...reach(ws, "a") }, 100, 100 + 40 * 40, 1, 12)).to.deep.equal({ x: 2, y: 3, w: 2, h: 14 });
      expect(dragged({ ...drag(w, "sw"), ...reach(ws, "a") }, 100, 100 + 40 * 40, 1, 12)).to.deep.equal({ x: 2, y: 3, w: 2, h: 14 });
      expect(dragged({ ...drag(w, "se"), ...reach(ws, "a") }, 100, 100 + 40 * 2, 1, 12).h).to.equal(4); // within it, as before
      // the ↓ and ⇣ buttons stop at the same place
      const r = reach(ws, "a"); // maxY 17, maxBottom 17
      expect(stepDown({ y: 16 }, 1, r)).to.equal(17);
      expect(stepDown({ y: 17 }, 1, r)).to.equal(17);
      expect(stepDown({ y: 16.75 }, 0.25, r)).to.equal(17);
      expect(stepDown({ y: 30 }, 1, r)).to.equal(30); // lower already: stays, never pulled up
      expect(stepTaller({ y: 3, h: 13 }, 1, r)).to.equal(14);
      expect(stepTaller({ y: 3, h: 14 }, 1, r)).to.equal(14);
      expect(stepTaller({ y: 30, h: 2 }, 1, r)).to.equal(2);
      // an upper corner never meets it
      expect(dragged({ ...drag(w, "ne"), maxY: 0, maxBottom: 0 }, 100, 100 + 40, 1, 12)).to.deep.equal({ x: 2, y: 4, w: 2, h: 1 });
    });
  });

  it("puts a drop in the cell under it, snapped down", () => {
    expect(dropCell(130, 90, 50, 40, 1)).to.deep.equal({ x: 2, y: 2 });
    expect(dropCell(130, 90, 50, 40, 1 / SUB)).to.deep.equal({ x: 2.5, y: 2.25 });
    expect(dropCell(-10, -10, 50, 40, 1)).to.deep.equal({ x: 0, y: 0 });
  });

  describe("added", () => {
    const d: Dashboard = { id: "d", name: "D", columns: 12, widgets: [widget("a", 0, 0), widget("b", 0, 1, 4, 2)] };
    it("goes under the others when clicked, at its default size", () => {
      expect(added(d, "group-fader", "n", undefined, "dca")).to.deep.include({ id: "n", kind: "group-fader", x: 0, y: 3, w: 1, h: 4, target: "dca" });
      expect(added(d, "panic", "n").at(-1)).to.deep.equal({ id: "n", kind: "panic", x: 0, y: 3, w: 2, h: 1 }); // no target: none written
    });

    it("lands where dropped, within the columns, pushing down what it covers", () => {
      const out = added(d, "look", "n", { x: 11, y: 0 }, "l");
      expect(out.find((w) => w.id === "n")).to.include({ x: 10, y: 0 });
      const onA = added(d, "look", "n", { x: 0, y: 0 });
      expect(onA.map((w) => [w.id, w.y])).to.deep.equal([["a", 1], ["b", 2], ["n", 0]]);
    });
  });

  it("says which list a widget picks its target from", () => {
    expect(targetListOf("look")).to.equal("looks");
    expect(["group-fader", "xy", "motion-lock", "colours", "zones"].map((k) => targetListOf(k as Widget["kind"]))).to.deep.equal(Array(5).fill("groups"));
    expect(targetListOf("snapshot")).to.equal("snapshots");
    expect(targetListOf("target")).to.equal("targets");
    expect(targetListOf("position")).to.equal("positions");
    expect(targetListOf("channel-fader")).to.equal("faders");
    expect(targetListOf("panic")).to.equal(undefined);
    expect(targetListOf("section")).to.equal("sections");
  });

  it("puts a removed widget back once, where it was, pushing down what has taken its place", () => {
    const gone = widget("gone", 0, 0, 2, 1);
    const dash: Dashboard = { id: "d", name: "D", columns: 12, widgets: [widget("other", 0, 0, 2, 1), widget("far", 4, 4, 2, 1)] };
    const back = restored(dash, gone);
    expect(back.widgets.map((w) => w.id).sort()).to.deep.equal(["far", "gone", "other"]);
    expect(back.widgets.find((w) => w.id === "gone")).to.include({ x: 0, y: 0 });
    expect(back.widgets.find((w) => w.id === "other")!.y).to.equal(1); // it had taken the place: it goes down
    expect(restored(back, gone)).to.equal(back); // pressed twice: not inserted twice
    expect(dash.widgets).to.have.length(2); // the dashboard given is not changed
  });

  it("keeps a DCA at least 3 rows: a resize stops there, a shorter saved one is shown at 3, pushing down what follows", () => {
    expect([minHeight("group-fader"), minHeight("look")]).to.deep.equal([3, 0]);
    const pulled = { id: "f", mode: "se" as const, x0: 0, y0: 0, w0: 1, h0: 4, px: 0, py: 0, cw: 80, rh: 20, minH: 3 };
    expect(dragged(pulled, 0, -200, 1, 12).h).to.equal(3); // pulled up to nothing: 3 rows
    expect(dragged({ ...pulled, minH: undefined }, 0, -200, 1, 12).h).to.equal(1); // any other kind: one step
    const dash: Dashboard = { id: "d", name: "D", columns: 12, widgets: [widget("f", 0, 0, 1, 2, { kind: "group-fader" }), widget("below", 0, 2, 2, 1)] };
    const fixed = minimal(dash);
    expect(fixed.widgets.find((w) => w.id === "f")!.h).to.equal(3);
    expect(fixed.widgets.find((w) => w.id === "below")!.y).to.equal(3);
    expect(dash.widgets[0]!.h).to.equal(2); // not changed
    expect(minimal(fixed)).to.equal(fixed); // nothing to do: the same one
  });

  it("stops a DCA's top corners at 3 rows too: pulled down, the widget does not slide", () => {
    for (const mode of ["nw", "ne"] as const) {
      const pulled = { id: "f", mode, x0: 0, y0: 2, w0: 1, h0: 3, px: 0, py: 0, cw: 80, rh: 20, minH: 3 };
      expect(dragged(pulled, 0, 200, 1, 12), mode).to.include({ y: 2, h: 3 }); // 10 rows down: still where it was, 3 high
      expect(dragged({ ...pulled, minH: undefined }, 0, 200, 1, 12), mode).to.include({ y: 4, h: 1 }); // another kind: down to one step
      expect(dragged({ ...pulled, h0: 4 }, 0, 200, 1, 12), mode).to.include({ y: 3, h: 3 }); // taller: shortened to 3
    }
  });

  it("never lets a top corner go above the grid's top, nor grow the widget for it", () => {
    for (const mode of ["nw", "ne"] as const) {
      const pulled = { id: "f", mode, x0: 0, y0: 0, w0: 1, h0: 3, px: 0, py: 0, cw: 80, rh: 20, minH: 3 };
      expect(dragged(pulled, 0, -200, 1, 12), mode).to.include({ y: 0, h: 3 }); // pulled 10 rows above the top: stays
      expect(dragged({ ...pulled, minH: undefined, y0: 1, h0: 2 }, 0, -200, 1, 12), mode).to.include({ y: 0, h: 3 }); // grows only up to the top
    }
  });

  it("says which widgets do nothing without a target, and which faders open their menu off the track", () => {
    expect((["look", "section", "snapshot", "position", "target", "group-fader", "channel-fader"] as const).map(targetRequired)).to.deep.equal([true, true, true, true, true, true, true]);
    expect((["xy", "colours", "zones", "motion-lock", "panic", "label"] as const).map(targetRequired)).to.deep.equal([false, false, false, false, false, false]);
    expect((["group-fader", "channel-fader", "grand-master", "look"] as const).map((kind) => holdableOffTrack(widget("w", 0, 0, 1, 4, { kind })))).to.deep.equal([true, true, false, false]);
  });

  it("says which buttons have a mode, ask to confirm, and open their menu on a long press", () => {
    const look = widget("l", 0, 0);
    const momentary = { ...look, mode: "momentary" as const };
    const snapshot = widget("s", 0, 0, 2, 1, { kind: "snapshot" });
    const fader = widget("f", 0, 0, 1, 4, { kind: "group-fader" });
    expect([look, momentary, snapshot, fader].map(pressable)).to.deep.equal([true, true, false, false]);
    expect([look, momentary, snapshot, fader].map(confirmable)).to.deep.equal([true, false, true, false]);
    expect([look, momentary, snapshot, fader].map(holdable)).to.deep.equal([true, false, true, false]);
    // a 3D target pad is dragged; only one bound to nothing (an empty frame) opens its menu on a long press
    expect([widget("t", 0, 0, 6, 6, { kind: "target" }), widget("t", 0, 0, 6, 6, { kind: "target", target: "cible" })].map(holdable)).to.deep.equal([true, false]);
  });

  it("colours a widget: its own, its look's for « auto », a position's own unless « none »", () => {
    const swatch = (id: string) => (id === "l" ? "#ff0000" : undefined);
    const ofPosition = (id: string | undefined) => (id === "p" ? "#00ff00" : undefined);
    const colour = (more: Partial<Widget>) => colorOf(widget("w", 0, 0, 2, 1, more), swatch, ofPosition);
    expect(colour({ color: "#123456" })).to.equal("#123456");
    expect(colour({ target: "l", color: "auto" })).to.equal("#ff0000");
    expect(colour({ target: "l" })).to.equal(undefined);
    expect(colour({ kind: "position", target: "p" })).to.equal("#00ff00");
    expect(colour({ kind: "position", target: "p", color: "none" })).to.equal(undefined);
    const position = widget("p", 0, 0, 2, 1, { kind: "position" });
    expect([neutral(position), autoColored(position)]).to.deep.equal([false, true]);
    expect([neutral(widget("l", 0, 0)), autoColored(widget("l", 0, 0))]).to.deep.equal([true, false]);
  });

  it("says what several widgets share, or nothing when they differ", () => {
    const ws = [widget("a", 0, 0, 2, 1, { color: "#111111" }), widget("b", 0, 0, 2, 1, { color: "#111111", mode: "trigger" })];
    expect(shared("color", ws)).to.equal("#111111");
    expect(shared("mode", ws)).to.equal(undefined);
    expect(shared("mode", ws.slice(0, 1), "latch")).to.equal("latch");
  });
});
