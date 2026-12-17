// MCP server over stdio (JSON-RPC 2.0, newline-delimited). Tools only, so the protocol surface is
// small enough to implement directly and keep the plugin free of runtime dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { TOOLS, INSTRUCTIONS } from './tools.js';
import crypto from 'node:crypto';
import { BrowserClient, liveProfiles } from './client.js';
import { readUploads, projectName } from './files.js';
import { replCode } from './rewrite.js';
import { jsonTextProblem } from './inputs.js';
import { lineDecoder } from './framing.js';
import { CIF_DIR, browserName } from './paths.js';
import { ensureNativeManifest, firefoxRunning, launchFirefox, packagedXpi, newer } from './install.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version;
const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const text = (t) => ({ content: [{ type: 'text', text: t }] });
const fail = (t) => ({ ...text(t), isError: true });

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SCREENSHOT_TTL_MS = 24 * 3600 * 1000;

// Always longer than the extension's own limit (40 s), so the extension's error text wins.
function timeoutFor(name, input) {
  if (name === 'browser_batch') return 40000 * Math.min(Math.max(input.actions?.length ?? 1, 1), 15) + 10000;
  if (name === 'gif_creator' || name === 'request_user_tab') return 120000; // the extension waits 110 s for the user
  return 50000;
}

let offered = false; // the install prompt is shown at most once per session

// Opens the packaged extension in Firefox, which shows its own install prompt (the user clicks Add).
function offerExtension(reason) {
  const xpi = packagedXpi();
  if (!xpi || offered) return false;
  offered = true;
  try { launchFirefox(xpi.file); } catch { return false; }
  return `Firefox is showing an install prompt for the Claude for Firefox extension (${reason}). Ask the user to click "Add" in Firefox, then try again.`;
}

// Firefox closed: open the user's normal Firefox (owner request: tools work without starting it by
// hand) and wait for the extension to come online. Missing or outdated extension: offer the packaged one.
async function ensureBrowser() {
  // Live = a socket that accepts: a crash can leave socket files behind.
  let live = await liveProfiles();
  if (!live.length && !firefoxRunning()) {
    launchFirefox();
    for (let i = 0; i < 40 && !(live = await liveProfiles()).length; i++) await sleep(500);
  }
  if (!live.length) {
    throw new Error(offerExtension('not installed yet')
      || 'Firefox is running but the Claude for Firefox extension is not connected. Install or enable the extension in Firefox (about:addons), then try again.');
  }
  const xpi = packagedXpi();
  if (xpi && live.every((p) => p.version && newer(xpi.version, p.version))) {
    const msg = offerExtension(`update ${live[0].version} to ${xpi.version}`);
    if (msg) process.stderr.write(`claude-in-firefox: ${msg}\n`); // the old version keeps working meanwhile
  }
}

const SCREENSHOT_DIR = path.join(CIF_DIR, 'screenshots');

// Screenshots saved with save_to_disk expire after a day; run at server start and before each save.
function pruneScreenshots() {
  let files = [];
  try { files = fs.readdirSync(SCREENSHOT_DIR); } catch { return; }
  for (const f of files) {
    const file = path.join(SCREENSHOT_DIR, f);
    try { if (Date.now() - fs.statSync(file).mtimeMs > SCREENSHOT_TTL_MS) fs.unlinkSync(file); } catch {}
  }
}

// Writes the PNGs the extension marked with `save` (save_to_disk) and takes them out of the result: the model
// gets their paths, not the bytes. Random names and 'wx': two sessions never write the same file.
function saveImages(content) {
  if (!content.some((c) => c.type === 'image' && c.save)) return [];
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true, mode: 0o700 });
  pruneScreenshots();
  const saved = [];
  for (const c of content.filter((x) => x.type === 'image' && x.save)) {
    const file = path.join(SCREENSHOT_DIR, `screenshot-${crypto.randomUUID()}.png`);
    fs.writeFileSync(file, Buffer.from(c.data, 'base64'), { mode: 0o600, flag: 'wx' });
    saved.push(file);
  }
  content.splice(0, content.length, ...content.filter((x) => !(x.type === 'image' && x.save)));
  return saved;
}

const STASH_CHUNK = 600 * 1024; // base64 chars per message: native messages to Firefox must stay under 1 MB
const PLATFORM = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' }[process.platform] ?? process.platform;

