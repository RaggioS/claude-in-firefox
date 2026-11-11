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
    return ['@echo off', 'setlocal DisableDelayedExpansion', '@chcp 65001>nul 2>&1', `set "CIF_DIR=${e(cifDir)}"`, `"${e(node)}" "${e(cifJs)}" native-host`, ''].join('\r\n');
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

// Windows registration: the default value of this key is the manifest path. HKCU\Software is shared by 32-bit
// and 64-bit programs (learn.microsoft.com/en-us/windows/win32/winprog64/shared-registry-keys): one view.
// reg.exe prints in the OEM code page, so values are read from reg export files (UTF-16), never from its output.
const REG_KEY = `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${HOST_NAME}`;
const system32 = (exe) => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', exe);
const reg = (...args) => execFileSync(system32('reg.exe'), args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });

// Default value of a .reg export (UTF-16 text): `@="C:\\path"` with \\ and \" escaped. null when absent.
export function parseRegExport(text) {
  // Only the first section is the key itself; later sections are its subkeys.
  const first = text.replace(/^\uFEFF/, '').split(/^\[/m).slice(0, 2).join('[');
  const m = /^@="((?:[^"\\]|\\.)*)"\s*$/m.exec(first);
  return m ? m[1].replace(/\\(.)/g, '$1') : null;
}

// Default value of a key, read byte-safe through reg export (reg query prints in the OEM code page, and its
// /f search exits 0 even without a match, as Windows CI showed). null when the key or the value is missing.
export function regDefault(key) {
  const file = path.join(CIF_DIR, `reg-${process.pid}.reg`);
  try {
    ensureDir();
    reg('export', key, file, '/y');
    return parseRegExport(fs.readFileSync(file).toString('utf16le'));
  } catch { return null; } finally { try { fs.unlinkSync(file); } catch {} }
}

// Default value of a key when it is a Windows path (App Paths), else null.
function regPath(key) {
  const v = regDefault(key);
  return v && /^[a-zA-Z]:[\\/]/.test(v) ? v : null;
}

// Does the key hold this manifest path? Windows paths compare case-insensitively.
export const isRegistered = (manifest) => regDefault(REG_KEY)?.toLowerCase() === manifest.toLowerCase();

const register = (manifest) => reg('add', REG_KEY, '/ve', '/t', 'REG_SZ', '/d', manifest, '/f');
const unregister = () => { try { reg('delete', REG_KEY, '/f'); } catch {} };

// Byte-safe backup of the key for the e2e run (reg export writes UTF-16): false when there is no key.
export function saveRegistration(file) {
  try { reg('export', REG_KEY, file, '/y'); return true; } catch { return false; }
}
// Puts the key back as saved in `file`, or removes it when there was none (file null).
export function restoreRegistration(file) {
  unregister();
  if (file) reg('import', file);
}

// The shortcuts tools were removed (Chrome dropped them): an empty leftover folder goes, rmdir never touches
// one that still holds the user's files. shortcut: remove this cleanup in 0.5.0, by then every install has run it.
export function removeLegacyShortcutsDir(dir = CIF_DIR) {
  try { fs.rmdirSync(path.join(dir, 'shortcuts')); } catch {}
}

// Without force, a newer live install keeps the host (an older plugin copy must not downgrade it).
export function ensureNativeManifest({ force = false } = {}) {
  ensureDir();
  removeLegacyShortcutsDir();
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
  if (IS_WIN && !isRegistered(manifestFile())) { register(manifestFile()); changed = true; }
  return { changed: Boolean(changed), manifest: manifestFile(), wrapper: wrapperFile() };
}

export function uninstall() {
  if (IS_WIN && isRegistered(manifestFile())) unregister(); // a key that points elsewhere belongs to another install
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
  const apps = (hive) => regPath(`${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\firefox.exe`);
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
