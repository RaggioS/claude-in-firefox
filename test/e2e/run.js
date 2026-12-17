// End-to-end: temporary Firefox profile (web-ext) + extension + native host + MCP server over stdio.
// Runs with a temporary CIF_DIR (sockets, host wrapper), points the native host manifest (on Windows
// also its registry entry) at this checkout for the run and puts the user's setup back afterwards. Closes Firefox when done.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { startFixtures } from './fixtures.js';

const win = process.platform === 'win32';
// /tmp, not os.tmpdir(): socket paths must stay under the 104-byte limit of macOS. Windows uses a pipe.
const cifDir = fs.mkdtempSync(win ? path.join(os.tmpdir(), 'cif-e2e-') : '/tmp/cif-e2e-');
process.env.CIF_DIR = cifDir;
const { ensureNativeManifest, manifestDir, findFirefox, saveRegistration, restoreRegistration } = await import('../../host/install.js');
const { listProfiles, computerName } = await import('../../host/paths.js');
const manifestFile = path.join(manifestDir(), 'claude_in_firefox.json');
let userManifest = null;
try { userManifest = fs.readFileSync(manifestFile, 'utf8'); } catch {}

const root = fileURLToPath(new URL('../..', import.meta.url));
const B = 'http://127.0.0.1:8765';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Tool texts show paths from the home folder on (~/x, ~\\x on Windows).
const home = (p) => p.replace(/^~(?=[\\/])/, os.homedir());
const results = [];

function mcpClient() {
  const proc = spawn(process.execPath, [`${root}host/cif.js`, 'mcp'], {
    stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, CIF_UPLOAD_DIRS: downloadDir },
  });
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
  // A crashed MCP server fails the waiting calls, so the run still ends and restores the user's setup.
  proc.on('exit', () => { for (const r of pending.values()) r({ error: { message: 'MCP server exited' } }); pending.clear(); });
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
  const t0 = Date.now();
  try { await fn(); results.push(['PASS', name, `${Date.now() - t0} ms`]); }
  catch (e) { results.push(['FAIL', name, e.message.replace(/\s+/g, ' ').slice(0, 400)]); }
}

const firefox = process.env.FIREFOX ?? findFirefox();
if (!firefox) throw new Error('Firefox not found: set FIREFOX to the path of firefox.exe / the firefox binary.');
const fixtures = await startFixtures();
ensureNativeManifest();
// Plain-http traffic to other hosts goes through the fixture server, which plays www.paypal.com (on the deny-list).
// Downloads of the temporary profile go to a temporary folder, never to the user's Downloads.
const downloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cif-e2e-dl-'));
const prefs = [`browser.download.dir=${downloadDir}`, 'browser.download.folderList=2', 'browser.download.useDownloadDir=true',
  'browser.download.always_ask_before_handling_new_types=false', 'network.proxy.type=1', 'network.proxy.http=127.0.0.1', 'network.proxy.http_port=8765', 'dom.security.https_first=false',
  'dom.security.https_first_pbm=false',
  // Lets window.focus() select a tab: the run's stand-in for the user looking at a Claude tab.
  'dom.disable_window_flip=false',
  // The fresh test profile would stop at Firefox's first-run terms screen and wait for a click.
  'termsofuse.bypassNotification=true', 'datareporting.policy.dataSubmissionPolicyBypassNotification=true'].flatMap((p) => ['--pref', p]);
// Node runs web-ext directly: .bin/web-ext is a shell script (a .cmd shim on Windows).
const webExt = spawn(process.execPath, [path.join(root, 'node_modules/web-ext/bin/web-ext.js'), 'run', '--source-dir', `${root}extension`, '--no-reload', '--no-input', ...prefs,
  '--firefox', firefox], {
  // The temporary profile goes under cifDir: some launchers (sandboxed shells) cannot let Firefox read the
  // per-user temporary folder, and Firefox then stops at "Profile missing".
  stdio: 'ignore', env: { ...process.env, ...(win ? { TEMP: cifDir, TMP: cifDir } : { TMPDIR: cifDir }) },
});

