/** Check the links in a whole show without reinterpreting the rest of its archive data. */
import { say } from "../../../core/lang.js";
import { LookSchema } from "../show/model.js";
import { subLookGraphIssues, subLookIssueMessage, type SubLookNode } from "../show/sub-looks.js";

const linksSchema = LookSchema.pick({ id: true, subLooks: true });

export function archiveSubLookErrors(files: Iterable<readonly [string, string | Uint8Array]>): string[] {
  const graph = new Map<string, SubLookNode>();
  const errors: string[] = [];
  const paths = new Map<string, string>();
  const duplicateIds: string[] = [];
  let hasSubLooks = false;
  for (const [path, text] of files) {
    if (!/^looks\/[^/]+\.json$/.test(path)) continue;
    const value: unknown = JSON.parse(typeof text === "string" ? text : Buffer.from(text).toString("utf8"));
    const parsed = linksSchema.safeParse(value);
    if (parsed.success) {
      const { id, subLooks } = parsed.data;
      hasSubLooks ||= subLooks !== undefined;
      const previous = paths.get(id);
      if (previous !== undefined) duplicateIds.push(say(`identifiant de look ${id} en double : ${previous} et ${path}`, `duplicate look ID ${id}: ${previous} and ${path}`));
      else {
        paths.set(id, path);
        graph.set(id, parsed.data);
      }
    } else if (value !== null && typeof value === "object" && "subLooks" in value) {
      const detail = parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join(", ");
      errors.push(say(`${path} : sous-looks invalides (${detail})`, `${path}: invalid sub-looks (${detail})`));
    }
  }
  // With links, choosing either file for one id could validate a different graph than the one reloaded later.
  if (hasSubLooks && duplicateIds.length) return errors.concat(duplicateIds);
  // An archive may faithfully restore references left by an intentional forced delete. Lint reports them once open.
  for (const issue of subLookGraphIssues(graph)) {
    if (issue.kind !== "missing") errors.push(`look ${issue.parent} — ${subLookIssueMessage(issue)}`);
  }
  return errors;
}
