import { say } from "../../../core/lang.js";
import type { ChainIssue } from "./look-chain.js";

export function chainIssueMessage(issue: ChainIssue): string {
  switch (issue.kind) {
    case "self":
      return say(`le look ${issue.look} ne peut pas s'enchaîner lui-même`, `look ${issue.look} cannot chain to itself`);
    case "missing":
      return say(`look suivant introuvable : ${issue.target}`, `next look not found: ${issue.target}`);
    case "no-move":
      return say(`le look ${issue.look} compte les cycles de son mouvement, mais n'en a pas`, `look ${issue.look} counts its move's cycles but has no move`);
    default:
      return issue satisfies never;
  }
}
