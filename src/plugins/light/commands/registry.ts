/**
 * The single command layer (docs/architecture.md, "Principes" §2). Every action — web UI, MIDI,
 * OSC, MCP, song timeline, CLI — goes through `invoke()`, which:
 *   1. validates the arguments (zod),
 *   2. checks the caller's right,
 *   3. runs the command,
 *   4. publishes a "command" event (live topics, MIDI feedback, log) and asks the engine for a frame.
 *
 * MCP tools and HTTP routes are generated from this registry: no business logic lives in adapters.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { z, type ZodTypeAny } from "zod";
import { say } from "../../../core/lang.js";
import type { Domain } from "./domains.js";

export type Origin = "ui" | "midi" | "osc" | "os2l" | "ableset" | "mcp" | "timeline" | "cli" | "system";

export interface CommandContext {
  origin: Origin;
  /** A live.adjust launch restricts every descendant, including when forwarded to another command. */
  safeLooksOnly?: true;
  /** Right check for the current caller; system/cli callers pass everything. */
  can(right: string): boolean;
  /** Who is calling, as people read it (user name, « jeton maître »…), for the activity log. */
  who?: string;
  /** The caller's role (id), for rules that apply to some roles only. */
  role?: string;
  /** The caller's account as a stable key (`user:<id>`, `master`; never a credential): per-account quotas. */
  caller?: string;
  /**
   * The live connection the call came over (REST over the WebSocket control channel), from the transport itself: a
   * browser's Web MIDI relay. Absent for plain HTTP, MCP and the CLI, whatever their arguments say.
   */
  connection?: string;
  /** Binary HTTP transport, set only by the server adapter. */
  binary?: { upload?: Uint8Array };
}

export interface CommandDef<S extends ZodTypeAny = ZodTypeAny, R = unknown> {
  name: string; // dotted, e.g. "dmx.set"
  title: string; // short French label for UIs
  /** The English title, for an interface that asks for English (`x-light-lang`): `commandTitle` answers the matching one. */
  titleEn: string;
  /**
   * The MCP annotations beyond `readOnly` (tool-hints.ts; docs/specs/mcp.md, « Annotations des outils »): D destructive,
   * I idempotent, O open world, "" none of them. Every command that writes gives them; a read-only one only "O", when it
   * looks at the network, the hardware or another program.
   */
  hints?: ToolHintCode;
  /**
   * What it changes (domains.ts): copied into its event (light:command), the screens showing one of them read again.
   * Every command that writes says it (`[]` when no screen shows what it changes); a read-only one never does.
   */
  changes?: readonly Domain[];
  description: string; // for MCP tool descriptions
  /** Right required, e.g. "commands:dmx". */
  right: string;
  schema: S;
  /** Read-only commands do not change state (no frame request, no undo). */
  readOnly?: boolean;
  /** Whether this call only says what it would do (a dry run): like a read, no frame, no event, no activity line. */
  dry?(args: z.infer<S>): boolean;
  /** MCP tool profile(s) this command belongs to. */
  profiles?: ("setup" | "design" | "live")[];
  /** Remove private payloads before publishing a command event. */
  origins?: readonly Origin[];
  eventArgs?(args: z.infer<S>): unknown;
  run(args: z.infer<S>, ctx: CommandContext): R | Promise<R>;
}

/** The codes of `CommandDef.hints`, in this order: D destructive, I idempotent, O open world. */
export type ToolHintCode = "" | "D" | "I" | "O" | "DI" | "DO" | "IO" | "DIO";

/** A command's argument fields, by name (MCP tool input, OSC parameters): none when its schema is not an object. */
export const argsShape = (def: Pick<CommandDef, "schema">): z.ZodRawShape => (def.schema instanceof z.ZodObject ? def.schema.shape : {});

/** The command's title in the language of the request being answered (French by default). */
export const commandTitle = (def: Pick<CommandDef, "title" | "titleEn">): string => say(def.title, def.titleEn);

export const allowsOrigin = (def: Pick<CommandDef, "origins">, origin: Origin): boolean => !def.origins || def.origins.includes(origin);

