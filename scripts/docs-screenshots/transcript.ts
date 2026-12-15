/**
 * What a conversation step records. The user's messages and the assistant's comments are written by hand in the scenario
 * (the comments are templates filled with figures that come back from the tools); every tool row stands for calls that
 * really ran against the server.
 */

/**
 * How a tool row ended:
 * - `read`: the call only reads;
 * - `verified`: a write that was read back (from the server, or from what the simulated node shows) and matched;
 * - `set`: a write acknowledged by the server and not read back (« set », never « read back »);
 * - `dry-run`: the call showed what a write would change and wrote nothing.
 */
export type Badge = "read" | "verified" | "set" | "dry-run";

export interface ToolRow {
  tool: string;
  /** How many calls the row stands for (same tool, same badge, one after another). */
  count: number;
  /** A reading of the simulated Art-Net node (what the wire carries), not a tool call. */
  node?: boolean;
  /** What came back, in a few words, built from the replies. */
  summary: string;
  badge: Badge;
}

export type Block = { kind: "tools"; rows: ToolRow[] } | { kind: "assistant"; paragraphs: string[]; list?: { mark: "ok" | "fix" | "missing" | "plain"; text: string }[] };

export interface Step {
  id: string;
  title: string;
  /** What the person typed. */
  user: string;
  /** A message pasted by the person (from someone else): shown as a quote. */
  pasted?: string[];
  blocks: Block[];
  /** A document produced by the step, shown under the chat. */
  document?: { kind: "markdown" | "svg"; title: string; content: string }[];
}

export interface Conversation {
  steps: Step[];
  /** Figures measured during the run. */
  facts: { tools: number; toolListBytes: number; instructionsChars: number; toolCalls: number; listedCalls: number; verifiedWrites: number; writesSetOnly: number };
}

/** Builds steps while the scenario runs: tool rows are merged, assistant text is added in order. */
export class StepBuilder {
  private rows: ToolRow[] = [];
  private readonly blocks: Block[] = [];
  document: Step["document"];

  constructor(readonly id: string, readonly title: string, readonly user: string, readonly pasted?: string[]) {}

  /** One tool call done (or several, summarised): rows of the same tool and badge in a row become one. */
  row(tool: string, badge: Badge, summary: string): ToolRow {
    const last = this.rows.at(-1);
    if (last?.tool === tool && last.badge === badge) {
      last.count++;
      last.summary = `${last.summary} · ${summary}`;
      return last;
    }
    const row: ToolRow = { tool, count: 1, summary, badge };
    this.rows.push(row);
    return row;
  }

  /** A reading of the simulated node: what the output really delivered. */
  node(summary: string): ToolRow {
    const row: ToolRow = { tool: "Art-Net node readout", count: 1, summary, badge: "read", node: true };
    this.rows.push(row);
    return row;
  }

  private flush(): void {
    if (this.rows.length) this.blocks.push({ kind: "tools", rows: this.rows });
    this.rows = [];
  }

  say(paragraphs: string[], list?: { mark: "ok" | "fix" | "missing" | "plain"; text: string }[]): void {
    this.flush();
    this.blocks.push({ kind: "assistant", paragraphs, list });
  }

  build(): Step {
    this.flush();
    return { id: this.id, title: this.title, user: this.user, pasted: this.pasted, blocks: this.blocks, document: this.document };
  }
}
