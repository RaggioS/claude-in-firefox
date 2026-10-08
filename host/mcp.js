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

function timeoutFor(name, input) {
  if (name === 'navigate') return 40000;
  if (name === 'computer' && input.action === 'wait') return (Math.min(input.duration ?? 0, 10) + 15) * 1000;
  return 45000;
}

// Firefox closed: open the user's normal Firefox and wait for the extension to come online.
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

function saveImages(content) {
  const dir = path.join(CIF_DIR, 'screenshots');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const saved = [];
  for (const c of content) {
    if (c.type !== 'image') continue;
    const file = path.join(dir, `screenshot-${Date.now()}-${saved.length}.${c.mimeType === 'image/png' ? 'png' : 'jpg'}`);
    fs.writeFileSync(file, Buffer.from(c.data, 'base64'), { mode: 0o600 });
    saved.push(file);
  }
  return saved;
}

export function createServer(client = new BrowserClient()) {
  async function callTool(name, input = {}) {
    if (!TOOL_NAMES.has(name)) return fail(`Unknown tool: ${name}`);
    if (name === 'javascript_tool' && typeof input.text === 'string') input = { ...input, text: replCode(input.text) };
    try {
      await ensureBrowser();
      const result = await client.request('tool', { name, input }, timeoutFor(name, input));
      if (input.save_to_disk && Array.isArray(result?.content)) {
        for (const f of saveImages(result.content)) result.content.push({ type: 'text', text: `Saved to ${f}` });
      }
      return result;
    } catch (e) {
      return fail(e.message);
    }
  }

  async function handle(msg) {
    const { id, method, params } = msg;
    switch (method) {
      case 'initialize':
        return {
          protocolVersion: params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'claude-in-firefox', version: VERSION },
          instructions: INSTRUCTIONS,
        };
      case 'ping': return {};
      case 'tools/list': return { tools: TOOLS };
      case 'tools/call': return callTool(params?.name, params?.arguments);
      default:
        if (id === undefined) return undefined; // notification (e.g. notifications/initialized)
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
  stdin.on('data', lineDecoder(async (msg) => {
    if (msg.jsonrpc !== '2.0') return;
    try {
      const result = await handle(msg);
      if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, result });
    } catch (e) {
      if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: e.code ?? -32603, message: e.message } });
    }
  }));
  stdin.on('end', () => { client.close(); process.exit(0); });
}
