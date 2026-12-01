import { expect } from "chai";
import { channelsByName, columnsOf, DIMMER_FUNCTION, defaultRawValue, dimmerOf, unclearDimmers, fromPercent, missingFor, opticsFirst, rawClassOfTarget, splitKeysOf, targetsNamed, toPercent, type FixtureInfo } from "../web/src/raw-channels.js";

const gobo = { offset: 5, name: "Gobo Wheel", attribute: "other", ranges: [{ min: 0, max: 9, name: "Open" }, { min: 10, max: 19, name: "Dots" }, { min: 40, max: 255, name: "Shake" }] };
const dimmer = { offset: 7, name: "Dimmer", attribute: "intensity", dimmer: true };
const spot = (id: string, name: string, shift = 0): FixtureInfo => ({ id, name, channels: [{ ...gobo, offset: gobo.offset + shift }, { ...dimmer, offset: dimmer.offset + shift }] });
const all: FixtureInfo[] = [spot("a", "Lyre A"), spot("b", "Lyre B", 1), { id: "c", name: "Barre", channels: [{ offset: 0, name: "Dimmer", attribute: "intensity", dimmer: true }] }];

describe("raw channels: the value a channel starts with", () => {
  it("a dimmer starts at full, a wheel on its open slot, anything else at 0", () => {
    expect(defaultRawValue(dimmer)).to.equal(255);
    expect(defaultRawValue(gobo)).to.equal(0); // « Open » is 0–9
    expect(defaultRawValue({ attribute: "other", ranges: [{ min: 0, max: 15, name: "Shake" }, { min: 16, max: 31, name: "Open" }, { min: 32, max: 255, name: "Dots" }] })).to.equal(16);
    expect(defaultRawValue({ attribute: "other", ranges: [{ min: 0, max: 9, name: "No prism" }, { min: 10, max: 255, name: "3 facets" }] })).to.equal(0);
    expect(defaultRawValue({ attribute: "other" })).to.equal(0);
    expect(defaultRawValue(undefined)).to.equal(0);
  });

  it("a control channel starts on « Safe », never on « Lamp off »", () => {
    const control = { attribute: "other", ranges: [{ min: 0, max: 9, name: "Safe" }, { min: 10, max: 99, name: "Lamp on" }, { min: 100, max: 255, name: "Lamp off" }] };
    expect(defaultRawValue(control)).to.equal(0);
    expect(defaultRawValue({ attribute: "other", ranges: [{ min: 0, max: 9, name: "Lamp on" }, { min: 10, max: 99, name: "Lamp off" }, { min: 100, max: 255, name: "Safe" }] })).to.equal(100);
    expect(defaultRawValue({ attribute: "other", ranges: [{ min: 0, max: 9, name: "Lamp on" }, { min: 10, max: 99, name: "Lamp off" }] })).to.equal(0); // no safe slot: 0
  });

  it("never lands on the last byte of a wheel with no open slot", () => {
    expect(defaultRawValue({ attribute: "other", ranges: [{ min: 0, max: 9, name: "Dots" }, { min: 10, max: 255, name: "Shake" }] })).to.equal(0);
  });
});

describe("raw channels: percentages", () => {
  it("60 % is the byte 153 and back, and the ends are exact", () => {
    expect(fromPercent(60)).to.equal(153);
    expect(toPercent(153)).to.equal(60);
    expect([fromPercent(0), fromPercent(100), fromPercent(150), fromPercent(-5)]).to.deep.equal([0, 255, 255, 0]);
    for (let p = 0; p <= 100; p++) expect(toPercent(fromPercent(p))).to.equal(p); // the field never drifts from what was typed
  });
});

