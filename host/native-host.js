// Native messaging host: spawned by Firefox (one per profile), bridges the extension to MCP sessions
// over a unix socket (a named pipe on Windows). Each connection is one Claude Code session (sid).
import fs from 'node:fs';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { encodeNative, nativeDecoder, encodeLine, lineDecoder } from './framing.js';
import { ensureDir, socketPath, metaPath, pipeName, IS_WIN, PROFILE_ID_RE, computerName, profileName } from './paths.js';
import { NONCE_RE, newSecret, newNonce, proof, proofMatches } from './auth.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_TO_EXTENSION = 1000 * 1000;

// true = a host is listening, false = stale file. Any other error is not ours to clean up.
function isLive(sockPath) {
  return new Promise((resolve, reject) => {
    const s = net.connect(sockPath);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', (e) => (e.code === 'ECONNREFUSED' || e.code === 'ENOENT' ? resolve(false) : reject(e)));
  });
}

function bind(server, sockPath) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => { server.off('error', reject); resolve(); });
  });
}

// The socket itself is the lock: a live socket means the previous host of this profile is still
// exiting (extension reload), so wait for it; a dead one is stale and gets removed.
export async function listen(server, sockPath, { attempts = 20, delayMs = 250 } = {}) {
  for (let i = 0; i < attempts; i++) {
    try { return await bind(server, sockPath); }
    catch (e) {
      if (e.code !== 'EADDRINUSE') throw e;
      if (await isLive(sockPath)) { await sleep(delayMs); continue; }
      // Linux reports ECONNREFUSED for a regular file too: only ever unlink an actual socket.
      let st = null;
      try { st = fs.lstatSync(sockPath); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      if (st && !st.isSocket()) throw new Error(`not a socket, refusing to replace: ${sockPath}`);
      try { fs.unlinkSync(sockPath); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
  }
  throw new Error(`socket busy: ${sockPath}`);
}

// `auth` (default: Windows only) makes every connection prove it knows the per-start secret before its first request.
export function runNativeHost({ stdin = process.stdin, stdout = process.stdout, exit = process.exit, auth = IS_WIN } = {}) {
  const clients = new Map(); // sid -> { socket, used }
  let server = null;
  let profileId = null;
  let ino = null;
  let secret = null;

  const toExtension = (msg) => stdout.write(encodeNative(msg));

  // Closing a unix-socket server makes libuv unlink the path by name, so close only while the path is
  // still ours; if a newer host owns it, just exit and leave its socket alone.
  function cleanup() {
    for (const { socket } of clients.values()) socket.destroy();
    if (!server || !profileId) return;
    let ours = false;
    // A named pipe is gone with its owner and a newer host picks a pipe of its own: nothing to compare there.
    if (IS_WIN) ours = true;
    else try { ours = fs.statSync(socketPath(profileId)).ino === ino; } catch {}
    if (!ours) { server.unref(); return; } // exit follows; unref only lets an in-process caller finish
    server.close();
    // The metadata file may already belong to a newer host of this profile.
    try { if (JSON.parse(fs.readFileSync(metaPath(profileId), 'utf8')).pid === process.pid) fs.unlinkSync(metaPath(profileId)); } catch {}
  }

  function onClient(socket) {
    const sid = randomUUID();
    const client = { socket, used: false };
    clients.set(sid, client);
    socket.setEncoding('utf8');
    let authed = !secret;
    let cn = null;
    let sn = null;
    if (!authed) socket.setTimeout(5000, () => socket.destroy());
    socket.on('data', lineDecoder((msg) => {
      if (socket.destroyed) return;
      if (!authed) {
        if (!cn && msg.type === 'hello' && NONCE_RE.test(msg.nonce)) {
          cn = msg.nonce;
          sn = newNonce();
          socket.write(encodeLine({ type: 'auth', nonce: sn, proof: proof(secret, 'host', cn, sn) }));
        } else if (cn && msg.type === 'auth' && proofMatches(proof(secret, 'client', cn, sn), msg.proof)) {
          authed = true;
          socket.setTimeout(0);
        } else socket.destroy(); // a request (or anything else) before authenticating
        return;
      }
      if (typeof msg.id !== 'number' || typeof msg.method !== 'string') return;
      const req = { type: 'request', sid, id: msg.id, method: msg.method, params: msg.params ?? {} };
      // Firefox drops the whole native port on a message over 1 MB: refuse it here instead.
      if (Buffer.byteLength(JSON.stringify(req)) > MAX_TO_EXTENSION) {
        socket.write(encodeLine({ type: 'response', id: msg.id, error: 'Request too large for Firefox (over 1 MB).' }));
        return;
      }
      client.used = true;
      toExtension(req);
    }, { onOversize: () => socket.destroy() }));
    socket.on('error', () => {});
    socket.on('close', () => {
      clients.delete(sid);
      if (client.used) toExtension({ type: 'session_end', sid });
    });
  }

  async function start(hello) {
    if (server || !PROFILE_ID_RE.test(hello.profileId ?? '')) return;
    profileId = hello.profileId;
    ensureDir();
    server = net.createServer(onClient);
    if (auth) secret = newSecret();
    const pipe = IS_WIN ? pipeName() : null;
    if (IS_WIN) await bind(server, pipe); // random name: never unlink or take over anything
    else {
      const sock = socketPath(profileId);
      await listen(server, sock);
      fs.chmodSync(sock, 0o600);
      ino = fs.statSync(sock).ino;
    }
    fs.writeFileSync(metaPath(profileId), JSON.stringify({
      label: String(hello.label ?? 'Firefox').slice(0, 60), version: String(hello.version ?? '').slice(0, 20), computer: computerName().slice(0, 60), profile: profileName().slice(0, 60), pid: process.pid, startedAt: Date.now(),
      ...(pipe && { pipe }), ...(secret && { secret }),
    }), { mode: 0o600 });
    toExtension({ type: 'ready' });
  }

  stdin.on('data', nativeDecoder((msg) => {
    if (msg.type === 'hello') {
      // stderr of a native host shows up in Firefox's browser console.
      start(msg).catch((e) => { process.stderr.write(`claude-in-firefox host: ${e.message}\n`); cleanup(); exit(1); });
    } else if (msg.type === 'response') {
      clients.get(msg.sid)?.socket.write(encodeLine(msg));
    } else if (msg.type === 'label' && profileId) {
      // Browser name changed in the options: list_connected_browsers reads it from the metadata file.
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath(profileId), 'utf8'));
        fs.writeFileSync(metaPath(profileId), JSON.stringify({ ...meta, label: String(msg.label ?? 'Firefox').slice(0, 60) }), { mode: 0o600 });
      } catch {}
    }
  }));
  // Firefox closes stdin when the extension disconnects or the browser quits.
  stdin.on('end', () => { cleanup(); exit(0); });
  return { cleanup };
}
