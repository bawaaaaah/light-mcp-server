/**
 * Server for the browser tests: temporary data (Test Bar 4 fixtures, a synthetic wash with zones, synthetic QLC+ workspace
 * imported, one moving head on universe 2), PINs set (régisseur 1234, admin 9999, bénévole 5678, lecture 1357), auth token
 * "ui-test-token", built UI served on PORT. The output is bound to loopback (a broadcast or a multicast
 * never leaves the machine) on its own Art-Net port, UI_ARTNET_PORT (16455 by default). The end-to-end
 * tests bind their own ephemeral Art-Net port. DMX USB goes to a fake serial port so the browser tests
 * can run on the stage Mac without sending frames to its lights.
 */
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrap } from "../../src/index.js";
import { systemContext } from "../../src/plugins/light/commands/registry.js";
import { FakeSerial } from "../fakes/serial.js";

const port = Number(process.env.PORT ?? 8799);
const artnetPort = Number(process.env.UI_ARTNET_PORT ?? 16455);
const dir = mkdtempSync(join(tmpdir(), "light-ui-"));
// the directory is removed on every way out: failed start, SIGTERM or SIGINT (Playwright sends SIGTERM, see gracefulShutdown)
const cleanup = (): void => rmSync(dir, { recursive: true, force: true });
let running: Awaited<ReturnType<typeof bootstrap>>;
try {
  const dataRoot = join(dir, "data");
  mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
  copyFileSync(new URL("../fixtures/bar4.qxf", import.meta.url), join(dataRoot, "fixtures", "bar4.qxf"));
  copyFileSync(new URL("../fixtures/spot.qxf", import.meta.url), join(dataRoot, "fixtures", "spot.qxf"));
  copyFileSync(new URL("../fixtures/wash-zones.qxf", import.meta.url), join(dataRoot, "fixtures", "wash-zones.qxf"));
  copyFileSync(new URL("../fixtures/mode-par.qxf", import.meta.url), join(dataRoot, "fixtures", "mode-par.qxf")); // not patched: the T6 tests patch it themselves
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ version: 1, server: { authToken: "ui-test-token" }, plugins: { light: { universes: 2, discovery: false, osc: { enabled: false }, os2l: { port: 0, advertise: false }, ableset: { port: 39999 }, output: { bindAddress: "127.0.0.1", artnetPort, routes: [{ universe: 1, artnet: { portAddress: 0, targets: ["127.0.0.2"] } }, { universe: 2, artnet: { portAddress: 1, targets: ["127.0.0.2"] } }] }, midi: { active: "local", profiles: { local: { inputs: [], rtp: { enabled: false } } } } } } }),
  );
  running = await bootstrap({ configPath: join(dir, "config.json"), port, host: "127.0.0.1", log: () => undefined, light: { dataRoot, midiNative: null, serial: new FakeSerial() } });
  await running.auth.setPin("regisseur", "1234");
  await running.auth.setPin("admin", "9999");
  await running.auth.setPin("benevole", "5678");
  await running.auth.setPin("lecture", "1357");
  const run = (name: string, args: unknown = {}) => running.light.commands.invoke(name, args, systemContext());
  await run("import.qxw", { xml: readFileSync(new URL("../fixtures/synthetic.qxw", import.meta.url), "utf8"), apply: true });
  await run("venue.fixture.put", { fixture: { id: "spot", name: "Lyre", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 1 } });
  await run("song.put", { song: { id: "chant", title: "Chant test", bpm: 100, mood: ["joie"], sections: [{ id: "intro", name: "Intro", look: "checker", cue: "début" }, { id: "refrain", name: "Refrain", look: "palette" }] } });
  await run("notes.set", { collection: "looks", id: "checker", notes: "note de test" });
  console.log(`ui test server on http://127.0.0.1:${port}`);
} catch (error) {
  cleanup();
  throw error;
}
let stopping = false;
const shutdown = (): void => {
  if (stopping) return;
  stopping = true;
  void running.stop().finally(() => {
    cleanup();
    process.exit(0);
  });
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
