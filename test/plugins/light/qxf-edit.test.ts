import { expect } from "chai";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { decodeDefinition, encodeDefinition } from "../../../src/plugins/light/venue/definition-files.js";
import { emptyQxfDraft, readQxfDraft, writeQxfDraft, type QxfDraft } from "../../../src/plugins/light/venue/qxf-edit.js";
import { parseQxf } from "../../../src/plugins/light/venue/qxf-import.js";

const fixture = `<?xml version="1.0"?>
<!DOCTYPE FixtureDefinition [<!ENTITY maker "Synthetic">]>
<?retain some-info?>
<FixtureDefinition xmlns="http://www.qlcplus.org/FixtureDefinition" xmlns:v="urn:example:vendor" v:version="2">
 <Manufacturer>&maker;</Manufacturer><Model>Beam &#x32;</Model><Type>Moving Head</Type>
 <Channel Name='Pan' v:part="p"><Group Byte="0">Pan</Group></Channel>
 <!-- keep this between channels --><v:Calibration source="factory"/>
 <Channel Name="Trim"><Group Byte="1">Pan</Group></Channel>
 <Channel Name="Gobo">
  <Group Byte="0">Gobo</Group>
  <Capability Min="00" Max="20" Preset="GoboMacro" Res1="vendor/shape.svg">Shape<!-- keep --><v:Lens ID="7"/></Capability>
  <Capability Min="021" Max="255" Color="#FFFFFF">White</Capability>
 </Channel>
 <Mode Name='Base' v:mount="hinge">
  <Channel Number="2" v:slot="gobo">Gobo</Channel><Channel Number="0">Pan</Channel><Channel Number="1" ActsOn="0">Trim</Channel>
  <Head v:head="left"><Channel v:member="wheel">02</Channel></Head>
 </Mode>
 <Physical><Lens DegreesMin="05" DegreesMax="30" v:curve="B"/><Focus PanMax="540"/><v:Extra>keep</v:Extra></Physical>
</FixtureDefinition>`;

