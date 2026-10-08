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
const first = (r) => r.content[0].text; // main result block, without the tab context

async function step(name, fn) {
  try { await fn(); results.push(['PASS', name]); }
  catch (e) { results.push(['FAIL', name, e.message.replace(/\s+/g, ' ').slice(0, 400)]); }
}

const fixtures = await startFixtures();
ensureNativeManifest();
// Plain-http traffic to other hosts goes through the fixture server, which plays www.paypal.com (on the deny-list).
const prefs = ['network.proxy.type=1', 'network.proxy.http=127.0.0.1', 'network.proxy.http_port=8765', 'dom.security.https_first=false',
  'dom.security.https_first_pbm=false'].flatMap((p) => ['--pref', p]);
const webExt = spawn(`${root}node_modules/.bin/web-ext`, ['run', '--source-dir', `${root}extension`, '--no-reload', '--no-input', ...prefs,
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

  await step('get_page_text uses the main element (Chrome format)', async () => {
    const t = textOf(await mcp.call('get_page_text', { tabId }));
    assert.match(t, /^Title: Plain fixture\nURL: http:\/\/127\.0\.0\.1:8765\/plain\nSource element: <main>\n---\n/);
    assert.match(t, /Paragraph 8/);
    assert.match(t, /Tab Context:\n- Executed on tabId: \d+\n- Available tabs:\n  • tabId \d+: "Plain fixture" \("http/);
  });

  await step('javascript_tool sees page variables', async () => {
    assert.equal(first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: 'window.pageVar + 1', tabId })), '43');
  });

  await step('javascript_tool top-level await + objects', async () => {
    const t = first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: 'const r = await Promise.resolve({ a: [1, 2] });\nr', tabId }));
    assert.deepEqual(JSON.parse(t), { a: [1, 2] });
  });

  await step('javascript_tool reports page errors as tool errors', async () => {
    const r = await mcp.call('javascript_tool', { action: 'javascript_exec', text: 'nope.x', tabId });
    assert.ok(r.isError);
    assert.match(textOf(r), /^JavaScript execution error: ReferenceError/);
  });

  await step('screenshot returns an image and a coordinate frame', async () => {
    const r = await mcp.call('computer', { action: 'screenshot', tabId });
    assert.match(textOf(r), /^Successfully captured screenshot \(\d+x\d+, jpeg\) - ID: ss_[a-z0-9]{9}/);
    assert.equal(r.content.at(-1).type, 'image');
    const half = await mcp.call('computer', { action: 'screenshot', scale: 0.5, tabId });
    assert.match(textOf(half), / — 0\.5-scale view; coordinate frame: \d+x\d+\./);
    assert.ok(r.content.some((c) => c.type === 'image' && c.data.length > 1000));
  });

  await step('zoom', async () => {
    const r = await mcp.call('computer', { action: 'zoom', region: [0, 0, 200, 100], tabId });
    assert.match(textOf(r), /^Successfully captured zoomed screenshot of region \(0,0\) to \(200,100\) - \d+x\d+ pixels/);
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
    const t = first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: "document.querySelector('[data-cif-styled]')?.dataset.cifStyled", tabId }));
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
    assert.match(textOf(r), /is not in Claude's tab group for this session/);
  });

  await step('tabs_create_mcp + tabs_close_mcp', async () => {
    const t = textOf(await mcp.call('tabs_create_mcp'));
    const created = Number(/Tab ID: (\d+)/.exec(t)[1]);
    assert.match(textOf(await mcp.call('tabs_close_mcp', { tabId: created })), new RegExp(`Closed tab ${created}`));
  });

  await step('read_page / find / form_input / clicks / typing', async () => {
    await mcp.call('navigate', { url: `${B}/form`, tabId });
    await sleep(500);
    const tree = textOf(await mcp.call('read_page', { tabId, filter: 'interactive' }));
    assert.match(tree, /textbox "Full name" \[ref_\d+\] placeholder="Your name"/);
    assert.match(tree, /button "Create account" \[ref_\d+\] type="submit"/);
    assert.match(tree, /\n\nViewport: \d+x\d+/);
    assert.match(tree, /button "Inner button" \[ref_\d+_\d+\]/, 'cross-origin iframe merged into the tree');
    const found = textOf(await mcp.call('find', { tabId, query: 'full name field' }));
    assert.match(found, /^Found \d+ matching elements?\n\n- ref_\d+: textbox "Full name"/);
    const nameRef = /- (ref_\d+): textbox "Full name"/.exec(found)[1];
    assert.match(textOf(await mcp.call('computer', { action: 'left_click', ref: nameRef, tabId })), new RegExp(`^Clicked on element ${nameRef}`));
    assert.match(textOf(await mcp.call('computer', { action: 'type', text: 'Ada', tabId })), /^Typed "Ada"/);
    assert.match(textOf(await mcp.call('computer', { action: 'key', text: 'Enter', tabId })), /^Pressed 1 key: Enter/);
    const select = /combobox "Country" \[(ref_\d+)\]/.exec(tree)[1];
    assert.match(textOf(await mcp.call('form_input', { ref: select, value: 'France', tabId })), /^Selected option "France" \(previous: "Italy"\)/);
    const terms = /checkbox "Accept terms" \[(ref_\d+)\]/.exec(tree)[1];
    assert.match(textOf(await mcp.call('form_input', { ref: terms, value: true, tabId })), /^Set checkbox to true \(previous: false\)/);
    assert.equal(first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: "document.getElementById('out').textContent", tabId })), 'submitted:Ada');
    const inner = /button "Inner button" \[(ref_\d+_\d+)\]/.exec(tree)[1];
    assert.match(textOf(await mcp.call('computer', { action: 'left_click', ref: inner, tabId })), /^Clicked on element/);
    const after = textOf(await mcp.call('find', { tabId, query: 'inner clicked button' }));
    assert.match(after, /"inner clicked"/);
  });

  await step('console and network logs', async () => {
    const tree = textOf(await mcp.call('read_page', { tabId, filter: 'interactive' }));
    const btn = /button "Log and fetch" \[(ref_\d+)\]/.exec(tree)[1];
    // Like Chrome, console capture starts with the first read_console_messages call.
    assert.match(textOf(await mcp.call('read_console_messages', { tabId })), /^No console messages found for this tab\.\n\nNote: Console tracking starts when this tool is first called\./);
    await mcp.call('computer', { action: 'left_click', ref: btn, tabId });
    await sleep(500);
    const con = textOf(await mcp.call('read_console_messages', { tabId, pattern: 'fixture-error' }));
    assert.match(con, /^Found 1 console message:\n\n\[1\] \[\d\d:\d\d:\d\d\] \[ERROR\] \(.+\)\nfixture-error 7/);
    const net = textOf(await mcp.call('read_network_requests', { tabId, urlPattern: '/api/ping' }));
    assert.match(net, /^Found 1 network request \(filtered by URL pattern: "\/api\/ping"\):\n\n1\. url: http:\/\/127\.0\.0\.1:8765\/api\/ping\?x=1\n   method: GET\n   statusCode: 200/);
  });

  await step('scroll returns a screenshot, browser_batch prefixes items', async () => {
    const s1 = await mcp.call('computer', { action: 'scroll', coordinate: [200, 200], scroll_direction: 'down', scroll_amount: 2, tabId });
    assert.match(textOf(s1), /^Scrolled down by 2 ticks at \(200, 200\)/);
    assert.ok(s1.content.some((c) => c.type === 'image'));
    const b = await mcp.call('browser_batch', { actions: [
      { name: 'navigate', input: { url: `${B}/plain`, tabId } },
      { name: 'computer', input: { action: 'wait', duration: 0, tabId } },
      { name: 'computer', input: { action: 'screenshot', scale: 0.3, tabId } },
    ] });
    const t = textOf(b);
    assert.match(t, /^\[navigate\] Navigated to http:\/\/127\.0\.0\.1:8765\/plain\n\[computer:wait\] Waited for 0 seconds\n\[computer:screenshot\] Successfully captured/);
    assert.ok(b.content.some((c) => c.type === 'image'));
    assert.match(t, /Tab Context:\n- Executed on tabId/);
    const bad = await mcp.call('browser_batch', { actions: [{ name: 'computer', input: { action: 'scroll_to', ref: 'ref_99999', tabId } }, { name: 'computer', input: { action: 'wait', duration: 0, tabId } }] });
    assert.ok(bad.isError);
    assert.match(textOf(bad), /\[computer:scroll_to\] Error: No element found with reference: "ref_99999"/);
    assert.doesNotMatch(textOf(bad), /computer:wait/);
  });

  await step('denied frames: hidden in tree, block screenshots, never logged', async () => {
    await mcp.call('navigate', { url: `${B}/deny-frames`, tabId });
    await sleep(800);
    const shot = await mcp.call('computer', { action: 'screenshot', tabId });
    assert.ok(shot.isError, 'denied frame in a closed shadow root blocks the screenshot');
    assert.match(textOf(shot), /Blocked: a visible frame of this page shows a blocked site/);
    const found = textOf(await mcp.call('find', { tabId, query: 'inner button' }));
    assert.doesNotMatch(found, /Inner button/, 'frame nested in a denied frame is not searched');
    const tree = textOf(await mcp.call('read_page', { tabId, filter: 'interactive' }));
    const sd = /button "Srcdoc button" \[(ref_\d+_\d+)\]/.exec(tree)?.[1];
    assert.ok(sd, 'srcdoc frame is readable');
    await mcp.call('computer', { action: 'left_click', ref: sd, tabId });
    assert.match(textOf(await mcp.call('read_page', { tabId, filter: 'interactive' })), /"srcdoc clicked"/);
    const go = /button "Fire requests" \[(ref_\d+)\]/.exec(tree)[1];
    await mcp.call('computer', { action: 'left_click', ref: go, tabId });
    await sleep(500);
    const net = textOf(await mcp.call('read_network_requests', { tabId, include_headers: true }));
    assert.doesNotMatch(net, /paypal|from=denied|nested=1|X-Denied-Header|leak/i);
    assert.match(net, /url: http:\/\/127\.0\.0\.1:8765\/deny-frames\n/, 'document request of the new site is logged');
    assert.match(net, /X-Auth-Key: \[redacted\]/i);
    assert.match(net, /X-Trace: \[redacted\]/i);
    assert.match(net, /Set-Cookie: \[redacted\]/i);
    assert.doesNotMatch(net, /k-secret|secret-cookie/);
    assert.match(net, /redir-deny\n   method: GET\n   error: redirected to a blocked site/);
  });

  await step('resize_window', async () => {
    assert.match(textOf(await mcp.call('resize_window', { tabId, width: 900, height: 700 })), new RegExp(`^Successfully resized window containing tab ${tabId} to 900x700 pixels`));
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
