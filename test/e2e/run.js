// End-to-end: temporary Firefox profile (web-ext) + extension + native host + MCP server over stdio.
// Installs the native host manifest for the current checkout. Closes Firefox when done.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { startFixtures } from './fixtures.js';
import { ensureNativeManifest } from '../../host/install.js';
import { listProfiles } from '../../host/paths.js';

const root = fileURLToPath(new URL('../..', import.meta.url));
const B = 'http://127.0.0.1:8765';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

function mcpClient() {
  const proc = spawn(process.execPath, [`${root}host/cif.js`, 'mcp'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const pending = new Map();
  let buf = '', next = 1;
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      pending.get(msg.id)?.(msg);
    }
  });
  const rpc = (method, params) => new Promise((resolve) => {
    const id = next++;
    pending.set(id, resolve);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const call = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
  return { proc, rpc, call };
}

const textOf = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');

async function step(name, fn) {
  try { await fn(); results.push(['PASS', name]); }
  catch (e) { results.push(['FAIL', name, e.message.replace(/\s+/g, ' ').slice(0, 400)]); }
}

const fixtures = await startFixtures();
ensureNativeManifest();
const webExt = spawn(`${root}node_modules/.bin/web-ext`, ['run', '--source-dir', `${root}extension`, '--no-reload', '--no-input',
  '--firefox', process.env.FIREFOX ?? '/Applications/Firefox.app/Contents/MacOS/firefox'], { stdio: 'ignore' });

try {
  for (let i = 0; i < 120 && !listProfiles().length; i++) await sleep(250);
  assert.ok(listProfiles().length, 'extension connected to the native host');
  const mcp = mcpClient();
  const init = await mcp.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
  let tabId;

  await step('initialize + tools/list', async () => {
    assert.equal(init.result.serverInfo.name, 'claude-in-firefox');
    const { result } = await mcp.rpc('tools/list', {});
    assert.ok(result.tools.some((t) => t.name === 'navigate'));
  });

  await step('tabs_context_mcp createIfEmpty', async () => {
    const t = textOf(await mcp.call('tabs_context_mcp', { createIfEmpty: true }));
    tabId = Number(/tabId (\d+)/.exec(t)[1]);
    assert.ok(tabId > 0, t);
  });

  await step('navigate (direct)', async () => {
    const t = textOf(await mcp.call('navigate', { url: `${B}/plain`, tabId }));
    assert.match(t, /Navigated to http:\/\/127\.0\.0\.1:8765\/plain/);
  });

  await step('navigate (with redirect)', async () => {
    const t = textOf(await mcp.call('navigate', { url: `${B}/redirect`, tabId }));
    assert.match(t, /Navigated to http:\/\/127\.0\.0\.1:8765\/plain/);
  });

  await step('get_page_text uses Readability', async () => {
    const t = textOf(await mcp.call('get_page_text', { tabId }));
    assert.match(t, /Paragraph 1 of the fixture article/);
    assert.match(t, /Paragraph 8/);
  });

  await step('javascript_tool sees page variables', async () => {
    assert.equal(textOf(await mcp.call('javascript_tool', { action: 'javascript_exec', text: 'window.pageVar + 1', tabId })), '43');
  });

  await step('javascript_tool top-level await + objects', async () => {
    const t = textOf(await mcp.call('javascript_tool', { action: 'javascript_exec', text: 'const r = await Promise.resolve({ a: [1, 2] });\nr', tabId }));
    assert.deepEqual(JSON.parse(t), { a: [1, 2] });
  });

  await step('javascript_tool reports page errors', async () => {
    assert.match(textOf(await mcp.call('javascript_tool', { action: 'javascript_exec', text: 'nope.x', tabId })), /ReferenceError/);
  });

  await step('screenshot returns an image and a coordinate frame', async () => {
    const r = await mcp.call('computer', { action: 'screenshot', tabId });
    assert.match(textOf(r), /Coordinate frame: \d+x\d+/);
    assert.ok(r.content.some((c) => c.type === 'image' && c.data.length > 1000));
  });

  await step('zoom', async () => {
    const r = await mcp.call('computer', { action: 'zoom', region: [0, 0, 200, 100], tabId });
    assert.ok(r.content.some((c) => c.type === 'image'));
  });

  await step('strict script CSP: javascript_tool reports the block', async () => {
    await mcp.call('navigate', { url: `${B}/csp`, tabId });
    const t = textOf(await mcp.call('javascript_tool', { action: 'javascript_exec', text: "document.getElementById('t').textContent", tabId }));
    assert.match(t, /Content Security Policy blocks JavaScript evaluation/);
  });

  await step('strict style CSP: indicator keeps its styles', async () => {
    await mcp.call('navigate', { url: `${B}/style-csp`, tabId });
    await sleep(300);
    const t = textOf(await mcp.call('javascript_tool', { action: 'javascript_exec', text: "document.querySelector('cif-indicator')?.dataset.cifStyled", tabId }));
    assert.equal(t, 'true');
  });

  await step('deny-list blocks navigation', async () => {
    const r = await mcp.call('navigate', { url: 'https://www.paypal.com', tabId });
    assert.ok(r.isError);
    assert.match(textOf(r), /deny-list/);
  });

  await step('tabs outside the session are rejected', async () => {
    const r = await mcp.call('get_page_text', { tabId: 999999 });
    assert.ok(r.isError);
    assert.match(textOf(r), /not in this session's group/);
  });

  await step('tabs_create_mcp + tabs_close_mcp', async () => {
    const t = textOf(await mcp.call('tabs_create_mcp'));
    const created = Number(/Tab ID: (\d+)/.exec(t)[1]);
    assert.match(textOf(await mcp.call('tabs_close_mcp', { tabId: created })), new RegExp(`Closed tab ${created}`));
  });

  await step('parallel calls of one session are serialized', async () => {
    const rs = await Promise.all([mcp.call('tabs_create_mcp'), mcp.call('tabs_create_mcp')]);
    const ids = rs.map((r) => Number(/Tab ID: (\d+)/.exec(textOf(r))[1]));
    const ctx = textOf(await mcp.call('tabs_context_mcp'));
    for (const id of ids) assert.match(ctx, new RegExp(`tabId ${id}:`));
    for (const id of ids) await mcp.call('tabs_close_mcp', { tabId: id });
  });

  await step('second session is isolated from the first', async () => {
    const other = mcpClient();
    await other.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e2', version: '0' } });
    const r = await other.call('get_page_text', { tabId });
    assert.ok(r.isError);
    other.proc.kill();
  });

  mcp.proc.kill();
} finally {
  webExt.kill('SIGINT');
  fixtures.close();
  await sleep(1000);
}

for (const r of results) console.log(r.join('  '));
const failed = results.filter((r) => r[0] === 'FAIL').length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
