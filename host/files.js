// file_upload: which local files may go to a web page. Like Chrome, only files shared with the session:
// its working folder, Claude's temporary folder, the screenshots saved with save_to_disk and folders the
// user lists in CIF_UPLOAD_DIRS. Hidden
// paths and credential files are refused even there (a page could ask the model for them).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CIF_DIR, IS_WIN } from './paths.js';

export const MAX_UPLOAD = 10 * 1024 * 1024;
const SECRET = /^(\.env(\..*)?|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|credentials(\.json)?|\.?htpasswd|.*\.env|kubeconfig|service[-_]?account.*\.json|secrets?\..*|.*\.(pem|key|p8|p12|pfx|jks|keystore|kdbx|gpg|asc|ppk|ovpn|tfstate(\.backup)?|sqlite3?|db))$/i;
// Credentials inside files with harmless names: looked for in the first 4 KB.
const SECRET_CONTENT = /PRIVATE KEY-----|aws_secret_access_key|"private_key"\s*:|"client_secret"\s*:/i;
const TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', html: 'text/html',
  xml: 'application/xml', zip: 'application/zip', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

// native resolves 8.3 short names and the exact case on Windows (the temporary folder is often RUNNER~1-style).
const real = (p) => { try { return fs.realpathSync.native(p); } catch { try { return fs.realpathSync(p); } catch { return null; } } };
// Windows paths are case-insensitive: compare them lowercased.
export function within(dir, file, win = IS_WIN) {
  const [d, f, sep] = win ? [dir.toLowerCase(), file.toLowerCase(), '\\'] : [dir, file, path.sep];
  return f === d || f.startsWith(d.endsWith(sep) ? d : d + sep);
}

// Windows path shapes that skip the root checks or reach beyond the local drive: `\\?\` and `\\.\` device paths,
// UNC shares (opening one sends the user's credentials to that server), alternate data streams
// (`C:\x\a.txt:stream`) and drive-less rooted paths such as `/c/Users/...` from Git Bash. Returns the reason or null.
export function winPathError(p) {
  if (/^[\\/]{2}/.test(p)) return `Device, extended-length and network paths are not supported: ${p}. Use a local path like C:\\Users\\...`;
  if (/^[\\/]/.test(p)) return `Not a Windows path: ${p}. Use the full path with a drive letter, like C:\\Users\\...`;
  if (/^[a-zA-Z]:[\\/]/.test(p) && p.indexOf(':', 2) >= 0) return `Alternate data streams are not allowed: ${p}`;
  return null;
}

// Claude's temporary folder is shared only when it is the user's own, private, real folder (another
// user could otherwise pre-create it in /tmp). Windows has no owner or mode to check here: the folder must be a
// real directory, not a symlink or junction.
function privateDir(p) {
  try {
    const st = fs.lstatSync(p);
    if (IS_WIN) return st.isDirectory() ? p : null;
    return st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o077) === 0 ? p : null;
  } catch { return null; }
}

// Where Claude Code puts its temporary files (CLAUDE_CODE_TMPDIR, else /tmp on macOS and the OS temp folder
// elsewhere): <base>/claude-<uid> on Unix, <base>\claude on Windows.
function claudeTempDirs() {
  const override = process.env.CLAUDE_CODE_TMPDIR;
  const bases = IS_WIN ? [override, os.tmpdir()] : [override, process.platform === 'darwin' ? '/tmp' : os.tmpdir(), '/tmp', '/private/tmp'];
  return [...new Set(bases.filter((b) => b && path.isAbsolute(b)))].map((b) => path.join(b, IS_WIN ? 'claude' : `claude-${process.getuid?.()}`));
}

export function uploadRoots(cwd = process.cwd()) {
  const extra = (process.env.CIF_UPLOAD_DIRS ?? '').split(path.delimiter).filter(Boolean);
  const temp = claudeTempDirs().map(privateDir);
  const home = real(os.homedir());
  // A root that is, or contains, the home folder (a session started in ~ or /) would share everything.
  return [...new Set([cwd, ...temp, path.join(CIF_DIR, 'screenshots'), ...extra].filter(Boolean).map(real))]
    .filter((r) => r && !within(r, home));
}

// Returns [{ name, type, data: Buffer }] or throws with the reason.
export function readUploads(paths, roots = uploadRoots()) {
  if (!Array.isArray(paths) || !paths.length) throw new Error('paths must be a non-empty array of absolute file paths.');
  const out = [];
  let total = 0;
  for (const p of paths) {
    if (typeof p !== 'string') throw new Error(`Not an absolute path: ${p}`);
    const winError = IS_WIN && winPathError(p);
    if (winError) throw new Error(winError);
    if (!path.isAbsolute(p)) throw new Error(`Not an absolute path: ${p}`);
    const file = real(p);
    if (!file) throw new Error(`File not found: ${p}`);
    const root = roots.find((r) => within(r, file));
    const rel = root ? path.relative(root, file) : '';
    if (!root || rel.split(path.sep).some((seg) => seg.startsWith('.')) || SECRET.test(path.basename(file))) {
      throw new Error(`File not allowed: ${p}. Only files in the session's working folder, Claude's temporary folders or folders listed in CIF_UPLOAD_DIRS can be uploaded, never hidden or credential files.`);
    }
    const st = fs.statSync(file);
    if (!st.isFile()) throw new Error(`Not a file: ${p}`);
    // A hard link in a shared folder can carry a private file from elsewhere; realpath cannot see it.
    if (st.nlink > 1) throw new Error(`File not allowed: ${p}. Files with several hard links are refused.`);
    total += st.size;
    if (total > MAX_UPLOAD) throw new Error('The files of one call must stay under 10 MB in total.');
    const data = fs.readFileSync(file);
    if (SECRET_CONTENT.test(data.subarray(0, 4096).toString('latin1'))) {
      throw new Error(`File not allowed: ${p}. It looks like it contains credentials.`);
    }
    const ext = path.extname(file).slice(1).toLowerCase();
    out.push({ name: path.basename(file), type: TYPES[ext] ?? 'application/octet-stream', data });
  }
  return out;
}
