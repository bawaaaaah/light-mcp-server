/**
 * The UI test server is disposable and exclusive to the suite: it starts with empty data on every launch,
 * has a single runner and no second client, and contains only data created by the tests or their setup.
 *
 * Server for the browser tests: temporary data (Test Bar 4 fixtures, a synthetic wash with zones, synthetic QLC+ workspace
 * imported, one moving head on universe 2), PINs set (régisseur 1234, admin 9999, bénévole 5678, lecture 1357), auth token
 * "ui-test-token", built UI served on PORT. The output is bound to loopback (a broadcast or a multicast
 * never leaves the machine) on its own Art-Net port, UI_ARTNET_PORT (16455 by default). The end-to-end
 * tests bind their own ephemeral Art-Net port. DMX USB goes to a fake serial port so the browser tests
 * can run on the stage Mac without sending frames to its lights.
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bootstrap, type Running } from "../../src/index.js";
import { systemContext } from "../../src/plugins/light/commands/registry.js";
import { FakeSerial } from "../fakes/serial.js";
import { assertRunDir, makeRunDir, removeInRun, removeRunDir } from "../setup/temp-root.js";

const port = Number(process.env.PORT ?? 8799);
const artnetPort = Number(process.env.UI_ARTNET_PORT ?? 16455);
// The Playwright config hands over a run directory (UI_RUN_DIR) that the runner removes at its exit: the server must leave
// it in place (the runner may start the server again in the same process, UI mode or an editor extension) and only empties
// what it wrote itself. A manual launch makes its own directory and removes it.
const given = process.env.UI_RUN_DIR !== undefined && process.env.UI_RUN_DIR !== "";
const dir = given ? assertRunDir(process.env.UI_RUN_DIR!, "ui") : makeRunDir("ui");
// the directory is checked now: a link that replaced it is not followed. At start a failure stops the server with its error.
const own = (): void => removeInRun(dir, ["data", "config.json"]);
// Every way out is covered from the first resource on: "exit" fires on a rejected top-level await and on a signal turned
// into an exit (the handlers below), including one that arrives while the server is still starting.
process.on("exit", () => {
  try {
    if (given) own();
    else removeRunDir(dir);
  } catch {
    // an exit is no place to fail: what is left is swept later
  }
});
let running: Running | undefined; // eslint-disable-line prefer-const -- set once started
const stop = (): void => {
  if (!running) process.exit(0); // still starting: the "exit" handler removes the directory
  running.stop().then(
    () => process.exit(0),
    (error: unknown) => {
      console.error(error);
      process.exit(1);
    },
  );
};
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, stop);
// Playwright killed without teardown (its own SIGTERM): the server would stay on its port with its directory. The config
// hands over Playwright's pid; stdin cannot tell, Playwright does not keep it open, and ppid cannot either, the shell
// and npx between them survive.
const parent = Number(process.env.UI_PARENT_PID);
if (parent > 0) {
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch {
      stop();
    }
  }, 1000).unref();
}
own(); // a previous server of this run left its state behind
const dataRoot = join(dir, "data");
mkdirSync(join(dataRoot, "fixtures"), { recursive: true });
copyFileSync(new URL("../fixtures/bar4.qxf", import.meta.url), join(dataRoot, "fixtures", "bar4.qxf"));
copyFileSync(new URL("../fixtures/spot.qxf", import.meta.url), join(dataRoot, "fixtures", "spot.qxf"));
copyFileSync(new URL("../fixtures/wash-zones.qxf", import.meta.url), join(dataRoot, "fixtures", "wash-zones.qxf"));
copyFileSync(new URL("../fixtures/gobo-spot.qxf", import.meta.url), join(dataRoot, "fixtures", "gobo-spot.qxf")); // not patched either: the partial looks tests patch it themselves
copyFileSync(new URL("../fixtures/dimmer-one-spot.qxf", import.meta.url), join(dataRoot, "fixtures", "dimmer-one-spot.qxf")); // not patched: the raw grid tests patch it themselves
copyFileSync(new URL("../fixtures/two-dimmer-spot.qxf", import.meta.url), join(dataRoot, "fixtures", "two-dimmer-spot.qxf")); // not patched: the raw grid tests patch it themselves
copyFileSync(new URL("../fixtures/gobo-one-spot.qxf", import.meta.url), join(dataRoot, "fixtures", "gobo-one-spot.qxf")); // not patched: the raw grid tests patch it themselves
copyFileSync(new URL("../fixtures/master-spot.qxf", import.meta.url), join(dataRoot, "fixtures", "master-spot.qxf")); // not patched: the raw grid tests patch it themselves
copyFileSync(new URL("../fixtures/mode-par.qxf", import.meta.url), join(dataRoot, "fixtures", "mode-par.qxf")); // not patched: the T6 tests patch it themselves
copyFileSync(new URL("../fixtures/capped-red.qxf", import.meta.url), join(dataRoot, "fixtures", "capped-red.qxf")); // not patched: the ceiling test patches it itself
writeFileSync(
  join(dir, "config.json"),
  JSON.stringify({ version: 1, server: { authToken: "ui-test-token" }, plugins: { light: { universes: 2, discovery: false, osc: { enabled: false }, os2l: { port: 0, advertise: false }, ableset: { port: 39999 }, output: { bindAddress: "127.0.0.1", artnetPort, routes: [{ universe: 1, artnet: { portAddress: 0, targets: ["127.0.0.2"] } }, { universe: 2, artnet: { portAddress: 1, targets: ["127.0.0.2"] } }] }, midi: { active: "local", profiles: { local: { inputs: [], rtp: { enabled: false } } } } } } }),
);
const started: Running = await bootstrap({ configPath: join(dir, "config.json"), port, host: "127.0.0.1", log: () => undefined, light: { dataRoot, midiNative: null, serial: new FakeSerial() } });
await started.auth.setPin("regisseur", "1234");
await started.auth.setPin("admin", "9999");
await started.auth.setPin("benevole", "5678");
await started.auth.setPin("lecture", "1357");
const run = (name: string, args: unknown = {}) => started.light.commands.invoke(name, args, systemContext());
await run("import.qxw", { xml: readFileSync(new URL("../fixtures/synthetic.qxw", import.meta.url), "utf8"), apply: true });
await run("venue.fixture.put", { fixture: { id: "spot", name: "Lyre", manufacturer: "Test", model: "Spot 7", mode: "Standard", universe: 2, address: 1 } });
await run("song.put", { song: { id: "chant", title: "Chant test", bpm: 100, mood: ["joie"], sections: [{ id: "intro", name: "Intro", look: "checker", cue: "début" }, { id: "refrain", name: "Refrain", look: "palette" }] } });
await run("notes.set", { collection: "looks", id: "checker", notes: "note de test" });
running = started;
console.log(`ui test server on http://127.0.0.1:${port}`);
