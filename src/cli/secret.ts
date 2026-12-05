/**
 * `light pin` and `light password`: how a password is read (never from the command line, which the shell history and
 * the process list keep) and how a secret is written: by the running server when there is one, else into the config.
 */
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import type { AuthService } from "../core/auth.js";
import type { ConfigStore } from "../core/config-store.js";
import type { SecretKind } from "../core/input-limits.js";
import { CliError, localServerUrl, reachable } from "./client.js";

const withoutLineEnd = (text: string): string => text.replace(/\r?\n$/, "");

/** From `--password-file`, else from standard input; at a terminal, asked twice without echo. */
export async function readPassword(file: string | undefined): Promise<string> {
  if (file !== undefined) return withoutLineEnd(await readFile(file, "utf8"));
  if (!process.stdin.isTTY) {
    let text = "";
    for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk;
    return withoutLineEnd(text);
  }
  const first = await ask("Mot de passe : ");
  if ((await ask("Encore une fois : ")) !== first) throw new CliError("Les deux saisies diffèrent.");
  return first;
}

async function ask(question: string): Promise<string> {
  const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
  process.stderr.write(question);
  const lines = createInterface({ input: process.stdin, output: muted, terminal: true });
  try {
    return await lines.question("");
  } finally {
    lines.close();
    process.stderr.write("\n");
  }
}

/** A running server rewrites the whole config from memory on every save: it must make the change itself. */
export async function writeSecret(machine: { store: ConfigStore; auth: AuthService; token: string }, userId: string, kind: SecretKind, value: string): Promise<void> {
  const base = localServerUrl(machine.store);
  if (!(await reachable(base))) return machine.auth.setSecret(userId, kind, value);
  const res = await fetch(`${base}/api/auth/users/${encodeURIComponent(userId)}/${kind}`, { method: "PUT", headers: { authorization: `Bearer ${machine.token}`, "content-type": "application/json" }, body: JSON.stringify({ [kind]: value }) });
  if (!res.ok) throw new CliError(((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText);
}
