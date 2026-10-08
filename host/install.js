// Self-install of the native messaging host. Every MCP start checks it, so a plugin update that moves
// the install directory never leaves Firefox pointing at a stale path.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CIF_DIR, HOST_NAME, EXTENSION_ID, IS_WIN, ensureDir } from './paths.js';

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
    const target = wrapperTarget(fs.readFileSync(wrapperFile(), 'utf8'), IS_WIN);
    return JSON.parse(fs.readFileSync(path.join(path.dirname(target), '../package.json'), 'utf8')).version;
  } catch { return null; }
}

export function manifestDir() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library/Application Support/Mozilla/NativeMessagingHosts');
  if (process.platform === 'linux') return path.join(os.homedir(), '.mozilla/native-messaging-hosts');
  if (IS_WIN) return CIF_DIR; // Firefox finds the manifest through the registry, so it can live next to the wrapper
  throw new Error(`Unsupported platform: ${process.platform} (macOS, Linux and Windows only)`);
}

const manifestFile = () => path.join(manifestDir(), `${HOST_NAME}.json`);
const wrapperFile = () => path.join(CIF_DIR, IS_WIN ? 'native-host.bat' : 'native-host');
const q = (s) => `'${s.replaceAll("'", "'\\''")}'`;

// Firefox starts native hosts with a minimal environment, so the wrapper pins absolute paths (and the CIF_DIR,
// else host and MCP would look for the sockets in different places). On Windows the wrapper is a .bat: UTF-8
// (code page 65001), every % doubled so a path cannot expand a variable, no %* (nothing from Firefox's command
// line reaches the host) and nothing printed, because stdout is the native messaging channel.
export function wrapperScript(win, node, cifJs, cifDir) {
  if (win) {
    const e = (v) => v.replaceAll('%', '%%');
    return ['@echo off', '@chcp 65001>nul', `set "CIF_DIR=${e(cifDir)}"`, `"${e(node)}" "${e(cifJs)}" native-host`, ''].join('\r\n');
  }
  const env = process.env.CIF_DIR ? `export CIF_DIR=${q(cifDir)}\n` : '';
  return `#!/bin/sh\n${env}exec ${q(node)} ${q(cifJs)} native-host "$@"\n`;
}

// The cif.js a wrapper runs (inverse of wrapperScript).
export function wrapperTarget(text, win) {
  return win ? /^"[^"\r\n]*" "([^"\r\n]*)" native-host/m.exec(text)?.[1]?.replaceAll('%%', '%') : /exec '[^']*' '([^']*)'/.exec(text)?.[1];
}

function writeIfChanged(file, content, mode) {
  try { if (fs.readFileSync(file, 'utf8') === content) return false; } catch {}
  fs.writeFileSync(file, content, { mode });
  if (!IS_WIN) fs.chmodSync(file, mode);
  return true;
}

// Windows registration: the default value of this key is the manifest path.
const REG_KEY = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`;
const REG_WOW_KEY = `HKCU\\Software\\WOW6432Node\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`;
const system32 = (exe) => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe);
// The native registry view, also for a 32-bit Node on a 64-bit Windows (a 32-bit OS has no /reg:64).
const NATIVE_VIEW = process.arch === 'ia32' && !process.env.PROCESSOR_ARCHITEW6432 ? [] : ['/reg:64'];
const reg = (...args) => execFileSync(system32('reg.exe'), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });

// Default value of a key, or null. "(Default)" is localized in reg's output, the REG_SZ type name is not.
function regDefault(key, view = NATIVE_VIEW) {
  try { return /\sREG_(?:EXPAND_)?SZ\s+(.+)$/m.exec(reg('query', key, '/ve', ...view))?.[1].trim() ?? null; } catch { return null; }
}

export const nativeRegistration = () => regDefault(REG_KEY);
// A 32-bit entry that a 32-bit Firefox would read instead of the native one.
export const staleRegistration = () => regDefault(REG_WOW_KEY);

// manifest path = register it; null = remove the key.
export function setNativeRegistration(manifest) {
  if (manifest) reg('add', REG_KEY, '/ve', '/t', 'REG_SZ', '/d', manifest, '/f', ...NATIVE_VIEW);
  else try { reg('delete', REG_KEY, '/f', ...NATIVE_VIEW); } catch {}
}

// Without force, a newer live install keeps the host (an older plugin copy must not downgrade it).
export function ensureNativeManifest({ force = false } = {}) {
  ensureDir();
  const current = installedVersion();
  if (!force && current && newer(current, VERSION)) return { changed: false, manifest: manifestFile(), wrapper: wrapperFile() };
  fs.mkdirSync(manifestDir(), { recursive: true });
  const wrapper = wrapperScript(IS_WIN, process.execPath, CIF_JS, CIF_DIR);
  const manifest = JSON.stringify({
    name: HOST_NAME,
    description: 'Claude for Firefox native host',
    path: wrapperFile(),
    type: 'stdio',
    allowed_extensions: [EXTENSION_ID],
  }, null, 2) + '\n';
  let changed = writeIfChanged(wrapperFile(), wrapper, 0o700) | writeIfChanged(manifestFile(), manifest, 0o644);
  if (IS_WIN && nativeRegistration()?.toLowerCase() !== manifestFile().toLowerCase()) { setNativeRegistration(manifestFile()); changed = true; }
  return { changed: Boolean(changed), manifest: manifestFile(), wrapper: wrapperFile() };
}

export function uninstall() {
  if (IS_WIN) setNativeRegistration(null);
  for (const f of [manifestFile(), wrapperFile()]) {
    try { fs.unlinkSync(f); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}

export function firefoxRunning() {
  try {
    if (IS_WIN) return execFileSync(system32('tasklist.exe'), ['/FI', 'IMAGENAME eq firefox.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true }).toLowerCase().includes('"firefox.exe"');
    execFileSync('pgrep', ['-x', process.platform === 'darwin' ? 'firefox' : 'firefox-bin|firefox']);
    return true;
  } catch { return false; }
}

// firefox.exe on Windows (App Paths of the user, then of the machine, then the usual folders), else the
// binary the e2e run starts. The Microsoft Store (MSIX) Firefox is not supported: it has no firefox.exe to start.
export function findFirefox() {
  if (process.platform === 'darwin') return '/Applications/Firefox.app/Contents/MacOS/firefox';
  if (!IS_WIN) return 'firefox';
  const apps = (hive) => regDefault(`${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\firefox.exe`, []);
  const env = process.env;
  return [apps('HKCU'), apps('HKLM'), ...[env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean).map((d) => path.join(d, 'Mozilla Firefox', 'firefox.exe'))]
    .map((c) => c?.replace(/^"|"$/g, '')).find((c) => c && fs.existsSync(c)) ?? null;
}

// Opens the user's normal Firefox (default profile, no debugging flags), or a file in it.
export function launchFirefox(file) {
  if (IS_WIN) {
    const exe = findFirefox();
    if (!exe) throw new Error('Firefox was not found. Install Firefox from mozilla.org (the Microsoft Store version is not supported).');
    // Detached and not waited for: a child that Node waits on can be killed with it (job object).
    spawn(exe, file ? [file] : [], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  } else if (process.platform === 'darwin') execFileSync('open', ['-a', 'Firefox', ...(file ? [file] : [])]);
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
