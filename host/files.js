// file_upload: which local files may go to a web page. Like Chrome, only files shared with the session:
// its working folder, Claude's temporary folder, the screenshots saved with save_to_disk and folders the
// user lists in CIF_UPLOAD_DIRS. Hidden
// paths and credential files are refused even there (a page could ask the model for them).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CIF_DIR, IS_WIN, within } from './paths.js';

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

// native resolves 8.3 short names (the Windows temporary folder is often RUNNER~1-style) and the exact case.
// On Windows there is no fallback to the JS version: it keeps short names and trailing dots, which would dodge
// the name checks, so a path native cannot resolve is refused.
const real = (p) => { try { return (IS_WIN ? fs.realpathSync.native : fs.realpathSync)(p); } catch { return null; } };
// Windows path shapes that skip the root checks or reach beyond the local drive: `\\?\` and `\\.\` device paths,
// UNC shares (opening one sends the user's credentials to that server), alternate data streams
// (`C:\x\a.txt:stream`) and drive-less rooted paths such as `/c/Users/...` from Git Bash. Returns the reason or null.
export function winPathError(p) {
  if (/^[\\/]{2}/.test(p)) return `Device, extended-length and network paths are not supported: ${p}. Use a local path like C:\\Users\\...`;
  if (/^[\\/]/.test(p)) return `Not a Windows path: ${p}. Use the full path with a drive letter, like C:\\Users\\...`;
  if (/^[a-zA-Z]:[\\/]/.test(p) && p.indexOf(':', 2) >= 0) return `Alternate data streams are not allowed: ${p}`;
  return null;
}

// Resolving a path that runs through a symlink or junction to a network share (\\host\share) would make
// Windows open an SMB connection and send the user's credentials to that host, even if the file is then
// refused. So the path is walked link by link, as realpath does, and nothing is resolved before it is clear
// that no link leaves the machine. Returns the reason or null; `P` is the path flavor (win32 in production).
export function linkError(p, P = path) {
  let cur = P.resolve(p);
  for (let hops = 0; hops < 40; hops++) {
    const { root } = P.parse(cur);
    const parts = cur.slice(root.length).split(P.sep).filter(Boolean);
    let at = root;
    let relinked = false;
    for (let i = 0; i < parts.length && !relinked; i++) {
      at = P.join(at, parts[i]);
      let target;
      try { target = fs.lstatSync(at).isSymbolicLink() ? fs.readlinkSync(at) : null; } catch { return null; } // missing: realpath says so
      if (target === null) continue;
      if (/^[\\/]{2}(?![?.][\\/])|^[\\/]{2}\?[\\/]UNC[\\/]/i.test(target)) return `File not allowed: ${p}. It goes through a link to a network share.`;
      cur = P.resolve(P.dirname(at), target, ...parts.slice(i + 1));
      relinked = true;
    }
    if (!relinked) return null;
  }
  return `File not allowed: ${p}. Too many links.`;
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

// Name of the session's working folder for the tab group title; '' for the home folder or a drive root.
export function projectName(cwd = process.cwd()) {
  const dir = real(cwd) ?? cwd;
  if (dir === real(os.homedir()) || dir === path.parse(dir).root) return '';
  return path.basename(dir);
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
    const linkProblem = IS_WIN && linkError(p);
    if (linkProblem) throw new Error(linkProblem);
    const file = real(p);
    if (!file) throw new Error(`File not found: ${p}`);
    const root = roots.find((r) => within(r, file));
    const rel = root ? path.relative(root, file) : '';
    if (!root || rel.split(path.sep).some((seg) => seg.startsWith('.')) || SECRET.test(path.basename(file))) {
      throw new Error(`File not allowed: ${p}. Only files in the session's working folder, Claude's temporary folders or folders listed in CIF_UPLOAD_DIRS can be uploaded, never hidden or credential files.`);
    }
    // One descriptor for the checks and the read, so the file cannot be swapped in between. O_NONBLOCK: opening a
    // FIFO must not wait for a writer (it is refused as not a file below).
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    let data;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) throw new Error(`Not a file: ${p}`);
      // A hard link in a shared folder can carry a private file from elsewhere; realpath cannot see it.
      if (st.nlink > 1) throw new Error(`File not allowed: ${p}. Files with several hard links are refused.`);
      total += st.size;
      if (total > MAX_UPLOAD) throw new Error('The files of one call must stay under 10 MB in total.');
      // Read at most one byte past the budget: a file that grows after fstat cannot exhaust memory.
      const cap = MAX_UPLOAD - (total - st.size) + 1;
      const buf = Buffer.allocUnsafe(cap);
      let n = 0;
      for (let k; n < cap && (k = fs.readSync(fd, buf, n, cap - n, null)) > 0;) n += k;
      data = buf.subarray(0, n);
      total += n - st.size; // the file may have grown or shrunk since fstat
      if (total > MAX_UPLOAD) throw new Error('The files of one call must stay under 10 MB in total.');
    } finally { fs.closeSync(fd); }
    if (SECRET_CONTENT.test(data.subarray(0, 4096).toString('latin1'))) {
      throw new Error(`File not allowed: ${p}. It looks like it contains credentials.`);
    }
    const ext = path.extname(file).slice(1).toLowerCase();
    out.push({ name: path.basename(file), type: TYPES[ext] ?? 'application/octet-stream', data });
  }
  return out;
}
