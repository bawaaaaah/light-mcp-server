import { say } from "../../../core/lang.js";
import { CommandError } from "./registry.js";

export function assertStandbyIfRequired(standby: () => boolean, requireStandby: boolean | undefined): void {
  if (requireStandby && !standby()) {
    throw new CommandError("failed", say("la sortie est en direct : la lyre bougerait réellement, confirmer d'abord", "the output is live: the head would really move, confirm first"), { reason: "output-live" });
  }
}