describe("QXF editor codec", () => {
  it("returns every shipped synthetic definition byte for byte, including the single-byte file", () => {
    const folder = new URL("../../fixtures/", import.meta.url);
    for (const file of readdirSync(folder).filter((name) => name.endsWith(".qxf"))) {
      const bytes = readFileSync(new URL(file, folder));
      const { text, encoding } = decodeDefinition(bytes);
      expect(encodeDefinition(writeQxfDraft(text, readQxfDraft(text)), encoding), file).to.deep.equal(bytes);
    }
  });

  it("retains comments, entities, vendor attributes and source order on a no-op", () => {
    const source = "\uFEFF" + fixture.replaceAll("\n", "\r\n");
    const draft = readQxfDraft(source);
    expect(draft.manufacturer).to.equal("Synthetic");
    expect(draft.model).to.equal("Beam 2");
    expect(writeQxfDraft(source, draft)).to.equal(source);
    expect(parseQxf(source).channels.get("Trim")?.fine).to.equal(true);
  });

  it("retains exact vendor labels for older clients, replaces the effective native resource, and refuses to reveal a masked one", () => {
    const source = fixture.replace('Res1="vendor/shape.svg"', 'Res1="masked.svg" Res="  ven&#100;or/shape.svg  "');
    const draft = readQxfDraft(source);
    const cap = draft.channels[2].capabilities[0];
    expect(cap.image).to.equal("  vendor/shape.svg  ");
    delete cap.image;
    expect(writeQxfDraft(source, draft)).to.equal(source);
    const marker = "light-gobos/" + "a".repeat(64) + ".svg";
    cap.image = marker;
    expect(writeQxfDraft(source, draft)).to.equal(source.replace("  ven&#100;or/shape.svg  ", marker));
    cap.image = null;
    expect(() => writeQxfDraft(source, draft)).to.throw(/ressource|resource/i);
    const single = source.replace('Res1="masked.svg" ', "");
    expect(readQxfDraft(writeQxfDraft(single, draft)).channels[2].capabilities[0].image).to.equal(undefined);
  });

  it("puts artwork beside typed QLC+ resources, preserving them and all other instructions", () => {
    for (const attributes of ['Preset="ColorMacro" Res="#F00000" Res1="#0000FF"', 'Preset="StrobeFreqRange" Res1="01.5" Res2="12"']) {
      const source = fixture.replace('Preset="GoboMacro" Res1="vendor/shape.svg"', attributes)
        .replace("Shape<!-- keep -->", "Shape<?vendor info?><!-- keep -->");
      const marker = "light-gobos/" + "b".repeat(64) + ".png";
      const draft = readQxfDraft(source);
      draft.channels[2].capabilities[0].image = marker;
      const linked = writeQxfDraft(source, draft);
      expect(linked).to.equal(source.replace('<v:Lens ID="7"/>', `<v:Lens ID="7"/><?light-gobo-image ref="${marker}"?>`));
      expect(parseQxf(linked)).to.deep.equal(parseQxf(source));
      const loaded = readQxfDraft(linked);
      expect(loaded.channels[2].capabilities[0].image).to.equal(marker);
      expect(writeQxfDraft(linked, loaded)).to.equal(linked);
      loaded.channels[2].capabilities[0].image = null;
      expect(writeQxfDraft(linked, loaded)).to.equal(source);
    }
  });

  it("keeps QLC+ numeric preset parameters through artwork attachment and removal", () => {
    for (const preset of ["StrobeFrequency", "PulseFrequency", "RampUpFrequency", "RampDownFrequency", "PrismEffectOn",
      "StrobeFreqRange", "PulseFreqRange", "RampUpFreqRange", "RampDownFreqRange"]) {
      const attrs = `Preset="${preset}" Res1="01.50" Res2="13"`;
      const source = fixture.replace('Preset="GoboMacro" Res1="vendor/shape.svg"', attrs);
      const draft = readQxfDraft(source);
      const cap = draft.channels[2].capabilities[0];
      expect(cap.image, preset).to.equal(undefined);
      cap.image = "light-gobos/" + "1".repeat(64) + ".svg";
      const updated = writeQxfDraft(source, draft);
      expect(updated).to.include(attrs);
      const loaded = readQxfDraft(updated);
      expect(loaded.channels[2].capabilities[0].image).to.equal(cap.image);
      loaded.channels[2].capabilities[0].image = null;
      expect(writeQxfDraft(updated, loaded)).to.equal(source);
    }
  });

  it("writes the final native picture preset once, preserving every secondary resource", () => {
    for (const preset of ["GoboMacro", "GenericPicture", "GoboShakeMacro"]) {
      for (const resources of ['Res1="#ff0000" Res2="secondary"', 'Res="#ff0000" Res1="#0000ff"']) {
        const source = fixture.replace('Preset="GoboMacro" Res1="vendor/shape.svg"', `Preset="ColorMacro" ${resources}`);
        const draft = readQxfDraft(source);
        const cap = draft.channels[2].capabilities[0];
        cap.preset = preset;
        delete cap.color;
        cap.image = "light-gobos/" + "e".repeat(64) + ".png";
        const updated = writeQxfDraft(source, draft);
        expect(updated).to.equal(source.replace('Preset="ColorMacro"', `Preset="${preset}"`).replace("#ff0000", cap.image));
        expect(readQxfDraft(updated).channels[2].capabilities[0]).to.include({ image: cap.image, color: undefined });
        expect(parseQxf(updated).channels.get("Gobo")?.capabilities[0].color).to.equal(undefined);
      }
    }
    const plain = fixture.replace('Preset="GoboMacro" Res1="vendor/shape.svg"', 'Preset="GenericPicture"');
    const fresh = readQxfDraft(plain);
    fresh.channels[2].capabilities[0].image = "light-gobos/" + "c".repeat(64) + ".svg";
    expect(writeQxfDraft(plain, fresh)).to.include('Preset="GenericPicture" Res1="light-gobos/');
  });

  it("moves and renames definitions and slots with their metadata and reindexes heads by identity", () => {
    const draft = readQxfDraft(fixture);
    const wheel = draft.channels[2];
    wheel.name = "Wheel <A> & 'B'";
    wheel.capabilities[0].name = "Triangle";
    wheel.capabilities[1].color = "#aabbcc";
    wheel.capabilities.reverse();
    draft.channels.reverse();
    draft.modes[0].channels.reverse();
    draft.physical.beamAngle = 45;
    const xml = writeQxfDraft(fixture, draft);
    const model = parseQxf(xml);
    expect(Array.from(model.channels.keys())).to.deep.equal(["Wheel <A> & 'B'", "Trim", "Pan"]);
    expect(model.modes[0].channels).to.deep.equal(["Wheel <A> & 'B'", "Trim", "Pan"]);
    expect(model.modes[0].heads).to.deep.equal([[0]]);
    expect(xml).to.include('Number="1" ActsOn="2">Trim');
    expect(xml).to.include('<Channel v:member="wheel">0</Channel>');
    expect(xml).to.include('Number="0" v:slot="gobo"');
    expect(xml).to.include('Res1="vendor/shape.svg">Triangle<!-- keep --><v:Lens ID="7"/></Capability>');
    expect(xml).to.include('Min="021" Max="255" Color="#aabbcc"');
    expect(xml).to.include('<!-- keep this between channels --><v:Calibration source="factory"/>');
    expect(xml).to.include('<Lens DegreesMin="05" DegreesMax="45" v:curve="B"/>');
    expect(xml).to.include("<Manufacturer>&maker;</Manufacturer><Model>Beam &#x32;</Model>");
  });

  it("clones the whole mode XML and preserves the original while editing the clone", () => {
    const draft = readQxfDraft(fixture);
    const copy = structuredClone(draft.modes[0]);
    copy.copyOf = copy.id;
    copy.id = "new-mode";
    copy.name = "Short";
    copy.channels.splice(1, 1);
    copy.physical.power = 75;
    draft.modes.push(copy);
    const xml = writeQxfDraft(fixture, draft);
    expect(xml).to.include("<Mode Name='Short' v:mount=\"hinge\">");
    expect(xml.match(/v:member="wheel"/g)).to.have.length(2);
    expect(xml).to.include('<Technical PowerConsumption="75" DmxConnector="Other"/>');
    expect(parseQxf(xml).modes.map((mode) => mode.heads)).to.deep.equal([[[2]], [[1]]]);
  });

  it("retargets QLC+ capability aliases on renames and rejects removing a target still in use", () => {
    const source = fixture.replace('<v:Lens ID="7"/>', '<Alias Mode="Base" Channel="Pan" With="Gobo" v:id="7"/>');
    const draft = readQxfDraft(source);
    draft.channels[0].name = "Position";
    draft.channels[2].name = "Wheel";
    draft.modes[0].name = "Basic";
    expect(writeQxfDraft(source, draft)).to.include('<Alias Mode="Basic" Channel="Position" With="Wheel" v:id="7"/>');
    draft.channels.shift();
    draft.modes[0].channels.shift();
    draft.modes[0].channels[0].actsOn = undefined;
    expect(() => writeQxfDraft(source, draft)).to.throw(/alias/i);
  });

  it("copies each capability alias into the new mode, and keeps its replaced channel in the target mode", () => {
    const source = fixture.replace('<v:Lens ID="7"/>', '<Alias Mode="Base" Channel="Pan" With="Gobo" v:source="original"/>');
    const draft = readQxfDraft(source);
    const copy = structuredClone(draft.modes[0]);
    copy.copyOf = copy.id;
    copy.id = "new";
    copy.name = "Copy";
    draft.modes[0].name = "Renamed";
    draft.channels[0].name = "Horizontal";
    draft.modes.push(copy);
    const xml = writeQxfDraft(source, draft);
    for (const mode of ["Renamed", "Copy"]) {
      expect(xml).to.include(`<Alias Mode="${mode}" Channel="Horizontal" With="Gobo" v:source="original"/>`);
    }
    copy.channels.shift();
    copy.channels[0].actsOn = undefined;
    expect(() => writeQxfDraft(source, draft)).to.throw(/alias.*Horizontal.*Copy/i);
  });

  it("sets a usable wheel preset for a new colour and rejects incompatible presets", () => {
    const draft = readQxfDraft(fixture);
    const cap = { id: "new", name: "New", min: 250, max: 255, color: "#123456" };
    const wheel = draft.channels[2];
    wheel.capabilities[1].max = 249;
    wheel.capabilities.push(cap);
    const xml = writeQxfDraft(fixture, draft);
    const saved = readQxfDraft(xml).channels[2].capabilities[2];
    expect(saved.preset).to.equal("ColorMacro");
    expect(saved.color).to.equal("#123456");
    wheel.capabilities[2].preset = "ShutterOpen";
    expect(() => writeQxfDraft(fixture, draft)).to.throw(/préréglage|preset/);
  });

  it("seeds the first local physical override from the updated global block, including vendor fields", () => {
    const source = fixture.replace("<Physical><Lens", '<Physical v:settings="suite"><Bulb Type="LED" Lumens="550" ColourTemperature="3200"/><Lens');
    const draft = readQxfDraft(source);
    draft.physical.panMax = 620;
    draft.physical.width = 150;
    draft.modes[0].physical = { power: 25 };
    const xml = writeQxfDraft(source, draft);
    const local = xml.slice(xml.indexOf("<Mode"), xml.indexOf("</Mode>"));
    expect(local).to.include('<Physical v:settings="suite"><Bulb Type="LED" Lumens="550" ColourTemperature="3200"/>');
    expect(local).to.include('v:curve="B"');
    expect(local).to.include("<v:Extra>keep</v:Extra>");
    expect(local).to.include('DmxConnector="Other"');
    expect(readQxfDraft(xml).modes[0].physical).to.deep.equal({
      width: 150, height: 0, depth: 0, weight: 0, panMax: 620, tiltMax: 0, beamAngleMin: 5, beamAngle: 30, power: 25,
    });
  });

  it("really removes a cleared local Physical, restores individual inherited fields and protects local metadata", () => {
    const draft = readQxfDraft(fixture);
    draft.modes[0].physical = { panMax: 300, power: 12 };
    const withOverride = writeQxfDraft(fixture, draft);
    const clear = readQxfDraft(withOverride);
    delete clear.modes[0].physical.panMax;
    const partial = writeQxfDraft(withOverride, clear);
    expect(parseQxf(partial).modes[0].panMax).to.equal(540);
    expect(readQxfDraft(partial).modes[0].physical.power).to.equal(12);

    clear.modes[0].physical = {};
    const xml = writeQxfDraft(withOverride, clear);
    expect(xml.slice(xml.indexOf("<Mode"), xml.indexOf("</Mode>"))).not.to.include("<Physical");
    expect(readQxfDraft(xml).modes[0].physical).to.deep.equal({});
    expect(parseQxf(xml).panMax).to.equal(540);
    // The original global vendor data survives the return to inheritance.
    expect(xml).to.include("<v:Extra>keep</v:Extra>");

    const withLocalData = withOverride.replace("<Physical>", '<Physical v:modeOnly="local">');
    expect(() => writeQxfDraft(withLocalData, clear)).to.throw(/propres au mode|mode-specific/);
    const withComment = withOverride.replace("<v:Extra>keep", "<!-- local calibration --><v:Extra>keep");
    expect(() => writeQxfDraft(withComment, clear)).to.throw(/propres au mode|mode-specific/);
  });

  it("validates the effective beam angle after a fresh local override inherits its minimum or maximum", () => {
    const draft = readQxfDraft(fixture);
    draft.physical.beamAngleMin = 20;
    draft.modes[0].physical = { beamAngle: 10 };
    expect(() => writeQxfDraft(fixture, draft)).to.throw(/faisceau|beam angle/);
    draft.modes[0].physical = { beamAngleMin: 45 };
    expect(() => writeQxfDraft(fixture, draft)).to.throw(/faisceau|beam angle/);
  });

  it("rejects a new wheel colour masked by an older image resource, including a file with both spellings", () => {
    const legacy = fixture.replace('Preset="GoboMacro" Res1="vendor/shape.svg"', 'Res="Others/rainbow.png"');
    for (const source of [legacy, legacy.replace('Res="Others/rainbow.png"', 'Res="Others/rainbow.png" Res1="#FFFFFF"')]) {
      const draft = readQxfDraft(source);
      expect(writeQxfDraft(source, draft)).to.equal(source);
      draft.channels[2].capabilities[0].color = "#123456";
      draft.channels[2].capabilities[0].preset = "ColorMacro";
      expect(() => writeQxfDraft(source, draft)).to.throw(/Res .*ressource|Res .*resource/);
    }
  });

  it("resolves chains of unsaved copies regardless of display order, retains aliases and rejects cycles or missing origins", () => {
    const source = fixture.replace('<v:Lens ID="7"/>', '<Alias Mode="Base" Channel="Pan" With="Gobo" v:source="factory"/>');
    const draft = readQxfDraft(source);
    const first = structuredClone(draft.modes[0]);
    Object.assign(first, { id: "new-1", copyOf: first.id, name: "First" });
    first.channels.reverse();
    const second = structuredClone(first);
    Object.assign(second, { id: "new-2", copyOf: first.id, name: "Second" });
    second.channels.splice(1, 1);
    draft.modes.unshift(second, first);
    const xml = writeQxfDraft(source, draft);
    expect(parseQxf(xml).modes.map((mode) => mode.channels)).to.deep.equal([["Gobo", "Pan"], ["Gobo", "Trim", "Pan"], ["Pan", "Trim", "Gobo"]]);
    expect(xml.match(/v:mount="hinge"/g)).to.have.length(3);
    expect(xml.match(/v:slot="gobo"/g)).to.have.length(3);
    for (const name of ["Base", "First", "Second"]) {
      expect(xml).to.include(`<Alias Mode="${name}" Channel="Pan" With="Gobo" v:source="factory"/>`);
    }
    first.copyOf = second.id;
    expect(() => writeQxfDraft(source, draft)).to.throw(/circulaire|cyclic/i);
    first.copyOf = "missing";
    expect(() => writeQxfDraft(source, draft)).to.throw(/inconnue|unknown/i);
  });

  it("returns an unchanged legacy file verbatim and rejects a new duplicate slot", () => {
    const source = fixture.replace('Number="1" ActsOn="0">Trim', 'Number="1" ActsOn="0">Pan');
    const old = JSON.parse(JSON.stringify(readQxfDraft(source))) as QxfDraft;
    expect(writeQxfDraft(source, old)).to.equal(source);
    const draft = readQxfDraft(fixture);
    draft.modes[0].channels[1].channel = draft.channels[0].id;
    expect(() => writeQxfDraft(fixture, draft)).to.throw(/doublon|duplicate/);
  });

  it("can retouch identity and notes of a historical file with a dangling alias without changing the DMX XML", () => {
    const source = fixture.replace('<v:Lens ID="7"/>', '<Alias Mode="Missing" Channel="Pan" With="Gobo"/>');
    const draft = readQxfDraft(source);
    draft.notes = "Needs inspection";
    const noted = writeQxfDraft(source, draft);
    const note = '<?light-fixture-notes value="Needs inspection"?>\n';
    expect(noted.replace(note, "")).to.equal(source);
    draft.manufacturer = "Synthetic lab";
    draft.model = "Updated model";
    const renamed = writeQxfDraft(noted, draft);
    expect(renamed).to.equal(noted.replace("<Manufacturer>&maker;", "<Manufacturer>Synthetic lab").replace("<Model>Beam &#x32;", "<Model>Updated model"));
    expect(parseQxf(renamed).model).to.equal("Updated model");
  });

  it("does not allow a notes or identity change to hide a simultaneous invalid DMX change", () => {
    const source = fixture.replace('Number="1" ActsOn="0">Trim', 'Number="1" ActsOn="0">Pan');
    const draft = readQxfDraft(source);
    draft.notes = "Check channel order";
    draft.model = "New label";
    draft.channels[2].capabilities[0].name = "Changed range";
    expect(() => writeQxfDraft(source, draft)).to.throw(/doublon|duplicate/);
  });

  it("escapes XML attribute whitespace so both foreign readers and the engine match slot references", function () {
    const draft = readQxfDraft(fixture);
    const name = "Pan\nFine\tBank\rTwo";
    draft.channels[0].name = name;
    const xml = writeQxfDraft(fixture, draft);
    expect(xml).to.include("Pan&#10;Fine&#9;Bank&#13;Two");
    expect(parseQxf(xml).modes[0].channels[0]).to.equal(name);
    if (spawnSync("python3", ["--version"]).status !== 0) this.skip();
    const check = spawnSync("python3", ["-c", [
      "import json, sys, xml.etree.ElementTree as ET",
      "root = ET.parse(sys.stdin).getroot()",
      'node = root.find("{*}Channel")',
      `slot = root.find('{*}Mode/{*}Channel[@Number="0"]')`,
      'print(json.dumps([node.attrib["Name"], slot.text]))',
    ].join("\n")], { input: xml, encoding: "utf8" });
    expect(check.status, check.stderr).to.equal(0);
    expect(JSON.parse(check.stdout)).to.deep.equal([name, name]);
  });

  it("clears a standard group and colour while retaining a vendor extension in a cleared group", () => {
    const source = fixture.replace('Byte="0">Pan</Group>', 'Byte="0" v:keep="yes">Pan</Group><Colour>Red</Colour>');
    const draft = readQxfDraft(source);
    draft.channels[0].group = undefined;
    draft.channels[0].byte = undefined;
    draft.channels[0].colour = undefined;
    draft.channels[1].group = undefined;
    draft.channels[1].byte = undefined;
    const xml = writeQxfDraft(source, draft);
    expect(xml).to.include('<Group v:keep="yes"></Group>');
    expect(xml).not.to.include("<Colour");
    expect(xml).not.to.include('Name="Trim"><Group');
  });

  it("requires whole physical dimensions and at least one channel per new head", () => {
    const original = readQxfDraft(fixture);
    original.physical.width = 125.5;
    expect(() => writeQxfDraft(undefined, original)).to.throw(/width/);
    original.physical.width = 125;
    original.modes[0].physical = { panMax: 270.5 };
    expect(() => writeQxfDraft(undefined, original)).to.throw(/panMax/);
    original.modes[0].physical = { panMax: 270, weight: 1.5, beamAngle: 20.5 };
    original.modes[0].heads = [{ id: "empty", channels: [] }];
    expect(() => writeQxfDraft(undefined, original)).to.throw(/au moins un canal|at least one channel/);
    original.modes[0].heads[0].channels = [original.modes[0].channels[0].id];
    expect(readQxfDraft(writeQxfDraft(undefined, original)).modes[0].physical).to.include({ panMax: 270, weight: 1.5, beamAngle: 20.5 });
  });

  it("creates a fixture, edits notes and removes channels, capabilities, heads and modes explicitly", () => {
    const draft: QxfDraft = {
      ...emptyQxfDraft(), manufacturer: "Test", model: "Module", notes: "Quoted ?> &\n“😀”",
      physical: { width: 10, height: 20, depth: 30, power: 5, panMax: 360 },
      channels: [{ id: "red", name: "Red", group: "Intensity", byte: 0, colour: "Red", capabilities: [] }],
      modes: [{ id: "mono", name: "Mono", channels: [{ id: "s", channel: "red" }], heads: [{ id: "h", channels: ["s"] }], physical: {} }],
    };
    const xml = writeQxfDraft(undefined, draft);
    expect(parseQxf(xml).modes[0].channels).to.deep.equal(["Red"]);
    const fresh = readQxfDraft(xml);
    expect(fresh.notes).to.equal(draft.notes);
    expect(fresh.physical).to.deep.equal({ ...draft.physical, weight: 0, tiltMax: 0, beamAngleMin: 0, beamAngle: 0 });
    expect(fresh.channels[0].colour).to.equal("Red");
    fresh.notes = "";
    expect(writeQxfDraft(xml, fresh)).not.to.include("<?light-fixture-notes");
    const edited = readQxfDraft(fixture);
    edited.channels.splice(1, 1);
    edited.modes[0].channels.splice(1, 1);
    edited.channels[1].capabilities.splice(1, 1);
    edited.modes[0].heads = [];
    const removed = writeQxfDraft(fixture, edited);
    expect(removed).not.to.include("Trim");
    expect(removed).not.to.include("White</Capability>");
    expect(removed).not.to.include("<Head");
    expect(parseQxf(removed).modes[0].channels).to.deep.equal(["Pan", "Gobo"]);
  });

  it("preserves Windows-1252 source bytes and new names and notes outside that encoding", () => {
    const source = fixture.replace('version="1.0"', 'version="1.0" encoding="Windows-1252"').replace("Beam &#x32;", "Test’s Beam");
    const bytes = encodeDefinition(source, "windows-1252");
    const initial = decodeDefinition(bytes);
    expect(initial.encoding).to.equal("windows-1252");
    const draft = readQxfDraft(initial.text);
    draft.channels[0].name = "Pan ŷ";
    draft.notes = "é 🟡 ?> &lt;";
    const edited = encodeDefinition(writeQxfDraft(initial.text, draft), initial.encoding);
    expect(edited.includes(0x92)).to.equal(true);
    const again = readQxfDraft(decodeDefinition(edited).text);
    expect(again.channels[0].name).to.equal(draft.channels[0].name);
    expect(again.notes).to.equal(draft.notes);
    expect(again.model).to.equal("Test’s Beam");
  });

  it("rejects invalid ranges and references and keeps an existing gobo resource safe", () => {
    const edit = (change: (draft: QxfDraft) => void) => {
      const draft = readQxfDraft(fixture);
      change(draft);
      writeQxfDraft(fixture, draft);
    };
    expect(() => edit((draft) => { draft.channels[2].capabilities[0].max = 22; })).to.throw();
    expect(() => edit((draft) => { draft.channels[2].capabilities[0].color = "#ff0000"; })).to.throw(/Res1/);
    expect(() => edit((draft) => { draft.channels[0].name = "Trim"; })).to.throw();
    expect(() => edit((draft) => { draft.channels.shift(); })).to.throw();
    expect(() => edit((draft) => { draft.modes[0].channels[1].actsOn = draft.modes[0].channels[1].id; })).to.throw();
    expect(() => edit((draft) => { draft.modes[0].channels.pop(); })).to.throw();
    expect(() => readQxfDraft(fixture.replace('Number="2"', 'Number="6"'))).to.throw(/DMX/);
    expect(() => readQxfDraft(fixture.replace("</Mode>", "</Broken>"))).to.throw();
  });
});
