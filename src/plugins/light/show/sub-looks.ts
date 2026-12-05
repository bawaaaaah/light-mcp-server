import { say } from "../../../core/lang.js";
import { MAX_SUB_LOOK_DEPTH, type SubLookExclusiveIssue, type SubLookIssue } from "./sub-look-graph.js";

export * from "./sub-look-graph.js";

export function subLookIssueMessage(issue: SubLookIssue | SubLookExclusiveIssue): string {
  if (issue.kind === "missing") return say(`sous-look introuvable : ${issue.child}`, `sub-look not found: ${issue.child}`);
  if (issue.kind === "duplicate") return say(`sous-look cité deux fois : ${issue.child}`, `sub-look listed twice: ${issue.child}`);
  if (issue.kind === "exclusive") {
    return say(`le look ${issue.parent} et son sous-look ${issue.child} partagent le groupe exclusif « ${issue.groupName} »`, `look ${issue.parent} and its sub-look ${issue.child} share exclusive group “${issue.groupName}”`);
  }
  const path = issue.path.join(" → ");
  return issue.kind === "cycle"
    ? say(`boucle de sous-looks : ${path}`, `sub-look cycle: ${path}`)
    : say(`profondeur des sous-looks supérieure à ${MAX_SUB_LOOK_DEPTH} : ${path}`, `sub-look depth exceeds ${MAX_SUB_LOOK_DEPTH}: ${path}`);
}