describe("raw channels: by name on several fixtures", () => {
  it("offers each name once with the number of fixtures that have it", () => {
    expect(channelsByName(all, ["a", "b", "c"])).to.deep.equal([{ name: "Gobo Wheel", fixtures: 2 }, { name: "Dimmer", fixtures: 3 }]);
    expect(channelsByName(all, ["c"])).to.deep.equal([{ name: "Dimmer", fixtures: 1 }]);
  });

  it("gives the channel's own offset on each fixture that has it", () => {
    expect(targetsNamed(all, ["a", "b", "c"], "Gobo Wheel").map((x) => x.target)).to.deep.equal([{ fixture: "a", offset: 5 }, { fixture: "b", offset: 6 }]);
    expect(targetsNamed(all, ["a", "b", "c"], "dimmer").map((x) => x.target)).to.deep.equal([{ fixture: "a", offset: 7 }, { fixture: "b", offset: 8 }, { fixture: "c", offset: 0 }]);
  });

  it("makes one column of the same channel on several fixtures, a column of its own for another function set", () => {
    const targets = [{ fixture: "a", offset: 5 }, { fixture: "b", offset: 6 }, { fixture: "a", offset: 7 }];
    const columns = columnsOf(targets, all, "canal", false, "Gradateur");
    expect(columns.map((c) => [c.name, c.at, c.fixtures])).to.deep.equal([["Gobo Wheel", [0, 1], ["Lyre A", "Lyre B"]], ["Dimmer", [2], ["Lyre A"]]]);
    const other: FixtureInfo[] = [...all, { id: "d", name: "Lyre D", channels: [{ ...gobo, offset: 5, ranges: [{ min: 0, max: 255, name: "Open" }] }] }];
    expect(columnsOf([{ fixture: "a", offset: 5 }, { fixture: "d", offset: 5 }], other, "canal", false, "Gradateur")).to.have.length(2);
  });

  it("offers each homonymous offset and targets precisely the selected one", () => {
    const fixtures = [{ id: "a", name: "Lyre A", channels: [gobo, { ...gobo, offset: 8 }] }];
    expect(channelsByName(fixtures, ["a"])).to.deep.equal([{ name: "6. Gobo Wheel", fixtures: 1 }, { name: "9. Gobo Wheel", fixtures: 1 }]);
    expect(targetsNamed(fixtures, ["a"], "9. Gobo Wheel").map(({ target }) => target)).to.deep.equal([{ fixture: "a", offset: 8 }]);
  });

  it("keeps homonymous offsets in separate existing columns even with identical ranges", () => {
    const fixtures = [{ id: "a", name: "Lyre A", channels: [gobo, { ...gobo, offset: 8 }] }];
    expect(columnsOf([{ fixture: "a", offset: 5 }, { fixture: "a", offset: 8 }], fixtures, "canal", false, "Gradateur").map(({ name, at }) => [name, at]))
      .to.deep.equal([["6. Gobo Wheel", [0]], ["9. Gobo Wheel", [1]]]);
  });

  it("the columns never read the values: split once opened, merged only when asked", () => {
    const targets = [{ fixture: "a", offset: 5 }, { fixture: "b", offset: 6 }];
    const open = splitKeysOf(targets, all, [[20, 30]]);
    expect(open.size).to.equal(2); // the gobo wheels differ (the two targets): one column per fixture from the start
    expect(columnsOf(targets, all, "canal", open, "Gradateur").map((c) => c.at)).to.deep.equal([[0], [1]]);
    // typing makes the values meet: the split stays, nothing is read again
    expect(columnsOf(targets, all, "canal", open, "Gradateur").map((c) => c.at)).to.deep.equal([[0], [1]]);
    expect(columnsOf(targets, all, "canal", false, "Gradateur").map((c) => c.at)).to.deep.equal([[0, 1]]); // merged only by the caller's choice
    expect(splitKeysOf(targets, all, [[20, 20], [20, 30]]).size).to.equal(2); // differing on one step only
    expect(splitKeysOf(targets, all, [[20, 20]]).size).to.equal(0);
    expect(columnsOf(targets, all, "canal", true, "Gradateur").map((c) => c.at)).to.deep.equal([[0], [1]]);
  });

  it("the split of two lyres does not move when a fixture with twin channels joins", () => {
    const twin: FixtureInfo = { id: "c", name: "Lyre C", channels: [{ offset: 0, name: "Gobo Wheel", attribute: "other" }, { offset: 1, name: "Dimmer", attribute: "intensity", dimmer: true }, { offset: 2, name: "Dimmer", attribute: "intensity", dimmer: true }] };
    const fixtures: FixtureInfo[] = [{ id: "a", name: "A", channels: [{ offset: 7, name: "Dimmer", attribute: "intensity", dimmer: true }] }, { id: "b", name: "B", channels: [{ offset: 7, name: "Dimmer", attribute: "intensity", dimmer: true }] }, twin];
    const before = [{ fixture: "a", offset: 7 }, { fixture: "b", offset: 7 }];
    const after = [...before, { fixture: "c", offset: 0 }];
    const was = splitKeysOf(before, fixtures, [[64, 255]]);
    const now = splitKeysOf(after, fixtures, [[64, 255, 0]]);
    expect([...now].filter((id) => !was.has(id))).to.deep.equal([]); // a and b differed already: nothing new
    // and a split kept from before still holds the same targets once the twins are there
    expect(columnsOf(after, fixtures, "canal", was, "Gradateur").map((c) => c.at)).to.deep.equal([[0], [1], [2]]);
  });

  it("a channel of a fixture with no definition is a column by its number", () => {
    const [column] = columnsOf([{ fixture: "z", offset: 2 }], all, "canal", false, "Gradateur");
    expect([column!.name, column!.channel]).to.deep.equal(["canal 3", undefined]);
  });

  it("tells the class of each target for the partial look's badge", () => {
    const classOf = rawClassOfTarget(all);
    expect([classOf({ fixture: "a", offset: 5 }), classOf({ fixture: "a", offset: 7 }), classOf({ fixture: "z", offset: 1 })]).to.deep.equal(["machine", "dimmer", "machine"]);
  });
});

