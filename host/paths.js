import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';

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

// Windows paths are case-insensitive: compare them lowercased.
export function within(dir, file, win = IS_WIN) {
  const [d, f, sep] = win ? [dir.toLowerCase(), file.toLowerCase(), '\\'] : [dir, file, path.sep];
  return f === d || f.startsWith(d.endsWith(sep) ? d : d + sep);
}

// Windows has no owner-only mode: the folder is protected by the ACL it inherits, which only a folder in the
// user's profile is known to restrict to the user (plus SYSTEM and administrators). The secret lives here.
// (Setting an ACL ourselves would mean icacls: a second tool, localized account names, one more way to fail.)
export const outsideProfile = (dir, home, win = IS_WIN) => win && !within(home, dir, win);

export function ensureDir() {
  fs.mkdirSync(CIF_DIR, { recursive: true, mode: 0o700 });
  if (IS_WIN) {
    const real = (p) => fs.realpathSync.native(p);
    if (outsideProfile(real(CIF_DIR), real(os.homedir()))) {
      throw new Error(`CIF_DIR (${CIF_DIR}) must be inside your user profile folder (${os.homedir()}): that is where Windows keeps other users out of it.`);
    }
  } else fs.chmodSync(CIF_DIR, 0o700);
}

export const socketPath = (profileId) => path.join(CIF_DIR, `${profileId}.sock`);
export const metaPath = (profileId) => path.join(CIF_DIR, `${profileId}.json`);
export const pipeName = () => `\\\\.\\pipe\\cif-${randomBytes(16).toString('hex')}`;

// What tells browsers apart in list_connected_browsers: the computer (Chrome labels by computer name since
// Claude Code 2.1.285) and the Firefox profile. Firefox gives its child processes the profile's crash events
// folder (<profile>/crashes/events); a profile folder is `<8 random chars>.<name>`. Not set when the crash
// reporter is off: the profile is then left out.
export function computerName() {
  if (process.platform === 'darwin') {
    try { return execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000 }).trim(); } catch {}
  }
  return os.hostname().replace(/\.local$/i, '');
}

export function profileName(env = process.env, p = path) {
  const events = env.MOZ_CRASHREPORTER_EVENTS_DIRECTORY;
  return events ? p.basename(p.dirname(p.dirname(events))).replace(/^[a-z0-9]{8}\./, '') : '';
}

// The name shown for a connected browser: the name set in the options (if any), computer and profile.
export const browserName = (p) => [p.label && p.label !== 'Firefox' ? p.label : '', p.computer, p.profile].filter(Boolean).join(' · ') || p.label || 'Firefox';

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
