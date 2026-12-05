// The UI test server is disposable and exclusive to the suite: it starts with empty data on every launch,
// has a single runner and no second client, and contains only data created by the tests or their setup.
import type { APIRequestContext, Page, Response } from "@playwright/test";

/** The bearer token test/ui/server.ts configures. */
export const UI_TOKEN = "ui-test-token";

/** Runs a command of the light plugin through a request context; a refusal throws, with the response's body. */
export async function command<T = unknown>(request: APIRequestContext, name: string, data: unknown = {}): Promise<T> {
  const response = await request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: `Bearer ${UI_TOKEN}` }, data });
  if (!response.ok()) throw new Error(`${name}: ${response.status()} ${await response.text()}`);
  return ((await response.json()) as { result: T }).result;
}

type Listing = { definitions: { id: string }[]; aliases: { id: string }[] };
export type LibraryScenario = {
  /** A command made by the scenario itself (not through the page): run, and what it creates is recorded. */
  call<T = unknown>(name: string, args?: unknown): Promise<T>;
  /** Also listens to another page of the scenario (a page made by hand in the test). */
  watch(page: Page): void;
  /** What the scenario created so far (read from the answers of its own actions), once the answers are read. */
  created(): Promise<{ definitions: string[]; aliases: string[] }>;
  /** Removes exactly what the scenario created (the aliases, the definitions, their trash entries) and checks the library and its trash are as they were. */
  cleanup(): Promise<void>;
};

/**
 * For a scenario that adds to the library: the library, its aliases and its trash are read first, and what the scenario
 * creates is recorded from the answers of its own actions (the browser's, through `page`, and `call`'s), never found
 * afterwards by a difference or a manufacturer, so what was there before is never touched. `cleanup` removes what was recorded and verifies the rest is unchanged.
 */
export async function trackLibrary(request: APIRequestContext, page: Page): Promise<LibraryScenario> {
  const list = () => command<Listing>(request, "library.list");
  const trashIds = async () => (await command<{ id: string }[]>(request, "library.trash")).map(({ id }) => id);
  const first = await list();
  const beforeDefinitions = new Set(first.definitions.map(({ id }) => id));
  const beforeAliases = new Set(first.aliases.map(({ id }) => id));
  const beforeTrash = new Set(await trashIds());
  const definitions: string[] = [];
  const aliases: string[] = [];
  const trash = new Set<string>();
  const pending: Promise<void>[] = [];
  const readFailures: string[] = [];
  type Answer = { id?: string; review?: { id?: string }; folder?: string; file?: string; unchanged?: boolean; alias?: { id?: string }; trash?: string; trashed?: { trash: string }[] };
  const record = (name: string, args: unknown, result: Answer | undefined): void => {
    if (!result || (args as { dryRun?: boolean } | undefined)?.dryRun) return;
    const addDefinition = (id: string | undefined) => { if (id && !beforeDefinitions.has(id) && !definitions.includes(id)) definitions.push(id); };
    if (name === "library.duplicate") addDefinition(result.id);
    if (name === "library.edit") addDefinition(result.id ?? result.review?.id); // the saved file's review: its id is the library id (venue/<file>)
    if (name === "fixture.definition.add" && !result.unchanged && result.folder && result.file) addDefinition(`${result.folder}/${result.file}`);
    if (name === "library.merge" && result.alias?.id && !beforeAliases.has(result.alias.id) && !aliases.includes(result.alias.id)) aliases.push(result.alias.id);
    for (const id of [result.trash, ...(result.trashed ?? []).map((t) => t.trash)]) if (id && !beforeTrash.has(id)) trash.add(id);
  };
  const names = /\/commands\/(library\.(?:duplicate|edit|merge|delete)|fixture\.definition\.add)$/;
  const listeners: [Page, (response: Response) => void][] = [];
  const watch = (target: Page) => {
    const handler = (response: Response) => {
      const name = names.exec(response.url())?.[1];
      if (!name || !response.ok() || response.request().method() !== "POST") return;
      let args: unknown;
      try { args = response.request().postDataJSON(); } catch { args = undefined; }
      if ((args as { dryRun?: boolean } | undefined)?.dryRun) return;
      pending.push(response.json()
        .then((body: { result?: Answer }) => record(name, args, body.result))
        .catch((error: unknown) => { readFailures.push(`could not read ${name} response: ${String(error)}`); }));
    };
    target.on("response", handler);
    listeners.push([target, handler]);
  };
  watch(page);
  const settled = async () => { await Promise.all(pending); };
  return {
    async call<T = unknown>(name: string, args: unknown = {}) {
      const result = await command<T>(request, name, args);
      record(name, args, result as Answer);
      return result;
    },
    watch,
    async created() {
      await settled();
      if (readFailures.length) throw new Error(readFailures.join("; "));
      return { definitions: [...definitions], aliases: [...aliases] };
    },
    async cleanup() {
      for (const [target, handler] of listeners) target.off("response", handler);
      await settled();
      const now = await list();
      for (const id of aliases) if (now.aliases.some((a) => a.id === id)) await command(request, "library.unalias", { id });
      for (const id of [...definitions].reverse()) {
        if (!(await list()).definitions.some((d) => d.id === id)) continue;
        record("library.delete", {}, await command<Answer>(request, "library.delete", { id, force: true }));
      }
      const kept = new Set(await trashIds());
      const ours = [...trash].filter((id) => kept.has(id));
      if (ours.length) await command(request, "library.trash.empty", { ids: ours });
      const after = await list();
      const problems = [...readFailures];
      const same = (a: Set<string>, b: string[]) => a.size === b.length && b.every((id) => a.has(id));
      if (!same(beforeDefinitions, after.definitions.map((d) => d.id))) problems.push("the library's definitions are not as they were");
      if (!same(beforeAliases, after.aliases.map((a) => a.id))) problems.push("the library's aliases are not as they were");
      if (!same(beforeTrash, await trashIds())) problems.push("the library's trash is not as it was");
      if (problems.length) throw new Error(`library cleanup: ${problems.join("; ")}`);
    },
  };
}
