// Windows pieces that are plain functions of their input, so they run on every platform.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { wrapperScript, wrapperTarget, parseRegExport, regDefault } from '../../host/install.js';
import { pipeName, PIPE_RE } from '../../host/paths.js';

test('windows wrapper: UTF-8, % doubled, no %*, nothing printed, paths pinned', () => {
  const node = 'C:\\Program Files\\nodejs\\node.exe';
  const cif = 'C:\\Users\\Zoë 100%\\plugin\\host\\cif.js';
  const bat = wrapperScript(true, node, cif, 'C:\\Users\\Zoë 100%\\.claude-in-firefox');
  assert.equal(bat, [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    '@chcp 65001>nul 2>&1',
    'set "CIF_DIR=C:\\Users\\Zoë 100%%\\.claude-in-firefox"',
    '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Zoë 100%%\\plugin\\host\\cif.js" native-host',
    '',
  ].join('\r\n'));
  assert.ok(!bat.includes('%*') && !/(^|[^%])%[^%]/.test(bat), 'every % is doubled');
  assert.ok(!/\n/.test(bat.replaceAll('\r\n', '')), 'CRLF line ends only');
  assert.equal(wrapperTarget(bat, true), cif);
});

test('unix wrapper: unchanged format, target is read back', () => {
  const sh = wrapperScript(false, '/opt/node', '/p/host/cif.js', '/h/.cif');
  assert.match(sh, /^#!\/bin\/sh\n/);
  assert.match(sh, /exec '\/opt\/node' '\/p\/host\/cif\.js' native-host "\$@"\n$/);
  assert.equal(wrapperTarget(sh, false), '/p/host/cif.js');
});

test('pipe names are random, in the pipe namespace and recognised by discovery', () => {
  const [a, b] = [pipeName(), pipeName()];
  assert.match(a, PIPE_RE);
  assert.notEqual(a, b);
  assert.ok(!PIPE_RE.test('\\\\.\\pipe\\cif-../../x'));
});

test('reg export parsing: escapes, BOM, missing value', () => {
  assert.equal(parseRegExport('\uFEFFWindows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\x]\r\n@="C:\\\\Users\\\\Zoë \\"q\\"\\\\a.json"\r\n'), 'C:\\Users\\Zoë "q"\\a.json');
  assert.equal(parseRegExport('Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\x]\r\n"name"="v"\r\n'), null);
  assert.equal(parseRegExport('Windows Registry Editor Version 5.00\r\n\r\n[HKEY_CURRENT_USER\\Software\\x]\r\n"name"="v"\r\n\r\n[HKEY_CURRENT_USER\\Software\\x\\sub]\r\n@="C:\\\\other.json"\r\n'), null, 'a subkey default is not the key default');
});

// The registration check reads the key byte-safe: a non-ASCII path must round-trip exactly on real Windows.
test('regDefault round-trips a non-ASCII path; a missing key is null', { skip: process.platform !== 'win32' }, () => {
  const key = `HKCU\\Software\\cif-test-${process.pid}`;
  const value = 'C:\\Users\\Zoë 100%\\.claude-in-firefox\\claude_in_firefox.json';
  try {
    execFileSync('reg', ['add', key, '/ve', '/t', 'REG_SZ', '/d', value, '/f'], { stdio: 'ignore' });
    assert.equal(regDefault(key), value);
  } finally {
    try { execFileSync('reg', ['delete', key, '/f'], { stdio: 'ignore' }); } catch {}
  }
  assert.equal(regDefault(key), null);
});