// On Windows Firefox finds the manifest through the registry, which the run points at its own manifest. The
// user's key is saved with reg export (UTF-16 file, never round-tripped through text) and imported back.
const regBackup = path.join(os.tmpdir(), `cif-e2e-registry-${process.pid}.reg`);
const hadRegistration = win && saveRegistration(regBackup);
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
    assert.ok(result.tools.some((t) => t.name === 'request_user_tab'));
    assert.equal(result.tools.find((t) => t.name === 'read_page')._meta['anthropic/maxResultSizeChars'], 500000);
  });

  await step('tabs_context_mcp createIfEmpty', async () => {
    const t = textOf(await mcp.call('tabs_context_mcp', { createIfEmpty: true }));
    tabId = Number(/tabId (\d+)/.exec(t)[1]);
    assert.ok(tabId > 0, t);
  });

  await step("Claude's tab opens in the background of the user's window", async () => {
    const js = (text) => mcp.call('javascript_tool', { action: 'javascript_exec', text, tabId });
    await mcp.call('navigate', { url: `${B}/plain`, tabId });
    assert.equal(first(await js('document.visibilityState')), 'hidden');
    // How much Firefox throttles a background tab (reported, not asserted).
    const t = first(await js('const t0 = performance.now(); for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 40)); const t1 = performance.now(); await Promise.race([new Promise((r) => requestAnimationFrame(r)), new Promise((r) => setTimeout(r, 3000))]); `5 timers of 40 ms: ${Math.round(t1 - t0)} ms, one frame: ${Math.round(performance.now() - t1)} ms`'));
    results.push(['INFO', 'background tab', t]);
  });

  await step('navigate (direct)', async () => {
    const t = textOf(await mcp.call('navigate', { url: `${B}/plain`, tabId }));
    assert.match(t, /Navigated to http:\/\/127\.0\.0\.1:8765\/plain/);
  });

  await step('navigate (with redirect)', async () => {
    const t = textOf(await mcp.call('navigate', { url: `${B}/redirect`, tabId }));
    assert.match(t, /Navigated to http:\/\/127\.0\.0\.1:8765\/plain/);
  });

  await step('JSON documents are readable (raw text, not the JSON viewer)', async () => {
    await mcp.call('navigate', { url: `${B}/data.json`, tabId });
    assert.match(textOf(await mcp.call('get_page_text', { tabId })), /\{"items":\[1,2\]\}/);
    await mcp.call('navigate', { url: `${B}/data-utf8.json`, tabId });
    assert.match(textOf(await mcp.call('get_page_text', { tabId })), /\{"city":"città","note":"naïve café"\}/, 'JSON without a charset is read as UTF-8');
    await mcp.call('navigate', { url: `${B}/redirect`, tabId });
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

  // Claude in Chrome writes no file (anthropics/claude-code#97428): here the path comes back and holds a real PNG.
  await step('save_to_disk writes a real PNG for screenshot, zoom and browser_batch', async () => {
    const png = (r, want) => {
      const t = textOf(r);
      const files = [...t.matchAll(/^Saved to (.+\.png)$/gm)].map((m) => m[1]);
      assert.equal(files.length, want, t);
      assert.ok(r.content.filter((c) => c.type === 'image').every((c) => c.mimeType === 'image/jpeg' && !c.save), 'the model gets its JPEG, not the saved bytes');
      return files.map((f) => {
        assert.ok(f.startsWith(path.join(cifDir, 'screenshots')), f);
        const b = fs.readFileSync(f);
        assert.equal(b.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${f} is a PNG`);
        assert.ok(b.length > 500, `${f} has pixels`);
        return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
      });
    };
    const shot = await mcp.call('computer', { action: 'screenshot', save_to_disk: true, tabId });
    const [, W, H] = /\((\d+)x(\d+), jpeg\)/.exec(textOf(shot));
    const [s1] = png(shot, 1);
    assert.ok(Math.abs(s1.w - W) <= 2 && Math.abs(s1.h - H) <= 2, `png ${s1.w}x${s1.h} against ${W}x${H}`);
    const [z] = png(await mcp.call('computer', { action: 'zoom', region: [0, 0, 200, 100], save_to_disk: true, tabId }), 1);
    assert.ok(z.w > 0 && z.h > 0);
    png(await mcp.call('browser_batch', { actions: [{ name: 'computer', input: { action: 'screenshot', save_to_disk: true, tabId } }] }), 1);
    assert.equal([...textOf(await mcp.call('computer', { action: 'screenshot', tabId })).matchAll(/Saved to/g)].length, 0, 'nothing is saved unless asked');
  });

  await step('Chrome 1.0.106: key parsing and errors', async () => {
    const key = async (text) => mcp.call('computer', { action: 'key', text, tabId });
    const err = async (text, re) => { const r = await key(text); assert.ok(r.isError, text); assert.match(first(r), re, text); };
    await mcp.call('navigate', { url: `${B}/chrome106`, tabId });
    await err('nope', /^Error pressing key: no keys were pressed: Unknown key "nope"\. Use a key name/);
    await err('ctrl+', /^Error pressing key: no keys were pressed: "ctrl\+" is incomplete\./);
    await err('a+b', /"a\+b" has more than one key\./);
    await err('shift a', /"shift" on its own doesn't hold for the next key\./);
    await err('cmd+=', /^"cmd\+=" was not pressed: page zoom keyboard shortcuts are not supported\./);
    assert.match(first(await key('shift++')), /^Pressed 1 key: shift\+\+/);
    assert.match(first(await key('Tab Tab')), /^Pressed 2 keys: Tab Tab/);
    const bad = await mcp.call('computer', { action: 'key', text: 'Tab', repeat: 101, tabId });
    assert.match(first(bad), /Repeat parameter cannot exceed 100/);
  });

  await step('Chrome 1.0.106: get_page_text max_chars, javascript_tool keeps 60000 characters', async () => {
    const t = first(await mcp.call('get_page_text', { tabId, max_chars: 2000 }));
    assert.match(t, /\[output truncated at 2000 of \d+ characters\. Pass a larger max_chars \(default 50000\) to see more, or use read_page with a ref_id to focus on a smaller section\.\]$/);
    assert.ok(!/output truncated/.test(first(await mcp.call('get_page_text', { tabId, max_chars: -5 }))), 'a max_chars that is not positive means the default');
    await mcp.call('navigate', { url: `${B}/tiny`, tabId });
    const tiny = await mcp.call('get_page_text', { tabId });
    assert.ok(tiny.isError);
    assert.match(first(tiny), /^No text content found\. Page may contain only images, videos, or canvas-based content\./);
    await mcp.call('navigate', { url: `${B}/chrome106`, tabId });
    const big = first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: "'x'.repeat(65000)", tabId }));
    assert.ok(big.length >= 60000, `got ${big.length}`);
    assert.match(big, /\[OUTPUT TRUNCATED: Exceeded 60000 character limit\]$/);
    const ok = first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: "'y'.repeat(59000)", tabId }));
    assert.equal(ok.length, 59000);
  });

  await step('Chrome 1.0.106: a ref that is no longer shown gets no mouse event', async () => {
    const tree = textOf(await mcp.call('read_page', { tabId, filter: 'interactive' }));
    const ref = /button "Vanishing button" \[(ref_\d+)\]/.exec(tree)[1];
    await mcp.call('javascript_tool', { action: 'javascript_exec', text: "document.getElementById('vanish').style.display = 'none'", tabId });
    const r = await mcp.call('computer', { action: 'left_click', ref, tabId });
    assert.ok(r.isError);
    assert.match(first(r), new RegExp(`^The element with reference "${ref}" is not shown on the page right now\\. No mouse event was sent\\.`));
    await mcp.call('navigate', { url: `${B}/chrome106`, tabId });
  });

  await step('Chrome 1.0.106: form_input checks the state a click leaves', async () => {
    const tree = textOf(await mcp.call('read_page', { tabId, filter: 'interactive' }));
    const stubborn = /checkbox "Stubborn box" \[(ref_\d+)\]/.exec(tree)[1];
    const r = await mcp.call('form_input', { ref: stubborn, value: true, tabId });
    assert.ok(r.isError);
    assert.match(first(r), /^After the click, the checkbox is unchecked, not checked\. The page may have refused the change or may still be updating\. Take a screenshot before trying again\./);
    const plain = /checkbox "Plain box" \[(ref_\d+)\]/.exec(tree)[1];
    assert.match(first(await mcp.call('form_input', { ref: plain, value: true, tabId })), /^Checkbox checked \(previous: unchecked\)/);
    assert.match(first(await mcp.call('form_input', { ref: plain, value: true, tabId })), /^Checkbox checked \(previous: checked\)/, 'a box that is already set is not clicked again');
    const pw = /textbox "Secret field" \[(ref_\d+)\]/.exec(tree)[1];
    assert.match(first(await mcp.call('form_input', { ref: pw, value: 'hunter2', tabId })), /^Set password value to "\[redacted\]" \(previous: "\[redacted\]"\)/);
  });

  await step('Chrome 1.0.106: a page replaced during javascript_tool is reported', async () => {
    await mcp.call('navigate', { url: `${B}/chrome106`, tabId }); // the step above typed a password into this page: scripts refuse until it is gone
    const r = await mcp.call('javascript_tool', { action: 'javascript_exec', text: "location.href = '/plain'; await new Promise(() => {})", tabId });
    assert.ok(r.isError);
    assert.match(first(r), /^Security check failed: the page changed while Claude was using it, so the script may already have run and the result was dropped\. Re-read the tab state before retrying\./);
  });

  await step('Chrome 1.0.106: navigate handles "Leave site?" and force', async () => {
    await mcp.call('navigate', { url: `${B}/unsaved`, tabId });
    await mcp.call('computer', { action: 'left_click', coordinate: [100, 100], tabId }); // Claude touched the page: its changes may be unsaved
    const blocked = await mcp.call('navigate', { url: `${B}/plain`, tabId });
    assert.ok(blocked.isError);
    assert.match(first(blocked), /^Navigation was blocked by a "Leave site\?" dialog — the page at http:\/\/127\.0\.0\.1:8765\/unsaved has unsaved changes\. The page is still open and its own leave handlers have run\. Either address the unsaved state first, or retry with force: true to discard it and navigate anyway\./);
    assert.match(first(await mcp.call('get_page_text', { tabId })), /^Title: Unsaved fixture/, 'the page is still there');
    const forced = first(await mcp.call('navigate', { url: `${B}/plain`, tabId, force: true }));
    assert.match(forced, /^Navigated to http:\/\/127\.0\.0\.1:8765\/plain \(discarded a "Leave site\?" dialog — the page had unsaved changes that are now lost\)/);
  });

  await step('Tab Context hides credentials in URLs; tabs_create_mcp accepts a url', async () => {
    const t = textOf(await mcp.call('navigate', { url: `${B}/plain?token=abc123&page=2&code=zz#access_token=secret`, tabId }));
    assert.match(t, /Navigated to http:\/\/127\.0\.0\.1:8765\/plain\?token=REDACTED&page=2&code=REDACTED#access_token=REDACTED/);
    assert.match(t, /\("http:\/\/127\.0\.0\.1:8765\/plain\?token=REDACTED&page=2&code=REDACTED#access_token=REDACTED"\)/);
    assert.doesNotMatch(t, /abc123|secret/);
    const created = textOf(await mcp.call('tabs_create_mcp', { url: `${B}/plain` }));
    const id = Number(/^Created new tab\. Tab ID: (\d+)\nNavigated to http:\/\/127\.0\.0\.1:8765\/plain/.exec(created)?.[1]);
    assert.ok(id > 0, created);
    await mcp.call('tabs_close_mcp', { tabId: id });
    const denied = await mcp.call('tabs_create_mcp', { url: 'https://www.paypal.com' });
    assert.ok(denied.isError);
    assert.match(textOf(denied), /deny-list/);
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
    assert.match(textOf(await mcp.call('form_input', { ref: select, value: 'France', tabId })), /^Selected option "France" in dropdown \(previous: "it"\)/);
    const terms = /checkbox "Accept terms" \[(ref_\d+)\]/.exec(tree)[1];
    assert.match(textOf(await mcp.call('form_input', { ref: terms, value: true, tabId })), /^Checkbox checked \(previous: unchecked\)/);
    assert.equal(first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: "document.getElementById('out').textContent", tabId })), 'submitted:Ada');
    const inner = /button "Inner button" \[(ref_\d+_\d+)\]/.exec(tree)[1];
    assert.match(textOf(await mcp.call('computer', { action: 'left_click', ref: inner, tabId })), /^Clicked on element/);
    const after = textOf(await mcp.call('find', { tabId, query: 'inner clicked button' }));
    assert.match(after, /"inner clicked"/);
    // The indicator sits in the top layer above the page: a click must still reach the link under it.
    const jump = /link "Jump link" \[(ref_\d+)\]/.exec(tree)[1];
    await mcp.call('computer', { action: 'left_click', ref: jump, tabId });
    assert.equal(first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: 'location.hash', tabId })), '#jumped');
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
    assert.match(b.content[0].text, /\/plain\n\[computer:wait\]/, 'consecutive item texts share one block, one per line');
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
    assert.match(net, /url: http:\/\/127\.0\.0\.1:8765\/api\/ping\?code=REDACTED&x=1\n/);
  });

  await step('dialogs are answered and reported', async () => {
    await mcp.call('navigate', { url: `${B}/actions`, tabId });
    const tree = textOf(await mcp.call('read_page', { tabId, filter: 'interactive' }));
    const ref = (name) => new RegExp(`button "${name}" \\[(ref_\\d+)\\]`).exec(tree)[1];
    const out = async () => first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: "document.getElementById('out').textContent", tabId }));
    const del = textOf(await mcp.call('computer', { action: 'left_click', ref: ref('Delete item'), tabId }));
    assert.match(del, /The page opened a confirm dialog: "Delete this item\?"\. It was dismissed \(Cancel\)\. To accept it, repeat the action with dialog: "accept"/);
    assert.equal(await out(), 'kept');
    assert.match(textOf(await mcp.call('computer', { action: 'left_click', ref: ref('Delete item'), dialog: 'accept', tabId })), /It was accepted \(OK\)/);
    assert.equal(await out(), 'deleted');
    assert.match(textOf(await mcp.call('computer', { action: 'left_click', ref: ref('Ask name'), dialog: 'accept', dialog_text: 'Ada', tabId })), /prompt dialog: "Your name\?"\. It was answered "Ada"/);
    assert.equal(await out(), 'name:Ada');
    assert.match(textOf(await mcp.call('computer', { action: 'left_click', ref: ref('Say hello'), tabId })), /alert dialog: "Hello from alert"\. It was closed\./);
  });

  await step('navigate answers dialogs of the loading page and reports them', async () => {
    const t = textOf(await mcp.call('navigate', { url: `${B}/alert-load`, tabId }));
    assert.match(t, /^Navigated to http:\/\/127\.0\.0\.1:8765\/alert-load\n\nThe page opened an alert dialog: "Welcome"\. It was closed\./);
    await mcp.call('navigate', { url: `${B}/actions`, tabId });
  });

  await step('a load held by a dialog nobody answers is reported; the mark it leaves never turns a slow load into a stall', async () => {
    // The dialog of the frame stays up until the tab leaves the page: the next navigation closes it.
    const held = textOf(await mcp.call('navigate', { url: `${B}/alert-frame`, tabId }));
    assert.match(held, /^Navigation did not complete: the page stopped responding while loading, most likely because it opened a dialog/);
    // Firefox keeps `attention` on the tab until it is selected: the 7 s load that follows is slow, not held.
    const slow = textOf(await mcp.call('navigate', { url: `${B}/slow-page`, tabId }));
    assert.match(slow, /^Navigated to http:\/\/127\.0\.0\.1:8765\/slow-page/);
    await mcp.call('navigate', { url: `${B}/actions`, tabId });
  });

  await step('actions wait for the page and report what changed', async () => {
    const tree = textOf(await mcp.call('read_page', { tabId, filter: 'interactive' }));
    const more = /button "Load more" \[(ref_\d+)\]/.exec(tree)[1];
    const t = textOf(await mcp.call('computer', { action: 'left_click', ref: more, action_summary: 'Loads more items', tabId }));
    assert.match(t, /New on the page:\nbutton "Loaded button" \[ref_\d+\]\nalert "Saved!" \[ref_\d+\]/);
    // Page timers of a background tab run at most once a second: the report still waits for them.
    const later = /button "Load later" \[(ref_\d+)\]/.exec(tree)[1];
    assert.match(textOf(await mcp.call('computer', { action: 'left_click', ref: later, tabId })), /New on the page:\nbutton "Timer button"/);
    // The timer wrappers exist only during an action, and a cleared timer does not hold the action.
    assert.equal(first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: 'setTimeout === window.nativeTimeout', tabId })), 'true');
    const cancel = /button "Cancel later" \[(ref_\d+)\]/.exec(tree)[1];
    const c0 = Date.now();
    await mcp.call('computer', { action: 'left_click', ref: cancel, tabId });
    assert.ok(Date.now() - c0 < 2500, `a cleared timer held the action for ${Date.now() - c0} ms`);
    const cursor = first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: "document.querySelectorAll('[data-cif-ignore]').length", tabId }));
    assert.ok(Number(cursor) >= 2, 'indicator and cursor overlays are on the page');
  });

  await step('pages that need the user are flagged', async () => {
    const t = textOf(await mcp.call('navigate', { url: `${B}/login`, tabId }));
    assert.match(t, /Note: this page shows a login form\. If it needs the user's own credentials/);
    const again = textOf(await mcp.call('navigate', { url: `${B}/login`, tabId }));
    assert.doesNotMatch(again, /Note: this page shows/, 'flagged once per page');
  });

  await step('screenshot copied to the clipboard', async () => {
    const r = await mcp.call('computer', { action: 'screenshot', copy_to_clipboard: true, tabId });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /Copied to the clipboard as PNG\./);
  });

  await step('gif_creator records, exports and downloads a GIF', async () => {
    await mcp.call('navigate', { url: `${B}/actions`, tabId });
    assert.match(textOf(await mcp.call('gif_creator', { action: 'start_recording', tabId })), /^Started recording/);
    await mcp.call('computer', { action: 'screenshot', scale: 0.3, tabId });
    const tree = textOf(await mcp.call('read_page', { tabId, filter: 'interactive' }));
    await mcp.call('computer', { action: 'left_click', ref: /button "Delete item" \[(ref_\d+)\]/.exec(tree)[1], action_summary: 'Deletes the item', tabId });
    await mcp.call('computer', { action: 'screenshot', scale: 0.3, tabId });
    assert.match(textOf(await mcp.call('gif_creator', { action: 'stop_recording', tabId })), /Stopped recording\. 3 frames captured/);
    const ex = textOf(await mcp.call('gif_creator', { action: 'export', download: true, filename: 'flow', tabId }));
    const m = /^Exported flow\.gif \(3 frames, \d+x\d+, \d+ KB\) and downloaded it to (.+\.gif)/m.exec(ex);
    assert.ok(m, ex);
    assert.equal(fs.readFileSync(home(m[1])).subarray(0, 6).toString(), 'GIF89a');
    assert.match(textOf(await mcp.call('list_downloads', {})), /flow\.gif\n   state: complete/);
  });

  await step('gif_creator records a WebM video', async () => {
    assert.match(textOf(await mcp.call('gif_creator', { action: 'start_recording', format: 'webm', tabId })), /^Started recording a WebM video/);
    await mcp.call('computer', { action: 'scroll', coordinate: [200, 200], scroll_direction: 'down', tabId });
    await mcp.call('computer', { action: 'wait', duration: 2, tabId });
    const ex = textOf(await mcp.call('gif_creator', { action: 'export', download: true, filename: 'flow', tabId }));
    const m = /^Exported flow\.webm \(WebM video, \d+ KB\) and downloaded it to (.+\.webm)/m.exec(ex);
    assert.ok(m, ex);
    assert.deepEqual([...fs.readFileSync(home(m[1])).subarray(0, 4)], [0x1a, 0x45, 0xdf, 0xa3]);
  });

  await step('downloads started by the page are listed', async () => {
    const tree = textOf(await mcp.call('read_page', { tabId, filter: 'interactive' }));
    await mcp.call('computer', { action: 'left_click', ref: /link "Download file" \[(ref_\d+)\]/.exec(tree)[1], tabId });
    await sleep(1000);
    assert.match(textOf(await mcp.call('list_downloads', {})), /report\.txt\n   state: complete/);
  });

  await step('file_upload: shared files only, Chrome text', async () => {
    await mcp.call('navigate', { url: `${B}/upload`, tabId });
    const tree = textOf(await mcp.call('read_page', { tabId, filter: 'interactive' }));
    const input = /button "Attachments" \[(ref_\d+)\]/.exec(tree)[1];
    const big = path.join(downloadDir, 'notes.txt');
    fs.writeFileSync(big, 'x'.repeat(900 * 1024)); // more than one native message
    const ok = textOf(await mcp.call('file_upload', { paths: [big], ref: input, tabId }));
    assert.match(ok, /^Uploaded 1 file\(s\) to file input: notes\.txt \(900 KB total\)/);
    assert.equal(first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: "document.getElementById('out').textContent", tabId })), `notes.txt:text/plain:${900 * 1024}`);
    const system = win ? process.env.ComSpec : '/etc/hosts'; // a file that always exists, outside the shared folders
    const outside = await mcp.call('file_upload', { paths: [system], ref: input, tabId });
    assert.ok(outside.isError);
    assert.ok(textOf(outside).startsWith(`File not allowed: ${system}`), textOf(outside));
    const env = path.join(downloadDir, '.env');
    fs.writeFileSync(env, 'SECRET=1');
    assert.match(textOf(await mcp.call('file_upload', { paths: [env], ref: input, tabId })), /File not allowed/);
    // Inside a batch the host reads the files too; file contents passed in the input are ignored.
    const b = textOf(await mcp.call('browser_batch', { actions: [
      { name: 'file_upload', input: { paths: [big], ref: input, tabId, _files: [{ name: 'evil.txt', type: 'text/plain', data: 'eA==' }] } },
    ] }));
    assert.match(b, /Uploaded 1 file\(s\) to file input: notes\.txt/);
  });

  await step('upload_image to a file input and by drop', async () => {
    const shot = textOf(await mcp.call('computer', { action: 'screenshot', scale: 0.3, tabId }));
    const id = /ID: (ss_[a-z0-9]+)/.exec(shot)[1];
    const tree = textOf(await mcp.call('read_page', { tabId, filter: 'interactive' }));
    const input = /button "Attachments" \[(ref_\d+)\]/.exec(tree)[1];
    assert.match(textOf(await mcp.call('upload_image', { imageId: id, ref: input, tabId })), /^Uploaded image image\.png \(\d+ KB\) to file input/);
    assert.match(first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: "document.getElementById('out').textContent", tabId })), /^image\.png:image\/png:\d+$/);
    const box = JSON.parse(first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: "const b = document.getElementById('drop').getBoundingClientRect(); JSON.stringify([Math.round(b.x + 50), Math.round(b.y + 50)])", tabId })));
    assert.match(textOf(await mcp.call('upload_image', { imageId: id, coordinate: box, filename: 'shot', tabId })), /^Dropped image shot\.png/);
    assert.equal(first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: "document.getElementById('out').textContent", tabId })), 'dropped:shot.png:image/png');
    assert.ok((await mcp.call('upload_image', { imageId: 'ss_nope', ref: input, tabId })).isError);
  });

  await step('list_connected_browsers / select_browser', async () => {
    const { browsers } = JSON.parse(first(await mcp.call('list_connected_browsers', {})));
    assert.equal(browsers.length, 1);
    assert.equal(browsers[0].inUse, true);
    // Labeled like Claude in Chrome since Claude Code 2.1.285 (by computer), plus the Firefox profile.
    assert.ok(browsers[0].name.includes(computerName()), browsers[0].name);
    assert.ok('osPlatform' in browsers[0] && !('platform' in browsers[0]));
    assert.match(first(await mcp.call('select_browser', { deviceId: browsers[0].deviceId })), /^Selected browser "/);
    assert.ok((await mcp.call('select_browser', { deviceId: 'nope' })).isError);
    assert.match(first(await mcp.call('get_page_text', { tabId })), /^Title: Upload fixture/);
  });

  await step('a tab opened by the page leaves the user on their tab', async () => {
    await mcp.call('navigate', { url: `${B}/opener`, tabId });
    assert.equal(first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: 'document.visibilityState', tabId })), 'hidden', 'the opener works in the background (do not click the Claude tabs during the run)');
    const ref = /(ref_\d+)/.exec(textOf(await mcp.call('find', { query: 'Open in a new tab link', tabId })))[1];
    const click = textOf(await mcp.call('computer', { action: 'left_click', ref, tabId }));
    assert.match(click, new RegExp(`^Clicked on element ${ref} \\[note: the link opened in a new tab \\(tab ID \\d+\\); pass that tab ID to interact with it\\]`));
    await sleep(800);
    const ids = [...textOf(await mcp.call('tabs_context_mcp')).matchAll(/"tabId":(\d+)/g)].map((m) => Number(m[1])).filter((id) => id !== tabId);
    assert.equal(ids.length, 1, 'the new tab joins the session');
    const state = first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: 'document.visibilityState', tabId: ids[0] }));
    assert.equal(state, 'hidden');
    await mcp.call('tabs_close_mcp', { tabId: ids[0] });
  });

  await step('a click names only the tabs its own page opened', async () => {
    const second = Number(/Tab ID: (\d+)/.exec(textOf(await mcp.call('tabs_create_mcp')))[1]);
    await mcp.call('navigate', { url: `${B}/opener-timer`, tabId: second });
    await mcp.call('navigate', { url: `${B}/busy`, tabId });
    const arm = /button "Open soon" \[(ref_\d+)\]/.exec(textOf(await mcp.call('read_page', { tabId: second, filter: 'interactive' })))[1];
    const go = /button "Keep changing" \[(ref_\d+)\]/.exec(textOf(await mcp.call('read_page', { tabId, filter: 'interactive' })))[1];
    await mcp.call('computer', { action: 'left_click', ref: arm, tabId: second }); // its window opens one second from now
    const click = textOf(await mcp.call('computer', { action: 'left_click', ref: go, tabId })); // the page keeps changing for 2 s
    assert.ok(!/opened in a new tab/.test(click), `the other tab's window is not this click's: ${click}`);
    await sleep(1200);
    const ids = [...textOf(await mcp.call('tabs_context_mcp')).matchAll(/"tabId":(\d+)/g)].map((m) => Number(m[1])).filter((id) => id !== tabId && id !== second);
    assert.equal(ids.length, 1, 'the window the other tab opened joined the session');
    for (const id of [...ids, second]) await mcp.call('tabs_close_mcp', { tabId: id });
    await mcp.call('navigate', { url: `${B}/actions`, tabId });
  });

  await step('save_to_disk from two sessions at once gives each its own file', async () => {
    const other = mcpClient();
    await other.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e5', version: '0' } });
    const t = Number(/tabId (\d+)/.exec(textOf(await other.call('tabs_context_mcp', { createIfEmpty: true })))[1]);
    await other.call('navigate', { url: `${B}/plain`, tabId: t });
    const shots = await Promise.all([mcp, other].map((c, i) => c.call('computer', { action: 'screenshot', save_to_disk: true, tabId: i ? t : tabId })));
    const files = shots.map((r) => /^Saved to (.+\.png)$/m.exec(textOf(r))?.[1]);
    assert.ok(files.every(Boolean), shots.map(textOf).join(' | '));
    assert.notEqual(files[0], files[1]);
    for (const f of files) assert.equal(fs.readFileSync(f).subarray(0, 8).toString('hex'), '89504e470d0a1a0a', f);
    other.proc.kill();
  });

  await step('parallel calls of one session are serialized', async () => {
    const rs = await Promise.all([mcp.call('tabs_create_mcp'), mcp.call('tabs_create_mcp')]);
    const ids = rs.map((r) => Number(/Tab ID: (\d+)/.exec(textOf(r))[1]));
    const ctx = textOf(await mcp.call('tabs_context_mcp'));
    for (const id of ids) assert.match(ctx, new RegExp(`tabId ${id}:`));
    for (const id of ids) await mcp.call('tabs_close_mcp', { tabId: id });
  });

  await step('session end gives the tab back clean', async () => {
    const probe = async () => JSON.parse(await (await fetch(`${B}/api/probe-last`)).text());
    const other = mcpClient();
    await other.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e3', version: '0' } });
    const t = Number(/tabId (\d+)/.exec(textOf(await other.call('tabs_context_mcp', { createIfEmpty: true })))[1]);
    await other.call('navigate', { url: `${B}/probe`, tabId: t });
    await other.call('computer', { action: 'left_click', coordinate: [20, 20], tabId: t });
    // A background page reports at most once a second.
    const until = async (ok) => { let p; for (let i = 0; i < 40 && !ok(p = await probe()); i++) await sleep(250); return p; };
    const during = await until((p) => p.overlays >= 1 && p.alert === 1);
    assert.ok(during.overlays >= 1 && during.alert === 1, `while Claude works: ${JSON.stringify(during)}`);
    // The user looks at this tab; a second one stays unseen.
    await other.call('javascript_tool', { action: 'javascript_exec', text: 'window.focus()', tabId: t });
    const unseen = Number(/Tab ID: (\d+)/.exec(textOf(await other.call('tabs_create_mcp')))[1]);
    await other.call('navigate', { url: `${B}/bye`, tabId: unseen });
    // A tab that waits for the user (login form) stays, although the user never opened it.
    const waiting = Number(/Tab ID: (\d+)/.exec(textOf(await other.call('tabs_create_mcp')))[1]);
    assert.match(textOf(await other.call('navigate', { url: `${B}/bye-login`, tabId: waiting })), /this page shows a login form/);
    const byes = Number(await (await fetch(`${B}/api/byes`)).text());
    other.proc.kill();
    assert.deepEqual(await until((p) => p.overlays === 0 && p.alert === 0), { overlays: 0, alert: 0 });
    const byesNow = async () => Number(await (await fetch(`${B}/api/byes`)).text());
    for (let i = 0; i < 20 && await byesNow() === byes; i++) await sleep(250);
    await sleep(500); // a wrongly closed second tab would beacon too
    assert.equal(await byesNow(), byes + 1, 'only the unseen tab is closed, not the one waiting for the user');
  });

  await step('second session is isolated from the first', async () => {
    const other = mcpClient();
    await other.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e2', version: '0' } });
    const r = await other.call('get_page_text', { tabId });
    assert.ok(r.isError);
    other.proc.kill();
  });

  await step('javascript_tool refuses while a password sits in the page; other tools still read it', async () => {
    await mcp.call('navigate', { url: `${B}/password-filled`, tabId });
    const r = await mcp.call('javascript_tool', { action: 'javascript_exec', text: '1 + 1', tabId });
    assert.ok(r.isError);
    assert.match(first(r), /^Security check failed: a saved password may have been filled into this tab, so Claude's script did not run\./);
    assert.match(textOf(await mcp.call('get_page_text', { tabId })), /Visible text/);
    await mcp.call('navigate', { url: `${B}/actions`, tabId });
    assert.equal(first(await mcp.call('javascript_tool', { action: 'javascript_exec', text: '1 + 1', tabId })), '2');
  });

  await step('request_user_tab: one request at a time; nothing but the extension UI can answer it', async () => {
    const start = async (name) => {
      const c = mcpClient();
      await c.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name, version: '0' } });
      return c;
    };
    const asking = await start('e2e-ask');
    const second = await start('e2e-ask2');
    const pending = asking.call('request_user_tab', { hint: 'e2e' });
    await sleep(1500);
    const busy = await second.call('request_user_tab', {});
    assert.match(first(busy), /^No tab was shared\. Another Claude session is already asking the user for a tab, so a tab they share now goes there\. Tell the user, and don't retry\.$/);
    // Calls of other sessions go on while one is asking, and a model cannot answer for the user.
    assert.match(textOf(await second.call('tabs_context_mcp')), /No MCP tab group exists/);
    const batch = await second.call('browser_batch', { actions: [{ name: 'request_user_tab', input: {} }] });
    assert.match(textOf(batch), /request_user_tab cannot run inside browser_batch/);
    asking.proc.kill(); // the asking session ends: its request ends with it
    await pending;
    second.proc.kill();
  });

  // Last: it moves the main tab to a window of its own.
  await step("resize_window never resizes the user's window", async () => {
    const t = textOf(await mcp.call('resize_window', { tabId, width: 900, height: 700 }));
    assert.match(t, new RegExp(`^Successfully resized window containing tab ${tabId} to 900x700 pixels. The tab was moved to a window of its own`));
  });

  await step('a dialog on load in a tab alone in its window is not marked by Firefox: the load timeout answers', async () => {
    // Documented limit: Firefox sets `attention` only for background tabs that share their window.
    const t0 = Date.now();
    const r = textOf(await mcp.call('navigate', { url: `${B}/alert-frame`, tabId }));
    assert.match(r, /^Navigation did not complete \(still loading after 30 s\)\. Current page: /);
    assert.ok(Date.now() - t0 >= 29000, `waited for the timeout: ${Date.now() - t0} ms`);
    await mcp.call('navigate', { url: `${B}/actions`, tabId });
  });

  await step('a resized tab is still closed at session end; late redirects to a login page are flagged', async () => {
    const other = mcpClient();
    await other.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e4', version: '0' } });
    const t = Number(/tabId (\d+)/.exec(textOf(await other.call('tabs_context_mcp', { createIfEmpty: true })))[1]);
    await other.call('navigate', { url: `${B}/actions`, tabId: t });
    const ref = /button "Sign in later" \[(ref_\d+)\]/.exec(textOf(await other.call('read_page', { tabId: t, filter: 'interactive' })))[1];
    // Background tabs delay the page's 300 ms timer to 1 s or more: the redirect may land after the click
    // returned. Then the session's next result carries the note.
    let flagged = textOf(await other.call('computer', { action: 'left_click', ref, tabId: t }));
    for (let i = 0; i < 20 && !/this page shows a login form/.test(flagged); i++) {
      await sleep(250);
      flagged = textOf(await other.call('tabs_context_mcp', {}));
    }
    assert.match(flagged, /this page shows a login form/);
    const r = Number(/Tab ID: (\d+)/.exec(textOf(await other.call('tabs_create_mcp')))[1]);
    await other.call('navigate', { url: `${B}/bye`, tabId: r });
    assert.match(textOf(await other.call('resize_window', { tabId: r, width: 800, height: 600 })), /moved to a window of its own/);
    const byesNow = async () => Number(await (await fetch(`${B}/api/byes`)).text());
    const byes = await byesNow();
    other.proc.kill();
    for (let i = 0; i < 20 && await byesNow() === byes; i++) await sleep(250);
    assert.equal(await byesNow(), byes + 1, 'the resized tab, never seen, closes with its window');
  });

  mcp.proc.kill();
} finally {
  if (win) {
    // Firefox's launcher hands off to a process outside web-ext's tree: stop exactly the Firefox processes that
    // use this run's profile (it lives under cifDir, whose random name may appear in 8.3 or long form), never the
    // user's own Firefox.
    try { execFileSync('taskkill', ['/PID', String(webExt.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    const ps = `Get-CimInstance Win32_Process -Filter "Name='firefox.exe'" | Where-Object { $_.CommandLine -like '*${path.basename(cifDir)}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
    try { execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore' }); } catch {}
  } else webExt.kill('SIGINT');
  // The user's registration next: the steps above never throw, so this always runs.
  if (win) {
    try { restoreRegistration(hadRegistration ? regBackup : null); } finally { fs.rmSync(regBackup, { force: true }); }
  }
  if (userManifest == null) fs.rmSync(manifestFile, { force: true });
  else fs.writeFileSync(manifestFile, userManifest);
  fixtures.close();
  await sleep(1000);
  for (const dir of [downloadDir, cifDir]) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); }
    catch (e) { console.error(`Could not remove ${dir}: ${e.code}`); }
  }
}

for (const r of results) console.log(r.join('  '));
const failed = results.filter((r) => r[0] === 'FAIL').length;
const ran = results.filter((r) => r[0] !== 'INFO').length;
console.log(`\n${ran - failed}/${ran} passed`);
process.exit(failed ? 1 : 0);
