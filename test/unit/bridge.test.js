// Native host + MCP client over a real unix socket (named pipe on Windows), with a fake extension on the native side.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

// Short dir: unix socket paths are capped at 104 bytes on macOS. Windows has no sockets in files.
process.env.CIF_DIR = fs.mkdtempSync(process.platform === 'win32' ? path.join(os.tmpdir(), 'cif-') : '/tmp/cif-');
after(() => fs.rmSync(process.env.CIF_DIR, { recursive: true, force: true }));
const { encodeNative, nativeDecoder } = await import('../../host/framing.js');
const { runNativeHost, listen } = await import('../../host/native-host.js');
const { socketPath, metaPath, listProfiles, IS_WIN } = await import('../../host/paths.js');
const { BrowserClient, liveProfiles, dial } = await import('../../host/client.js');
const { newSecret, newNonce, proof } = await import('../../host/auth.js');
const { createServer } = await import('../../host/mcp.js');

const PROFILE = '11111111-2222-4333-8444-555555555555';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeExtension(onRequest, opts = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const seen = [];
  stdout.on('data', nativeDecoder((msg) => {
    seen.push(msg);
    if (msg.type === 'request') stdin.write(encodeNative({ type: 'response', sid: msg.sid, id: msg.id, ...onRequest(msg) }));
  }));
  const host = runNativeHost({ stdin, stdout, exit: () => {}, ...opts });
  stdin.write(encodeNative({ type: 'hello', profileId: PROFILE, label: 'Test' }));
  return { stdin, seen, host };
}

test('requests are routed per session and session_end is sent on disconnect', async () => {
  const ext = fakeExtension((m) => ({ result: { echo: m.params.n, sid: m.sid } }));
  for (let i = 0; i < 40 && !ext.seen.some((m) => m.type === 'ready'); i++) await sleep(25);
  if (!IS_WIN) {
    assert.equal((fs.statSync(socketPath(PROFILE)).mode & 0o777), 0o600);
    assert.equal((fs.statSync(process.env.CIF_DIR).mode & 0o777), 0o700);
  }
  assert.equal(listProfiles()[0].label, 'Test');

  const a = new BrowserClient();
  const b = new BrowserClient();
  const [ra, rb] = await Promise.all([a.request('tool', { n: 1 }), b.request('tool', { n: 2 })]);
  assert.equal(ra.echo, 1);
  assert.equal(rb.echo, 2);
  assert.notEqual(ra.sid, rb.sid);

  a.close();
  for (let i = 0; i < 40 && !ext.seen.some((m) => m.type === 'session_end'); i++) await sleep(25);
  assert.deepEqual(ext.seen.filter((m) => m.type === 'session_end').map((m) => m.sid), [ra.sid]);

  b.close();
  ext.stdin.end();
  await sleep(50);
  assert.equal(fs.existsSync(IS_WIN ? metaPath(PROFILE) : socketPath(PROFILE)), false, 'host removes its own socket and metadata on exit');
});

test('errors from the extension reject the request', async () => {
  const ext = fakeExtension(() => ({ error: 'Blocked: nope' }));
  for (let i = 0; i < 40 && !ext.seen.some((m) => m.type === 'ready'); i++) await sleep(25);
  const c = new BrowserClient();
  await assert.rejects(c.request('tool', {}), /Blocked: nope/);
  c.close();
  ext.stdin.end();
  await sleep(50);
});

test('listen replaces a stale socket file but waits for a live one', { skip: IS_WIN }, async () => {
  const p = path.join(process.env.CIF_DIR, 'stale.sock');
  // Stale leftover: a socket file with no listener (renamed away so close() cannot unlink it).
  const dead = net.createServer();
  await listen(dead, p + '.tmp');
  fs.renameSync(p + '.tmp', p);
  await new Promise((r) => dead.close(r));
  const s1 = net.createServer();
  await listen(s1, p);
  const s2 = net.createServer();
  await assert.rejects(listen(s2, p, { attempts: 3, delayMs: 10 }), /socket busy/);
  s1.close();
});

