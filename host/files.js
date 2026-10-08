// file_upload: which local files may go to a web page. Like Chrome, only files shared with the session:
// its working folder, Claude's temporary folders and folders the user lists in CIF_UPLOAD_DIRS. Hidden
// paths and credential files are refused even there (a page could ask the model for them).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CIF_DIR } from './paths.js';

export const MAX_UPLOAD = 10 * 1024 * 1024;
const SECRET = /^(\.env(\..*)?|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|credentials(\.json)?|.*\.(pem|key|p12|pfx|jks|keystore|kdbx|gpg|asc|ppk))$/i;
const TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', html: 'text/html',
  xml: 'application/xml', zip: 'application/zip', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };

export function uploadRoots(cwd = process.cwd()) {
  const uid = process.getuid?.() ?? '';
  // A session started in the home folder (or /) would share everything: not a working folder then.
  const work = [os.homedir(), '/'].includes(path.resolve(cwd)) ? [] : [cwd];
  const extra = (process.env.CIF_UPLOAD_DIRS ?? '').split(path.delimiter).filter(Boolean);
  return [...new Set([...work, os.tmpdir(), `/tmp/claude-${uid}`, `/private/tmp/claude-${uid}`, CIF_DIR, ...extra].map(real).filter(Boolean))];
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
    const root = roots.find((r) => file === r || file.startsWith(r.endsWith(path.sep) ? r : r + path.sep));
    const rel = root ? path.relative(root, file) : '';
    if (!root || rel.split(path.sep).some((seg) => seg.startsWith('.')) || SECRET.test(path.basename(file))) {
      throw new Error(`File not allowed: ${p}. Only files in the session's working folder, Claude's temporary folders or folders listed in CIF_UPLOAD_DIRS can be uploaded, never hidden or credential files.`);
    }
    const st = fs.statSync(file);
    if (!st.isFile()) throw new Error(`Not a file: ${p}`);
    total += st.size;
    if (total > MAX_UPLOAD) throw new Error('The files of one call must stay under 10 MB in total.');
    const ext = path.extname(file).slice(1).toLowerCase();
    out.push({ name: path.basename(file), type: TYPES[ext] ?? 'application/octet-stream', data: fs.readFileSync(file) });
  }
  return out;
}
