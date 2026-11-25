import type { APIRequestContext } from "@playwright/test";

/** The bearer token test/ui/server.ts configures. */
export const UI_TOKEN = "ui-test-token";

/** Runs a command of the light plugin through a request context; a refusal throws, with the response's body. */
export async function command<T = unknown>(request: APIRequestContext, name: string, data: unknown = {}): Promise<T> {
  const response = await request.post(`/api/plugins/light/commands/${name}`, { headers: { authorization: `Bearer ${UI_TOKEN}` }, data });
  if (!response.ok()) throw new Error(`${name}: ${response.status()} ${await response.text()}`);
  return ((await response.json()) as { result: T }).result;
}