test('listen never removes a path that is not a socket', { skip: IS_WIN }, async () => {
  const p = path.join(process.env.CIF_DIR, 'file.sock');
  fs.writeFileSync(p, 'x');
  await assert.rejects(listen(net.createServer(), p, { attempts: 2, delayMs: 10 }), /ENOTSOCK|EADDRINUSE/);
  assert.equal(fs.readFileSync(p, 'utf8'), 'x');
});

test('client reports a clear error when Firefox is not connected', async () => {
  const c = new BrowserClient();
  await assert.rejects(c.request('tool', {}), /Firefox is not connected/);
});

test('concurrent first calls share one connection (one session)', async () => {
  const ext = fakeExtension((m) => ({ result: { sid: m.sid } }));
  for (let i = 0; i < 40 && !ext.seen.some((m) => m.type === 'ready'); i++) await sleep(25);
  const c = new BrowserClient();
  const [r1, r2] = await Promise.all([c.request('tool', {}), c.request('tool', {})]);
  assert.equal(r1.sid, r2.sid);
  c.close();
  ext.stdin.end();
  await sleep(50);
});

test('an exiting host leaves a newer host socket alone', { skip: IS_WIN }, async () => {
  const ext = fakeExtension(() => ({ result: {} }));
  for (let i = 0; i < 40 && !ext.seen.some((m) => m.type === 'ready'); i++) await sleep(25);
  fs.unlinkSync(socketPath(PROFILE)); // a newer host took over the path
  const newer = net.createServer();
  await listen(newer, socketPath(PROFILE));
  ext.stdin.end();
  await sleep(50);
  assert.equal(fs.existsSync(socketPath(PROFILE)), true);
  newer.close();
});

test('an exiting host leaves the metadata of a newer host alone', async () => {
  const ext = fakeExtension(() => ({ result: {} }));
  for (let i = 0; i < 40 && !ext.seen.some((m) => m.type === 'ready'); i++) await sleep(25);
  const meta = JSON.parse(fs.readFileSync(metaPath(PROFILE), 'utf8'));
  fs.writeFileSync(metaPath(PROFILE), JSON.stringify({ ...meta, pid: process.pid + 1 }));
  ext.stdin.end();
  await sleep(50);
  assert.equal(JSON.parse(fs.readFileSync(metaPath(PROFILE), 'utf8')).pid, process.pid + 1);
  fs.rmSync(metaPath(PROFILE), { force: true });
  if (!IS_WIN) fs.rmSync(socketPath(PROFILE), { force: true });
});

// The Windows exchange, run over a unix socket here: `auth: true` switches it on for any platform.
async function authedHost(t) {
  const ext = fakeExtension((m) => ({ result: { sid: m.sid } }), { auth: true });
  t.after(async () => { ext.stdin.end(); await sleep(50); });
  for (let i = 0; i < 40 && !ext.seen.some((m) => m.type === 'ready'); i++) await sleep(25);
  return { ext, profile: listProfiles()[0] };
}

test('auth: the secret is per start and only a client that knows it gets through', async (t) => {
  const { profile } = await authedHost(t);
  assert.match(profile.secret, /^[0-9a-f]{64}$/);
  assert.equal(JSON.parse(fs.readFileSync(metaPath(PROFILE), 'utf8')).secret, profile.secret);
  assert.deepEqual((await liveProfiles()).map((p) => p.profileId), [PROFILE]);
  const c = new BrowserClient();
  assert.ok((await c.request('tool', {})).sid);
  c.close();
  // A client with a wrong secret must not get a connection: the host proof does not verify.
  await assert.rejects(dial({ ...profile, secret: newSecret() }), (e) => e.code === 'EAUTH');
});

