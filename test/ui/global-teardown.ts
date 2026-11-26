import { removeRunDir } from "../setup/temp-root.js";

/** Removes the run directory the config made for the server and the specs. */
export default function globalTeardown(): void {
  if (process.env.UI_RUN_DIR) removeRunDir(process.env.UI_RUN_DIR);
}
