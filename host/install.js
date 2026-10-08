// Self-install of the native messaging host. Every MCP start checks it, so a plugin update that moves
// the install directory never leaves Firefox pointing at a stale path.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CIF_DIR, HOST_NAME, EXTENSION_ID, ensureDir } from './paths.js';

const CIF_JS = fileURLToPath(new URL('./cif.js', import.meta.url));
const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))).version;

const newer = (a, b) => {
  const [x, y] = [a, b].map((v) => String(v).split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

// Version of the install the current wrapper runs, or null when it is gone (plugin removed or moved).
function installedVersion() {
  try {
    const target = fs.readFileSync(wrapperFile(), 'utf8').match(/exec '[^']*' '([^']*)'/)?.[1];
    return JSON.parse(fs.readFileSync(path.join(path.dirname(target), '../package.json'), 'utf8')).version;
  } catch { return null; }
}

export function manifestDir() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library/Application Support/Mozilla/NativeMessagingHosts');
  if (process.platform === 'linux') return path.join(os.homedir(), '.mozilla/native-messaging-hosts');
  throw new Error(`Unsupported platform: ${process.platform} (macOS and Linux only for now)`);
}

const manifestFile = () => path.join(manifestDir(), `${HOST_NAME}.json`);
const wrapperFile = () => path.join(CIF_DIR, 'native-host');
const q = (s) => `'${s.replaceAll("'", "'\\''")}'`;

function writeIfChanged(file, content, mode) {
  try { if (fs.readFileSync(file, 'utf8') === content) return false; } catch {}
  fs.writeFileSync(file, content, { mode });
  fs.chmodSync(file, mode);
  return true;
}

// Firefox starts native hosts with a minimal environment, so the wrapper pins absolute paths (and a
// custom CIF_DIR, else host and MCP would look for the socket in different places).
// Without force, a newer live install keeps the host (an older plugin copy must not downgrade it).
export function ensureNativeManifest({ force = false } = {}) {
  ensureDir();
  const current = installedVersion();
  if (!force && current && newer(current, VERSION)) return { changed: false, manifest: manifestFile(), wrapper: wrapperFile() };
  fs.mkdirSync(manifestDir(), { recursive: true });
  const env = process.env.CIF_DIR ? `export CIF_DIR=${q(CIF_DIR)}\n` : '';
  const wrapper = `#!/bin/sh\n${env}exec ${q(process.execPath)} ${q(CIF_JS)} native-host "$@"\n`;
  const manifest = JSON.stringify({
    name: HOST_NAME,
    description: 'Claude for Firefox native host',
    path: wrapperFile(),
    type: 'stdio',
    allowed_extensions: [EXTENSION_ID],
  }, null, 2) + '\n';
  const changed = writeIfChanged(wrapperFile(), wrapper, 0o700) | writeIfChanged(manifestFile(), manifest, 0o644);
  return { changed: Boolean(changed), manifest: manifestFile(), wrapper: wrapperFile() };
}

export function uninstall() {
  for (const f of [manifestFile(), wrapperFile()]) {
    try { fs.unlinkSync(f); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}

export function firefoxRunning() {
  try { execFileSync('pgrep', ['-x', process.platform === 'darwin' ? 'firefox' : 'firefox-bin|firefox']); return true; }
  catch { return false; }
}

// Opens the user's normal Firefox (default profile, no debugging flags), or a file in it.
export function launchFirefox(file) {
  if (process.platform === 'darwin') execFileSync('open', ['-a', 'Firefox', ...(file ? [file] : [])]);
  else execFileSync('sh', ['-c', `nohup firefox ${file ? q(file) : ''} >/dev/null 2>&1 &`]);
}

const ver = (name) => /-(\d+\.\d+\.\d+)\.xpi$/.exec(name)?.[1] ?? null;

// The signed extension shipped with this plugin (npm run sign writes it to dist/), or null.
export function packagedXpi() {
  const dir = fileURLToPath(new URL('../dist/', import.meta.url));
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.xpi')); } catch { return null; }
  const pick = names.find((n) => n.includes(`-${VERSION}.xpi`))
    ?? names.reduce((best, n) => (!best || newer(ver(n), ver(best)) ? n : best), null);
  return pick ? { file: path.join(dir, pick), version: ver(pick) ?? VERSION } : null;
}

export { VERSION, newer };
