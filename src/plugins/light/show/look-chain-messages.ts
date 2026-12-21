import { say } from "../../../core/lang.js";
import type { ChainIssue } from "./look-chain.js";

export function chainIssueMessage(issue: ChainIssue): string {
  if (issue.kind === "self") return say(`le look ${issue.look} ne peut pas s'enchaîner lui-même`, `look ${issue.look} cannot chain to itself`);
  if (issue.kind === "missing") return say(`look suivant introuvable : ${issue.target}`, `next look not found: ${issue.target}`);
  return say(`le look ${issue.look} compte les cycles de son mouvement, mais n'en a pas`, `look ${issue.look} counts its move's cycles but has no move`);
}
