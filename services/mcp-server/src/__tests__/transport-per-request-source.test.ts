/** Source guard: a transport is built and connected only inside the per-POST builder. */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const SRC = path.resolve(__dirname, "..");
const BUILDER = "transport/handleMcpPost.ts";
const BUILDER_FUNCTION = "connectOne";

const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "__tests__" ? [] : files(full);
    return e.name.endsWith(".ts") ? [full] : [];
  });

function inBuilder(rel: string, node: ts.Node): boolean {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isFunctionDeclaration(n)) return rel === BUILDER && n.name?.text === BUILDER_FUNCTION;
  }
  return false;
}

function violations(): string[] {
  const out: string[] = [];
  for (const file of files(SRC)) {
    const rel = path.relative(SRC, file);
    const source = fs.readFileSync(file, "utf8");
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true);
    if (/\bcurrentAuth\b/.test(source)) out.push(`${rel}: currentAuth`);
    const visit = (n: ts.Node): void => {
      if (ts.isNewExpression(n) && n.expression.getText(sf) === "CustomHTTPTransport" && !inBuilder(rel, n)) {
        out.push(`${rel}: new CustomHTTPTransport outside ${BUILDER_FUNCTION}`);
      }
      // `.connect(` on an MCP Server: any call named connect with one argument whose name mentions transport.
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "connect"
        && n.arguments.some((a) => /transport/i.test(a.getText(sf))) && !inBuilder(rel, n)) {
        out.push(`${rel}: .connect(transport) outside ${BUILDER_FUNCTION}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

it("keeps one transport and one Server per POST", () => {
  expect(violations()).toEqual([]);
});
