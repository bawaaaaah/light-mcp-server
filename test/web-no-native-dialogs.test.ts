import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "chai";
import ts from "typescript";

/**
 * The interface asks in its own window (components/AskConfirm.tsx), never in the browser's: a native `confirm`, `alert` or
 * `prompt` cannot be styled, translated, reached by the tests or kept on the dialog stack. The sources are read as syntax,
 * so a comment or a text that merely names `prompt()` is not a call.
 */
const NATIVE = new Set(["confirm", "alert", "prompt"]);
const GLOBALS = new Set(["window", "globalThis", "self", "top", "parent"]);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sources(join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [join(dir, e.name)] : []));
}

/** `file:line` of every call to a native dialog in `text`. */
export function nativeDialogCalls(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && GLOBALS.has(callee.expression.text) ? callee.name.text : undefined;
      if (name !== undefined && NATIVE.has(name)) found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${name}()`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("no native dialog in the interface", () => {
  it("web/src calls neither confirm, alert nor prompt", () => {
    const calls = sources("web/src").flatMap((f) => nativeDialogCalls(f, readFileSync(f, "utf8")));
    expect(calls).to.deep.equal([]);
  });
  it("sees a bare call, a window call and a global call, not a comment or a text", () => {
    expect(nativeDialogCalls("a.tsx", "const a = () => confirm('x');")).to.have.length(1);
    expect(nativeDialogCalls("a.tsx", "window.alert('x'); globalThis.prompt('y');")).to.have.length(2);
    expect(nativeDialogCalls("a.tsx", "// never a prompt()\nconst s = 'confirm(1)'; const c = { confirm() {} }; c.confirm();")).to.deep.equal([]);
  });
});
