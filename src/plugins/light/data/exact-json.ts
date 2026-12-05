// Node 22 exposes primitive source text to JSON.parse and can serialize a validated raw token.
// The project's ES2023 TypeScript library predates these methods.
const nativeJson = JSON as JSON & { rawJSON(source: string): object; isRawJSON(value: unknown): boolean };

export function readExactJson(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value !== "number") return value;
    if (context?.source === undefined) throw new Error("Cannot preserve JSON number precision with this runtime");
    return context.source === JSON.stringify(value) ? value : nativeJson.rawJSON(context.source);
  });
}

export const isRawJson = (value: unknown): boolean => nativeJson.isRawJSON(value);
