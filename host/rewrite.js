// REPL semantics for javascript_tool: plain code is eval'd as-is (eval already returns the last
// expression); code with top-level await is wrapped in an async IIFE that returns its last expression.
import { parse } from './vendor/acorn.mjs';

const opts = { ecmaVersion: 'latest', sourceType: 'script' };

export function replCode(code) {
  try { parse(code, opts); return code; } catch {}
  let ast;
  try { ast = parse(code, { ...opts, allowAwaitOutsideFunction: true }); }
  catch { return code; } // real syntax error: let the page report it
  const last = ast.body.at(-1);
  if (last?.type !== 'ExpressionStatement') return `(async () => {\n${code}\n})()`;
  const head = code.slice(0, last.start);
  const expr = code.slice(last.expression.start, last.expression.end);
  return `(async () => {\n${head}\nreturn (${expr});\n})()`;
}
