import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jsonTextProblem } from '../../host/inputs.js';
import { createServer } from '../../host/mcp.js';

test('inputs: JSON text where a number, array or object belongs is named', () => {
  assert.match(jsonTextProblem('navigate', { url: 'https://a.test', tabId: '123' }), /^The "navigate" tool did not run: "tabId" came in quotes, as a string of JSON text, and not as a number\. Send it as a bare number, for example 123/);
  assert.match(jsonTextProblem('browser_batch', { actions: '[{"name":"navigate"}]' }), /"actions" came in quotes.*not as an array/);
  assert.match(jsonTextProblem('browser_batch', { actions: [{ name: 'computer', input: '{"action":"screenshot"}' }] }), /"actions\[0\]\.input" came in quotes.*not as an object/);
  assert.match(jsonTextProblem('browser_batch', { actions: [{ name: 'computer', input: { action: 'scroll', tabId: '5' } }] }), /"actions\[0\]\.input\.tabId" came in quotes.*a number/);
  assert.match(jsonTextProblem('computer', '{"action":"screenshot"}'), /"arguments"/);
});

test('inputs: ordinary input passes, strings that are meant as text too', () => {
  assert.equal(jsonTextProblem('navigate', { url: '123', tabId: 123 }), null);
  assert.equal(jsonTextProblem('computer', { action: 'type', text: '[1,2]', tabId: 4 }), null);
  assert.equal(jsonTextProblem('browser_batch', { actions: [{ name: 'navigate', input: { url: 'x', tabId: 1 } }] }), null);
  assert.equal(jsonTextProblem('nope', { tabId: '1' }), null);
  assert.equal(jsonTextProblem('tabs_context_mcp', {}), null);
});

test('mcp: JSON text input fails before the browser is asked', async () => {
  let calls = 0;
  const { callTool } = createServer({ request: async () => { calls++; return {}; } });
  const r = await callTool('navigate', { url: 'https://a.test', tabId: '123' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /came in quotes/);
  assert.equal(calls, 0);
});
