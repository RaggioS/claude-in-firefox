// MCP server over stdio (JSON-RPC 2.0, newline-delimited). Tools only, so the protocol surface is
// small enough to implement directly and keep the plugin free of runtime dependencies.
import fs from 'node:fs';
import path from 'node:path';
import { TOOLS, INSTRUCTIONS } from './tools.js';
import { BrowserClient } from './client.js';
import { replCode } from './rewrite.js';
import { lineDecoder } from './framing.js';
import { CIF_DIR, listProfiles } from './paths.js';
import { ensureNativeManifest, firefoxRunning, launchFirefox } from './install.js';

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
  return 50000;
}

// Firefox closed: open the user's normal Firefox (owner request: tools work without starting it by
// hand) and wait for the extension to come online.
async function ensureBrowser() {
  if (listProfiles().length) return;
  if (!firefoxRunning()) {
    launchFirefox();
    for (let i = 0; i < 40 && !listProfiles().length; i++) await sleep(500);
  }
  if (!listProfiles().length) {
    throw new Error('Firefox is running but the Claude in Firefox extension is not connected. Install or enable the extension in Firefox (about:addons), then try again.');
  }
}

// Writes the images the extension marked with `save` (save_to_disk) and strips the marker.
function saveImages(content) {
  if (!content.some((c) => c.type === 'image' && c.save)) return [];
  const dir = path.join(CIF_DIR, 'screenshots');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const f of fs.readdirSync(dir)) {
    const file = path.join(dir, f);
    try { if (Date.now() - fs.statSync(file).mtimeMs > SCREENSHOT_TTL_MS) fs.unlinkSync(file); } catch {}
  }
  const saved = [];
  for (const c of content) {
    if (c.type !== 'image' || !c.save) continue;
    delete c.save;
    const file = path.join(dir, `screenshot-${Date.now()}-${saved.length}.${c.mimeType === 'image/png' ? 'png' : 'jpg'}`);
    fs.writeFileSync(file, Buffer.from(c.data, 'base64'), { mode: 0o600 });
    saved.push(file);
  }
  return saved;
}

export function createServer(client = new BrowserClient()) {
  async function callTool(name, input = {}) {
    if (!TOOL_NAMES.has(name)) return fail(`Unknown tool: ${name}`);
    const js = (i) => (typeof i?.text === 'string' ? { ...i, text: replCode(i.text) } : i);
    if (name === 'javascript_tool') input = js(input);
    if (name === 'browser_batch' && Array.isArray(input.actions)) {
      input = { ...input, actions: input.actions.map((a) => (a?.name === 'javascript_tool' ? { ...a, input: js(a.input) } : a)) };
    }
    try {
      await ensureBrowser();
      const result = await client.request('tool', { name, input }, timeoutFor(name, input));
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
