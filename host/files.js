// file_upload: which local files may go to a web page. Like Chrome, only files shared with the session:
// its working folder, Claude's temporary folder, the screenshots saved with save_to_disk and folders the
// user lists in CIF_UPLOAD_DIRS. Hidden
// paths and credential files are refused even there (a page could ask the model for them).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CIF_DIR } from './paths.js';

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

const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const within = (dir, file) => file === dir || file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

// Claude's temporary folder is shared only when it is the user's own, private, real folder (another
// user could otherwise pre-create it in /tmp).
function privateDir(p) {
  try {
    const st = fs.lstatSync(p);
    return st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o077) === 0 ? p : null;
  } catch { return null; }
}

export function uploadRoots(cwd = process.cwd()) {
  const uid = process.getuid?.() ?? '';
  const extra = (process.env.CIF_UPLOAD_DIRS ?? '').split(path.delimiter).filter(Boolean);
  const temp = [`/tmp/claude-${uid}`, `/private/tmp/claude-${uid}`].map(privateDir);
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
    if (typeof p !== 'string' || !path.isAbsolute(p)) throw new Error(`Not an absolute path: ${p}`);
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