// Sends file bytes ahead of the tool call in chunks the native channel accepts; returns the file list
// the extension resolves from its stash.
async function stashFiles(client, files) {
  const out = [];
  for (const f of files) {
    const key = crypto.randomUUID();
    const b64 = f.data.toString('base64');
    let chunks = 0;
    for (let i = 0; i < b64.length || i === 0; i += STASH_CHUNK) {
      await client.request('stash', { key, index: chunks++, data: b64.slice(i, i + STASH_CHUNK) }, 20000);
    }
    out.push({ key, chunks, name: f.name, type: f.type, size: f.data.length });
  }
  return out;
}

export function createServer(client = new BrowserClient()) {
  // Browser choice lives in this MCP server (one per Claude Code session), like Chrome's per-session pick.
  async function browsers(name, input) {
    if (name === 'list_connected_browsers') {
      const live = await liveProfiles();
      const list = live.map((p) => ({ deviceId: p.profileId, name: browserName(p), osPlatform: PLATFORM, isLocal: true, onThisComputer: true,
        ...(client.profileId ? { inUse: p.profileId === client.profileId } : {}) }));
      return text(JSON.stringify({ browsers: list }));
    }
    if (name === 'select_browser') {
      const p = (await liveProfiles()).find((x) => x.profileId === input.deviceId);
      if (!p) return fail(`No connected browser has deviceId "${input.deviceId}". Call list_connected_browsers for the current list.`);
      client.select(p.profileId);
      return text(`Selected browser "${browserName(p)}" (${p.profileId}). Browser tools now use this browser.`);
    }
    const p = await client.pair();
    client.select(p.profileId);
    return text(`Connected to browser "${p.label}" (${p.profileId}). Browser tools now use this browser.`);
  }

  async function callTool(name, input = {}) {
    if (!TOOL_NAMES.has(name)) return fail(`Unknown tool: ${name}`);
    const quoted = jsonTextProblem(name, input);
    if (quoted) return fail(quoted);
    input = input && typeof input === 'object' ? input : {};
    if (['list_connected_browsers', 'select_browser', 'switch_browser'].includes(name)) {
      try { await ensureBrowser(); return await browsers(name, input); } catch (e) { return fail(e.message); }
    }
    const js = (i) => (typeof i?.text === 'string' ? { ...i, text: replCode(i.text) } : i);
    if (name === 'javascript_tool') input = js(input);
    if (name === 'browser_batch' && Array.isArray(input.actions)) {
      input = { ...input, actions: input.actions.map((a) => (a?.name === 'javascript_tool' ? { ...a, input: js(a.input) } : a)) };
    }
    try {
      await ensureBrowser();
      // Data only this host may supply (file bytes) travels in `host`, never in the model's input, also for
      // browser_batch items: the extension reads nothing host-like from input.
      const host = { project: projectName() };
      const items = name === 'browser_batch' && Array.isArray(input.actions) ? input.actions : [{ name, input }];
      for (const [i, a] of items.entries()) {
        if (a?.name !== 'file_upload') continue;
        const files = await stashFiles(client, readUploads(a.input?.paths));
        if (name === 'browser_batch') (host.items ??= {})[i] = { files };
        else host.files = files;
      }
      const result = await client.request('tool', { name, input, host }, timeoutFor(name, input));
      if (Array.isArray(result?.content)) {
        for (const f of saveImages(result.content)) result.content.push({ type: 'text', text: `Saved to ${f}` });
      }
      return result;
    } catch (e) {
      return fail(e.message);
    }
  }

  async function handle(msg) {
    const { id, method, params } = msg;
    if (id === undefined) return undefined; // notifications (e.g. notifications/initialized) never run anything
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: PROTOCOL_VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'claude-in-firefox', version: VERSION },
          instructions: INSTRUCTIONS,
        };
      case 'ping': return {};
      case 'tools/list': return { tools: TOOLS };
      case 'tools/call': return callTool(params?.name, params?.arguments);
      default:
        throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
    }
  }

  return { handle, callTool };
}

export function runMcp({ stdin = process.stdin, stdout = process.stdout } = {}) {
  try { ensureNativeManifest(); } catch (e) { process.stderr.write(`claude-in-firefox: ${e.message}\n`); }
  pruneScreenshots();
  const client = new BrowserClient();
  const { handle } = createServer(client);
  const send = (obj) => stdout.write(JSON.stringify(obj) + '\n');
  stdin.setEncoding('utf8');
  const parseError = () => send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  stdin.on('data', lineDecoder(async (msg) => {
    if (Array.isArray(msg) || msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (msg?.id !== undefined || Array.isArray(msg)) send({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    try {
      const result = await handle(msg);
      if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result });
    } catch (e) {
      if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: e.code ?? -32603, message: e.message } });
    }
  }, { onMalformed: parseError, onOversize: parseError }));
  stdin.on('end', () => { client.close(); process.exit(0); });
}
