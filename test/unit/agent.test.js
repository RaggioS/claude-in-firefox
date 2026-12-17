import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../../extension/content/agent.js', import.meta.url), 'utf8');
const same = (a, b) => assert.deepEqual(JSON.parse(JSON.stringify(a)), b); // vm objects have another prototype

const REFUSED = "Security check failed: a saved password may have been filled into this tab, so Claude's script did not run. Use a different tab, on a different site, or the person using this browser can finish here.";

// A root with the password fields it holds directly and the other elements (shadow hosts, frames) in it.
const root = (fields = [], all = []) => ({ querySelectorAll: (sel) => (sel === '*' ? all : fields) });
const pw = (value) => ({ value });
const host = (shadow) => ({ tagName: 'DIV', openOrClosedShadowRoot: shadow });
const frame = (doc) => ({ tagName: 'IFRAME', get contentDocument() { if (doc instanceof Error) throw doc; return doc; } });

async function evaluate(document, code = '1 + 1') {
  const ctx = vm.createContext({
    document, location: { href: 'https://example.com/' }, self: { origin: 'https://example.com' },
    CifPolicy: { check: () => null }, window: { eval: (c) => vm.runInNewContext(c) }, exportFunction: (f) => f,
  });
  vm.runInContext(src, ctx);
  return ctx.__cifAgent.run('evaluate', [code], [], 0);
}

test('javascript_tool: no password field, or an empty one, runs the script', async () => {
  same(await evaluate(root()), { value: '2' });
  same(await evaluate(root([pw('')], [])), { value: '2' });
});

test('javascript_tool: a password field with a value refuses before the script runs', async () => {
  let ran = false;
  const doc = root([pw('hunter2')]);
  const ctx = vm.createContext({ document: doc, location: { href: 'https://example.com/' }, self: { origin: 'https://example.com' },
    CifPolicy: { check: () => null }, window: { eval: (c) => { if (c !== '0') ran = true; return 1; } } });
  vm.runInContext(src, ctx);
  same(await ctx.__cifAgent.run('evaluate', ['1'], [], 0), { error: REFUSED });
  assert.equal(ran, false);
});

test('javascript_tool: a password the script made the page fill in withholds the result', async () => {
  const fields = [];
  const doc = root(fields);
  const ctx = vm.createContext({ document: doc, location: { href: 'https://example.com/' }, self: { origin: 'https://example.com' },
    CifPolicy: { check: () => null }, window: { eval: (c) => { if (c !== '0') fields.push(pw('hunter2')); return 'secret'; } } });
  vm.runInContext(src, ctx);
  same(await ctx.__cifAgent.run('evaluate', ['load a login frame'], [], 0), { error: REFUSED });
});

test('javascript_tool: deeply nested shadow roots and object/embed documents are searched', async () => {
  let deep = root([pw('x')]);
  for (let i = 0; i < 12; i++) deep = root([], [host(deep)]);
  same(await evaluate(deep), { error: REFUSED });
  same(await evaluate(root([], [{ tagName: 'OBJECT', contentDocument: root([pw('x')]) }])), { error: REFUSED });
  same(await evaluate(root([], [{ tagName: 'EMBED', contentDocument: null }])), { value: '2' });
  let frames = root([pw('x')]);
  for (let i = 0; i < 8; i++) frames = root([], [frame(frames)]); // nested documents are cut off at some depth
  same(await evaluate(frames), { value: '2' });
});

test('javascript_tool: shadow roots and same-origin frames count, cross-origin frames cannot be read', async () => {
  same(await evaluate(root([], [host(root([pw('x')]))])), { error: REFUSED });
  same(await evaluate(root([], [frame(root([pw('x')]))])), { error: REFUSED });
  same(await evaluate(root([], [frame(root([], [host(root([pw('x')]))]))])), { error: REFUSED });
  same(await evaluate(root([], [frame(null), frame(new Error('cross-origin')), host(null)])), { value: '2' });
});