describe("raw channels: the dimmer is one function", () => {
  const bar: FixtureInfo = { id: "d", name: "Spot 1", channels: [{ offset: 0, name: "Dimmer 1", attribute: "intensity", dimmer: true }, { offset: 1, name: "Dimmer 1 fine", attribute: "intensity" }, { offset: 2, name: "Gobo Wheel", attribute: "other" }] };
  const world = [...all, bar];

  it("offers it first when the ticked fixtures name their dimmer differently, never when they agree", () => {
    const mixed = channelsByName(world, ["a", "d"]);
    expect(mixed[0]).to.deep.equal({ name: DIMMER_FUNCTION, fixtures: 2, dimmerNames: ["Dimmer", "Dimmer 1"] });
    expect(mixed.find((c) => c.name === "Dimmer")?.fixtures).to.equal(1);
    expect(channelsByName(world, ["a", "b"]).some((c) => c.name === DIMMER_FUNCTION)).to.equal(false);
  });

  it("targets the dimmer of each fixture, its coarse channel before a fine one", () => {
    expect(targetsNamed(world, ["a", "d"], DIMMER_FUNCTION).map(({ target }) => target)).to.deep.equal([{ fixture: "a", offset: 7 }, { fixture: "d", offset: 0 }]);
  });

  it("gathers the dimmers under both names in one column, named by the function, and keeps the fine one apart", () => {
    const columns = columnsOf([{ fixture: "a", offset: 7 }, { fixture: "d", offset: 0 }, { fixture: "d", offset: 1 }], world, "channel", false, "Gradateur");
    expect(columns.map((c) => [c.name, c.at])).to.deep.equal([["Gradateur", [0, 1]], ["Dimmer 1 fine", [2]]]);
  });

  it("renames only the dimmer columns: « Pan Fine » and « Pan fine » stay what they are", () => {
    const fine = (id: string, name: string): FixtureInfo => ({ id, name: id, channels: [{ offset: 1, name, attribute: "pan" }] });
    const two = [fine("p", "Pan Fine"), fine("q", "Pan fine")];
    const columns = columnsOf([{ fixture: "p", offset: 1 }, { fixture: "q", offset: 1 }], two, "channel", false, "Gradateur");
    expect(columns.map((c) => [c.name, c.at])).to.deep.equal([["Pan Fine", [0, 1]]]);
  });

  it("takes the channel the server designates, whatever its name, and none when several are", () => {
    const channel = (offset: number, name: string, flagged = false) => ({ offset, name, attribute: "intensity", ...(flagged ? { dimmer: true } : {}) });
    const withMaster: FixtureInfo = { id: "m", name: "Barre M", channels: [channel(0, "Dimmer 1"), channel(1, "Dimmer 2"), channel(2, "Dimmer", true)] };
    const french: FixtureInfo = { id: "f", name: "Projo F", channels: [channel(0, "Gradateur", true)] };
    const unclear: FixtureInfo = { id: "u", name: "Barre U", channels: [channel(0, "Niveau A", true), channel(1, "Niveau B", true)] };
    expect(dimmerOf(withMaster)?.offset).to.equal(2); // the master named « Dimmer », not the « Dimmer 1 » that comes first
    expect(dimmerOf(french)?.name).to.equal("Gradateur");
    expect(dimmerOf(unclear)).to.equal(undefined);
    const crowd = [...world, withMaster, french, unclear];
    expect(targetsNamed(crowd, ["a", "m", "f", "u"], DIMMER_FUNCTION).map(({ target }) => target)).to.deep.equal([{ fixture: "a", offset: 7 }, { fixture: "m", offset: 2 }, { fixture: "f", offset: 0 }]);
    expect(unclearDimmers(crowd, ["a", "m", "u"])).to.deep.equal([{ id: "u", name: "Barre U" }]);
  });

  it("tells fixtures of the same name apart by their id", () => {
    const twin = (id: string): FixtureInfo => ({ id, name: "Spot", channels: [{ offset: 0, name: "Zoom", attribute: "other" }] });
    expect(missingFor([twin("t1"), twin("t2")], ["t1", "t2"], "Dimmer")).to.deep.equal([{ id: "t1", name: "Spot" }, { id: "t2", name: "Spot" }]);
  });

  it("tells a fixture a name leaves out, with the dimmer it has instead", () => {
    expect(missingFor(world, ["a", "d"], "Dimmer")).to.deep.equal([{ id: "d", name: "Spot 1", alike: "Dimmer 1" }]);
    expect(missingFor(world, ["a", "d"], "Gobo Wheel")).to.deep.equal([]);
    expect(missingFor(world, ["a", "c"], "Gobo Wheel")).to.deep.equal([{ id: "c", name: "Barre" }]);
  });
});

describe("raw channels: the optics first", () => {
  it("puts the beam's channels before the others, each group in its own order", () => {
    const names = ["Pan", "Color Wheel", "Gobo Wheel", "Dimmer", "Prism 1", "Zoom", "Frost"].map((name) => ({ name }));
    expect(opticsFirst(names).map((c) => c.name)).to.deep.equal(["Gobo Wheel", "Prism 1", "Zoom", "Frost", "Pan", "Color Wheel", "Dimmer"]);
    expect(opticsFirst([])).to.deep.equal([]);
  });
});
