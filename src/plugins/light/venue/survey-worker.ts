/** Bundle adjustment can take many DMX frames. Run one numerical fit off the engine's event loop. */
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { Survey, SurveyResult } from "./triangulate.js";

export function fitInWorker(survey: Survey): Promise<SurveyResult> {
  const source = import.meta.url.endsWith(".ts");
  const module = new URL(source ? "./triangulate.ts" : "./triangulate.js", import.meta.url).href;
  // A worker evaluated from a string otherwise looks up packages in the launch directory. The source test
  // runner can load this module through CommonJS, where tsx supplies import.meta.url but no import.meta.resolve.
  const loader = source ? import.meta.resolve?.("tsx/esm/api") ?? pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm/api")).href : undefined;
  // The source checkout runs through tsx, the installed server loads plain compiled ESM.
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const load = workerData.loader
      ? import(workerData.loader).then(({ tsImport }) => tsImport(workerData.module, workerData.module))
      : import(workerData.module);
    load.then(({ triangulate }) => parentPort.postMessage(triangulate(workerData.survey)));
  `, { eval: true, execArgv: [], workerData: { module, loader, survey } });
  return new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error(`triangulation worker exited before returning a solution (${code})`)));
  });
}
