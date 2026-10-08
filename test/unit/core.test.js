import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { encodeNative, nativeDecoder, encodeLine, lineDecoder } from '../../host/framing.js';
import { replCode } from '../../host/rewrite.js';

const policySrc = fs.readFileSync(new URL('../../extension/policy.js', import.meta.url), 'utf8');
const CifPolicy = vm.runInNewContext(`${policySrc}; CifPolicy`, { URL });

test('native framing round-trips split chunks', () => {
  const got = [];
  const push = nativeDecoder((m) => got.push(m));
  const buf = Buffer.concat([encodeNative({ a: 1 }), encodeNative({ b: 'è' })]);
  for (let i = 0; i < buf.length; i += 3) push(buf.subarray(i, i + 3));
  assert.deepEqual(got, [{ a: 1 }, { b: 'è' }]);
});

test('line framing skips malformed lines', () => {
  const got = [];
  const push = lineDecoder((m) => got.push(m));
  push('{"x":1}\nnot json\n{"y"');
  push(':2}\n');
  assert.deepEqual(got, [{ x: 1 }, { y: 2 }]);
  assert.equal(encodeLine({ z: 3 }), '{"z":3}\n');
});

test('line framing drops the whole oversized line and keeps the stream', () => {
  const got = [];
  let over = 0;
  const push = lineDecoder((m) => got.push(m), { maxLine: 10, onOversize: () => over++ });
  push('{"big":"0123456789');
  push('abcdef"}\n{"ok":1}\n');
  assert.equal(over, 1);
  assert.deepEqual(got, [{ ok: 1 }]);
});

test('policy: an upgrade adds new starter entries once, keeping the user\'s edits', () => {
  const mine = ['example.org'];
  const up = CifPolicy.upgrade(mine);
  assert.ok(up.includes('example.org') && up.includes('coinbase.com') && up.includes('etoro.com'));
  assert.ok(!up.includes('paypal.com'), 'entries the user removed before the revision stay removed');
  assert.deepEqual([...CifPolicy.upgrade(mine, CifPolicy.DENY_LIST_REV)], mine);
  assert.match(CifPolicy.check('https://www.coinbase.com/', CifPolicy.STARTER_DENY_LIST), /deny-list/);
});

test('policy: deny-list host-suffix match and internal pages', () => {
  const deny = ['paypal.com', '*.bank.example', 'https://acme.io/path'];
  assert.equal(CifPolicy.check('https://example.com/a', deny), null);
  assert.equal(CifPolicy.check('about:blank', deny), null);
  assert.match(CifPolicy.check('https://www.paypal.com/x', deny), /deny-list/);
  assert.match(CifPolicy.check('https://login.bank.example', deny), /deny-list/);
  assert.match(CifPolicy.check('https://acme.io', deny), /deny-list/);
  assert.equal(CifPolicy.check('https://notpaypal.com', deny), null);
  assert.match(CifPolicy.check('https://paypal.com./', deny), /deny-list/);
  assert.match(CifPolicy.check('https://www.paypal.com../x', deny), /deny-list/);
  assert.match(CifPolicy.check('file:///etc/passwd', deny), /cannot be automated/);
  assert.match(CifPolicy.check('about:config', deny), /cannot be automated/);
  assert.match(CifPolicy.check('moz-extension://x/y', deny), /cannot be automated/);
  assert.match(CifPolicy.check('https://addons.mozilla.org/it/', deny), /protected/);
  assert.match(CifPolicy.check('https://xn--bcher-kva.de/', ['bücher.de']), /deny-list/);
  assert.match(CifPolicy.check('https://shop.example:8443/', ['shop.example:8443']), /deny-list/);
  assert.ok(CifPolicy.STARTER_DENY_LIST.includes('paypal.com'));
});

test('repl rewrite: plain code untouched, top-level await wrapped with last expression returned', async () => {
  assert.equal(replCode('1 + 1'), '1 + 1');
  assert.equal(replCode('const a = 2; a * 3'), 'const a = 2; a * 3');
  const wrapped = replCode('const r = await Promise.resolve(5);\nr * 2');
  assert.equal(await (0, eval)(wrapped), 10);
  assert.equal(await (0, eval)(replCode('await Promise.resolve(1); let x = 1')), undefined);
  assert.equal(replCode('this is not js ('), 'this is not js (');
});

test('versions: package, extension and plugin manifests agree', () => {
  const read = (p) => JSON.parse(fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8')).version;
  const v = read('package.json');
  assert.equal(read('extension/manifest.json'), v);
  assert.equal(read('.claude-plugin/plugin.json'), v);
});
