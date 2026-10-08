// Native messaging host: spawned by Firefox (one per profile), bridges the extension to MCP sessions
// over a unix socket. Each socket connection is one Claude Code session (sid).
import fs from 'node:fs';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { encodeNative, nativeDecoder, encodeLine, lineDecoder } from './framing.js';
import { ensureDir, socketPath, metaPath, PROFILE_ID_RE } from './paths.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isLive(sockPath) {
  return new Promise((resolve) => {
    const s = net.connect(sockPath);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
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
      try { fs.unlinkSync(sockPath); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
  }
  throw new Error(`socket busy: ${sockPath}`);
}

export function runNativeHost({ stdin = process.stdin, stdout = process.stdout, exit = process.exit } = {}) {
  const clients = new Map(); // sid -> { socket, used }
  let server = null;
  let profileId = null;
  let ino = null;

  const toExtension = (msg) => stdout.write(encodeNative(msg));

  function cleanup() {
    for (const { socket } of clients.values()) socket.destroy();
    server?.close();
    // Only remove the socket if it is still ours (a newer host may already own the path).
    if (profileId) {
      try {
        if (fs.statSync(socketPath(profileId)).ino === ino) {
          fs.unlinkSync(socketPath(profileId));
          fs.unlinkSync(metaPath(profileId));
        }
      } catch {}
    }
  }

  function onClient(socket) {
    const sid = randomUUID();
    const client = { socket, used: false };
    clients.set(sid, client);
    socket.setEncoding('utf8');
    socket.on('data', lineDecoder((msg) => {
      if (typeof msg.id !== 'number' || typeof msg.method !== 'string') return;
      client.used = true;
      toExtension({ type: 'request', sid, id: msg.id, method: msg.method, params: msg.params ?? {} });
    }));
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
    const sock = socketPath(profileId);
    await listen(server, sock);
    fs.chmodSync(sock, 0o600);
    ino = fs.statSync(sock).ino;
    fs.writeFileSync(metaPath(profileId), JSON.stringify({
      label: String(hello.label ?? 'Firefox').slice(0, 60), pid: process.pid, startedAt: Date.now(),
    }), { mode: 0o600 });
    toExtension({ type: 'ready' });
  }

  stdin.on('data', nativeDecoder((msg) => {
    if (msg.type === 'hello') {
      start(msg).catch((e) => { toExtension({ type: 'fatal', error: String(e.message) }); cleanup(); exit(1); });
    } else if (msg.type === 'response' || msg.type === 'event') {
      clients.get(msg.sid)?.socket.write(encodeLine(msg));
    }
  }));
  // Firefox closes stdin when the extension disconnects or the browser quits.
  stdin.on('end', () => { cleanup(); exit(0); });
  return { cleanup };
}
