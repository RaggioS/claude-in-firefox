// Self-install of the native messaging host. Runs on every MCP start (idempotent), so a plugin
// update that moves the install directory never leaves Firefox pointing at a stale path.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CIF_DIR, HOST_NAME, EXTENSION_ID, ensureDir } from './paths.js';

const CIF_JS = fileURLToPath(new URL('./cif.js', import.meta.url));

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

// Firefox starts native hosts with a minimal environment, so the wrapper pins absolute paths.
export function ensureNativeManifest() {
  ensureDir();
  fs.mkdirSync(manifestDir(), { recursive: true });
  const wrapper = `#!/bin/sh\nexec ${q(process.execPath)} ${q(CIF_JS)} native-host "$@"\n`;
  const manifest = JSON.stringify({
    name: HOST_NAME,
    description: 'Claude in Firefox native host',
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

// Opens the user's normal Firefox (default profile, no debugging flags).
export function launchFirefox(url) {
  const args = url ? [url] : [];
  if (process.platform === 'darwin') execFileSync('open', ['-a', 'Firefox', ...args]);
  else execFileSync('sh', ['-c', 'nohup firefox "$@" >/dev/null 2>&1 &', 'sh', ...args]);
}