test('auth: a request before authenticating drops the connection and never reaches the extension', async (t) => {
  const { ext, profile } = await authedHost(t);
  const raw = (lines) => new Promise((resolve) => {
    const s = net.connect(IS_WIN ? profile.pipe : socketPath(PROFILE), () => s.write(lines));
    s.resume();
    s.on('error', () => {});
    s.on('close', () => resolve(true));
    setTimeout(() => { s.destroy(); resolve(false); }, 1000);
  });
  assert.equal(await raw('{"id":1,"method":"tool","params":{}}\n'), true, 'request without hello');
  const cn = newNonce();
  assert.equal(await raw(`{"type":"hello","nonce":"${cn}"}\n{"id":1,"method":"tool","params":{}}\n`), true, 'request after hello, before proof');
  assert.equal(await raw(`{"type":"hello","nonce":"${cn}"}\n{"type":"auth","proof":"${'0'.repeat(64)}"}\n{"id":1,"method":"tool","params":{}}\n`), true, 'wrong proof');
  assert.equal(ext.seen.filter((m) => m.type === 'request').length, 0);
});

test('windows discovery: metadata files with a valid pipe and secret, nothing else', () => {
  const ids = ['aaaaaaaa-2222-4333-8444-555555555555', 'bbbbbbbb-2222-4333-8444-555555555555', 'cccccccc-2222-4333-8444-555555555555'];
  const dir = process.env.CIF_DIR;
  const write = (id, meta) => fs.writeFileSync(path.join(dir, `${id}.json`), typeof meta === 'string' ? meta : JSON.stringify(meta));
  const pipe = `\\\\.\\pipe\\cif-${'a1'.repeat(16)}`;
  write(ids[0], { label: 'Good', startedAt: 5, pipe, secret: newSecret() });
  write(ids[1], { label: 'Bad pipe', startedAt: 6, pipe: '\\\\.\\pipe\\other', secret: newSecret() });
  write(ids[2], 'not json');
  fs.writeFileSync(path.join(dir, 'claude_in_firefox.json'), '{}');
  try {
    assert.deepEqual(listProfiles(true).map((p) => p.label), ['Good']);
    assert.equal(listProfiles(true)[0].pipe, pipe);
  } finally {
    for (const id of ids) fs.rmSync(path.join(dir, `${id}.json`), { force: true });
    fs.rmSync(path.join(dir, 'claude_in_firefox.json'), { force: true });
  }
});

test('auth: a host that never answers the challenge times out with a code', { skip: IS_WIN }, async () => {
  const id = 'dddddddd-2222-4333-8444-555555555555';
  const silent = net.createServer((sock) => sock.on('error', () => {}));
  await listen(silent, socketPath(id));
  try {
    await assert.rejects(dial({ profileId: id, secret: newSecret() }, () => {}, { timeoutMs: 100 }), (e) => e.code === 'ETIMEDOUT' && /did not answer/.test(e.message));
  } finally { silent.close(); }
});

test('auth: the proofs are bound to role and both nonces', () => {
  const secret = newSecret();
  const [a, b] = [newNonce(), newNonce()];
  assert.notEqual(proof(secret, 'host', a, b), proof(secret, 'client', a, b));
  assert.notEqual(proof(secret, 'host', a, b), proof(secret, 'host', b, a));
  assert.notEqual(proof(secret, 'host', a, b), proof(newSecret(), 'host', a, b));
  assert.equal(proof(secret, 'host', a, b), proof(secret, 'host', a, b));
});

test('mcp: notifications never run, protocol version is negotiated', async () => {
  let calls = 0;
  const { handle } = createServer({ request: async () => { calls++; return {}; } });
  assert.equal(await handle({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'navigate', arguments: {} } }), undefined);
  assert.equal(calls, 0);
  assert.equal((await handle({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })).protocolVersion, '2024-11-05');
  assert.equal((await handle({ id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).protocolVersion, '2025-11-25');
});