export class CommandError extends Error {
  constructor(
    readonly code: "unknown" | "invalid" | "forbidden" | "failed",
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

export interface CommandEvent {
  name: string;
  origin: Origin;
  args: unknown;
  ok: boolean;
  error?: string;
  at: number;
  who?: string;
  /** The command's `changes` (CommandDef). */
  changes?: readonly Domain[];
}

export class CommandRegistry {
  private suspended?: string;
  private readonly executing = new AsyncLocalStorage<symbol>();
  private readonly inFlight = new Set<symbol>();

  /** A failed migration may fence the runtime. No older async command may still resume and
   * publish files after that fence. Direct, idle integrations can also publish. */
  assertExclusiveCommand(): void {
    const current = this.executing.getStore();
    if (this.inFlight.size && (this.inFlight.size !== 1 || !current || !this.inFlight.has(current))) {
      throw new CommandError("failed", say("Une commande est encore en cours. Réessayez la modification de définition.",
        "Another command is still running. Retry the definition edit."));
    }
  }

  suspend(reason: string): void { this.suspended = reason; }

  private readonly commands = new Map<string, CommandDef>();
  private readonly listeners = new Set<(e: CommandEvent) => void>();

  /** Runs synchronously before an authorized mutation, including asynchronous commands. */
  onBeforeChange?: (name: string, changes: readonly Domain[] | undefined) => void;

  /** Called after every successful state-changing command (the engine renders immediately). */
  onStateChange: () => void = () => undefined;

  register<S extends ZodTypeAny, R>(def: CommandDef<S, R>): void {
    if (this.commands.has(def.name)) throw new Error(`command ${def.name} registered twice`);
    this.commands.set(def.name, def);
  }

  list(): CommandDef[] {
    return [...this.commands.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  get(name: string): CommandDef | undefined {
    return this.commands.get(name);
  }

  onCommand(fn: (e: CommandEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  async invoke(name: string, rawArgs: unknown, ctx: CommandContext): Promise<unknown> {
    if (this.suspended) throw new CommandError("failed", this.suspended);
    const def = this.commands.get(name);
    if (!def) throw new CommandError("unknown", say(`commande inconnue : ${name}`, `unknown command: ${name}`));
    if (!ctx.can(def.right) || !allowsOrigin(def, ctx.origin)) throw new CommandError("forbidden", say(`droit requis : ${def.right}`, `right required: ${def.right}`));
    const parsed = def.schema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      // the first problem, where it is: a person or an AI client can act on it without the details
      const first = parsed.error.issues[0];
      // a refusal written for people (a schema refine's own sentence) is said as it is, without the technical frame
      if (first?.code === "custom") throw new CommandError("invalid", first.message, parsed.error.flatten());
      const where = first?.path.length ? `${first.path.join(".")}${say(" : ", ": ")}` : "";
      throw new CommandError("invalid", say(`arguments invalides pour ${name}${first ? ` (${where}${first.message})` : ""}`, `invalid arguments for ${name}${first ? ` (${where}${first.message})` : ""}`), parsed.error.flatten());
    }
    const quiet = Boolean(def.readOnly) || def.dry?.(parsed.data) === true;
    const event: CommandEvent = { name, origin: ctx.origin, args: def.eventArgs ? def.eventArgs(parsed.data) : parsed.data, ok: true, at: Date.now(), ...(ctx.who ? { who: ctx.who } : {}), ...(def.changes ? { changes: def.changes } : {}) };
    const execution = Symbol(name);
    this.inFlight.add(execution);
    try {
      if (!quiet) this.onBeforeChange?.(name, def.changes);
      const result = await this.executing.run(execution, () => def.run(parsed.data, ctx));
      if (!quiet && !this.suspended) this.onStateChange();
      return result;
    } catch (err) {
      event.ok = false;
      event.error = err instanceof Error ? err.message : String(err);
      if (err instanceof CommandError) throw err;
      throw new CommandError("failed", event.error);
    } finally {
      this.inFlight.delete(execution);
      if (!quiet && !this.suspended) for (const l of this.listeners) l(event);
    }
  }
}

/** Context for internal callers (engine, timeline, tests): every right granted. */
export const systemContext = (origin: Origin = "system"): CommandContext => ({ origin, can: () => true });

/**
 * Callers where someone can answer a confirmation: the interface (a dialog), an AI client (it asks
 * its user, then sends `confirm: true`), the command line. A MIDI pad, an OSC message, the DJ
 * software or a song's timeline cannot: what needs a yes is refused from there.
 */
export const ANSWERING_ORIGINS: readonly Origin[] = ["ui", "mcp", "cli"];
