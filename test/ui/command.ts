import type { APIRequestContext, Page, Response } from "@playwright/test";

/** The bearer token test/ui/server.ts configures. */
export const UI_TOKEN = "ui-test-token";

/** Runs a command of the light plugin through a request context; a refusal throws, with the response's body. */
export async function command<T = unknown>(request: APIRequestContext, name: string, data: unknown = {}): Promise<T> {
  const response = await request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: `Bearer ${UI_TOKEN}` }, data });
  if (!response.ok()) throw new Error(`${name}: ${response.status()} ${await response.text()}`);
  return ((await response.json()) as { result: T }).result;
}

type LibraryTrashTracker = {
  delete(args: { id: string; force?: boolean; dropAliases?: boolean }): Promise<void>;
  purge(): Promise<void>;
};

/** Tracks trash entries created by this scenario's browser and cleanup commands. */
export async function trackLibraryTrash(request: APIRequestContext, page: Page): Promise<LibraryTrashTracker> {
  const before = new Set((await command<{ id: string }[]>(request, "library.trash")).map(({ id }) => id));
  const created = new Set<string>();
  const pending: Promise<void>[] = [];
  const capture = (response: Response) => {
    if (!response.ok() || response.request().method() !== "POST" ||
        !/\/commands\/library\.(delete|merge)$/.test(response.url())) return;
    const read = response.json().then(({ result }: { result: { trash?: string; trashed?: { trash: string }[] } }) => {
      if (result.trash) created.add(result.trash);
      for (const { trash } of result.trashed ?? []) created.add(trash);
    });
    pending.push(read);
    void read.catch(() => undefined); // Cleanup awaits the original promise and reports any failure.
  };
  page.on("response", capture);

  return {
    async delete(args) {
      const { trash } = await command<{ trash: string }>(request, "library.delete", args);
      created.add(trash);
    },
    async purge() {
      page.off("response", capture);
      await Promise.all(pending);
      const ids = [...created].filter((id) => !before.has(id));
      if (ids.length) await command(request, "library.trash.empty", { ids });
    },
  };
}
