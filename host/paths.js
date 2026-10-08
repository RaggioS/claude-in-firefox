import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// The 0700 directory is the auth boundary on macOS and Linux: only processes running as the owner can reach
// the sockets. Windows has no such mode bits: there the host listens on a named pipe and the client proves
// it knows the per-start secret kept in the profile's metadata file (see auth.js).
export const IS_WIN = process.platform === 'win32';
export const CIF_DIR = process.env.CIF_DIR || path.join(os.homedir(), '.claude-in-firefox');
export const HOST_NAME = 'claude_in_firefox';
export const EXTENSION_ID = 'claude-in-firefox@raggios';
export const PROFILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const PIPE_RE = /^\\\\\.\\pipe\\cif-[0-9a-f]{32}$/;
export const SECRET_RE = /^[0-9a-f]{64}$/;

export function ensureDir() {
  fs.mkdirSync(CIF_DIR, { recursive: true, mode: 0o700 });
  if (!IS_WIN) fs.chmodSync(CIF_DIR, 0o700);
}

export const socketPath = (profileId) => path.join(CIF_DIR, `${profileId}.sock`);
export const metaPath = (profileId) => path.join(CIF_DIR, `${profileId}.json`);
export const pipeName = () => `\\\\.\\pipe\\cif-${randomBytes(16).toString('hex')}`;

// Live profiles = sockets with their metadata ({ profileId, label, pid, startedAt }). On Windows a profile is
// its metadata file, which also names the pipe and holds the secret (a profile without both is unusable).
// `.sock` and `.json` have the same length.
export function listProfiles(win = IS_WIN) {
  let names = [];
  try { names = fs.readdirSync(CIF_DIR); } catch { return []; }
  const ext = win ? '.json' : '.sock';
  return names
    .filter((n) => n.endsWith(ext) && PROFILE_ID_RE.test(n.slice(0, -ext.length)))
    .map((n) => {
      const profileId = n.slice(0, -ext.length);
      try { return { profileId, ...JSON.parse(fs.readFileSync(metaPath(profileId), 'utf8')) }; }
      catch { return win ? null : { profileId, label: 'Firefox', startedAt: 0 }; }
    })
    .filter((p) => p && (!win || (PIPE_RE.test(p.pipe) && SECRET_RE.test(p.secret))))
    .sort((a, b) => b.startedAt - a.startedAt);
}
