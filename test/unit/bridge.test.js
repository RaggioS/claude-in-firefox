// Native host + MCP client over a real unix socket, with a fake extension on the native side.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';

// Short dir: unix socket paths are capped at 104 bytes on macOS.
process.env.CIF_DIR = fs.mkdtempSync('/tmp/cif-');
after(() => fs.rmSync(process.env.CIF_DIR, { recursive: true, force: true }));
const { encodeNative, nativeDecoder } = await import('../../host/framing.js');
const { runNativeHost, listen } = await import('../../host/native-host.js');
const { BrowserClient } = await import('../../host/client.js');
const { socketPath, listProfiles } = await import('../../host/paths.js');
const { createServer } = await import('../../host/mcp.js');

const PROFILE = '11111111-2222-4333-8444-555555555555';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeExtension(onRequest) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const seen = [];
  stdout.on('data', nativeDecoder((msg) => {
    seen.push(msg);
    if (msg.type === 'request') stdin.write(encodeNative({ type: 'response', sid: msg.sid, id: msg.id, ...onRequest(msg) }));
  }));
  const host = runNativeHost({ stdin, stdout, exit: () => {} });
  stdin.write(encodeNative({ type: 'hello', profileId: PROFILE, label: 'Test' }));
  return { stdin, seen, host };
}

test('requests are routed per session and session_end is sent on disconnect', async () => {
  const ext = fakeExtension((m) => ({ result: { echo: m.params.n, sid: m.sid } }));
  for (let i = 0; i < 40 && !ext.seen.some((m) => m.type === 'ready'); i++) await sleep(25);
  assert.equal((fs.statSync(socketPath(PROFILE)).mode & 0o777), 0o600);
  assert.equal((fs.statSync(process.env.CIF_DIR).mode & 0o777), 0o700);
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
  assert.equal(fs.existsSync(socketPath(PROFILE)), false, 'host removes its own socket on exit');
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

test('listen replaces a stale socket file but waits for a live one', async () => {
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

test('listen never removes a path that is not a socket', async () => {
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

test('an exiting host leaves a newer host socket alone', async () => {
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

test('mcp: notifications never run, protocol version is negotiated', async () => {
  let calls = 0;
  const { handle } = createServer({ request: async () => { calls++; return {}; } });
  assert.equal(await handle({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'navigate', arguments: {} } }), undefined);
  assert.equal(calls, 0);
  assert.equal((await handle({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })).protocolVersion, '2024-11-05');
  assert.equal((await handle({ id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } })).protocolVersion, '2025-11-25');
});
