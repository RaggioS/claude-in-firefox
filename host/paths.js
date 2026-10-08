import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The 0700 directory is the auth boundary: only processes running as the owner can reach the sockets.
export const CIF_DIR = process.env.CIF_DIR || path.join(os.homedir(), '.claude-in-firefox');
export const HOST_NAME = 'claude_in_firefox';
export const EXTENSION_ID = 'claude-in-firefox@raggios';
export const PROFILE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function ensureDir() {
  fs.mkdirSync(CIF_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(CIF_DIR, 0o700);
}

export const socketPath = (profileId) => path.join(CIF_DIR, `${profileId}.sock`);
export const metaPath = (profileId) => path.join(CIF_DIR, `${profileId}.json`);

// Live profiles = sockets with their metadata ({ profileId, label, pid, startedAt }).
export function listProfiles() {
  let names = [];
  try { names = fs.readdirSync(CIF_DIR); } catch { return []; }
  return names
    .filter((n) => n.endsWith('.sock') && PROFILE_ID_RE.test(n.slice(0, -5)))
    .map((n) => {
      const profileId = n.slice(0, -5);
      try { return { profileId, ...JSON.parse(fs.readFileSync(metaPath(profileId), 'utf8')) }; }
      catch { return { profileId, label: 'Firefox', startedAt: 0 }; }
    })
    .sort((a, b) => b.startedAt - a.startedAt);
}
