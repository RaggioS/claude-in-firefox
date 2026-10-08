// Windows pieces that are plain functions of their input, so they run on every platform.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wrapperScript, wrapperTarget } from '../../host/install.js';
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
