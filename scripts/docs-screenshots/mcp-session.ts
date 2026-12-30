/**
 * A real MCP client: it connects to the server over HTTP streamable and calls its tools exactly as an assistant's client
 * would. Every call is recorded (tool, arguments, result) so the images can show what was really called; a tool that
 * answers with an error stops the run.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export interface RecordedCall {
  tool: string;
  args: unknown;
  result: unknown;
  /** The reply as text, as the assistant received it. */
  text: string;
}

export class McpSession {
  private client?: Client;
  readonly calls: RecordedCall[] = [];
  toolNames: string[] = [];
  instructionsLength = 0;
  toolListBytes = 0;

  constructor(private readonly url: string, private readonly token: string) {}

  async connect(): Promise<void> {
    const transport = new StreamableHTTPClientTransport(new URL(this.url), { requestInit: { headers: { Authorization: `Bearer ${this.token}`, "x-light-lang": "en" } } });
    this.client = new Client({ name: "docs-assistant", version: "1.0.0" });
    await this.client.connect(transport);
    const listed = await this.client.listTools();
    this.toolNames = listed.tools.map((tool) => tool.name);
    this.toolListBytes = Buffer.byteLength(JSON.stringify(listed.tools));
    this.instructionsLength = this.client.getInstructions()?.length ?? 0;
  }

  async close(): Promise<void> { await this.client?.close(); }

  /** Calls a tool; throws if it is unknown, or answers with an error. Silent calls (setup) are not recorded. */
  async call<T = unknown>(tool: string, args: Record<string, unknown> = {}, options: { silent?: boolean } = {}): Promise<T> {
    if (!this.client) throw new Error("Not connected");
    if (!this.toolNames.includes(tool)) throw new Error(`The server has no tool named ${tool}`);
    const reply = await this.client.callTool({ name: tool, arguments: args });
    const text = (reply.content as { type: string; text?: string }[]).map((part) => part.text ?? "").join("\n");
    if (reply.isError) throw new Error(`${tool} failed: ${text}`);
    let result: unknown = text;
    try { result = JSON.parse(text); } catch { /* plain text answer */ }
    if (!options.silent) this.calls.push({ tool, args, result, text });
    return result as T;
  }
}
