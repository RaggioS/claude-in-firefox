import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readUploads, uploadRoots, within, winPathError } from '../../host/files.js';
import { IS_WIN } from '../../host/paths.js';
import { listShortcuts } from '../../host/shortcuts.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cif-files-')));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('uploads: only shared folders, never hidden or credential files', () => {
  const ok = path.join(tmp, 'a.pdf');
  fs.writeFileSync(ok, 'pdf');
  fs.mkdirSync(path.join(tmp, '.ssh'));
  fs.writeFileSync(path.join(tmp, '.ssh', 'config'), 'x');
  fs.writeFileSync(path.join(tmp, 'server.pem'), 'x');
  const hosts = IS_WIN ? path.join(process.env.SystemRoot, 'System32', 'drivers', 'etc', 'hosts') : '/etc/hosts';
  let linked = true;
  try { fs.symlinkSync(hosts, path.join(tmp, 'link.txt')); } catch (e) { if (e.code !== 'EPERM') throw e; linked = false; } // Windows without symlink rights
  const roots = [tmp];
  assert.deepEqual(readUploads([ok], roots).map((f) => [f.name, f.type, f.data.toString()]), [['a.pdf', 'application/pdf', 'pdf']]);
  for (const bad of [path.join(tmp, '.ssh', 'config'), path.join(tmp, 'server.pem'), ...(linked ? [path.join(tmp, 'link.txt')] : []), hosts]) {
    assert.throws(() => readUploads([bad], roots), /File not allowed/, bad);
  }
  for (const name of ['prod.tfstate', 'kubeconfig', 'service-account-x.json', 'secrets.yaml', 'app.sqlite', 'AuthKey.p8', 'vpn.ovpn']) {
    fs.writeFileSync(path.join(tmp, name), 'x');
    assert.throws(() => readUploads([path.join(tmp, name)], roots), /File not allowed/, name);
  }
  fs.writeFileSync(path.join(tmp, 'notes.txt'), 'see\n-----BEGIN OPENSSH PRIVATE KEY-----\n');
  assert.throws(() => readUploads([path.join(tmp, 'notes.txt')], roots), /contains credentials/);
  assert.throws(() => readUploads(['a.pdf'], roots), /Not an absolute path/);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cif-outside-'));
  fs.writeFileSync(path.join(outside, 'private.txt'), 'x');
  fs.linkSync(path.join(outside, 'private.txt'), path.join(tmp, 'shared.txt'));
  assert.throws(() => readUploads([path.join(tmp, 'shared.txt')], roots), /several hard links/);
  fs.rmSync(outside, { recursive: true, force: true });
  fs.writeFileSync(path.join(tmp, 'big.bin'), Buffer.alloc(11 * 1024 * 1024));
  assert.throws(() => readUploads([path.join(tmp, 'big.bin')], roots), /under 10 MB/);
});

test('uploads: a session in the home folder does not share it', () => {
  assert.ok(!uploadRoots(os.homedir()).includes(fs.realpathSync(os.homedir())));
  assert.ok(!uploadRoots('/').includes('/'));
  assert.ok(uploadRoots(tmp).includes(tmp));
});

test('uploads: Claude\'s temporary folder follows CLAUDE_CODE_TMPDIR', () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cif-ctmp-')));
  const dir = path.join(base, IS_WIN ? 'claude' : `claude-${process.getuid()}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  const before = process.env.CLAUDE_CODE_TMPDIR;
  process.env.CLAUDE_CODE_TMPDIR = base;
  try {
    assert.ok(uploadRoots(os.homedir()).includes(fs.realpathSync(dir)));
    process.env.CLAUDE_CODE_TMPDIR = 'relative/dir';
    assert.ok(!uploadRoots(os.homedir()).some((r) => r.includes('relative')));
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CODE_TMPDIR; else process.env.CLAUDE_CODE_TMPDIR = before;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('windows paths: device, network, stream and drive-less forms are refused', () => {
  for (const bad of ['\\\\?\\C:\\Users\\a.txt', '\\\\.\\PhysicalDrive0', '//?/C:/a.txt', '\\\\server\\share\\a.txt', '/c/Users/a/b.txt', '\\Users\\a.txt', 'C:\\Users\\a.txt:secret', 'C:/Users/a.txt::$DATA']) {
    assert.ok(winPathError(bad), bad);
  }
  assert.match(winPathError('/c/Users/a/b.txt'), /C:\\Users/);
  for (const ok of ['C:\\Users\\a.txt', 'c:/Users/a b.txt', 'D:\\x\\y.pdf', 'relative\\a.txt']) assert.equal(winPathError(ok), null, ok);
});

test('windows paths are compared case-insensitively, with the folder boundary kept', () => {
  assert.ok(within('C:\\Users\\Me', 'c:\\users\\me\\Docs\\a.txt', true));
  assert.ok(within('C:\\Users\\Me', 'C:\\USERS\\ME', true));
  assert.ok(!within('C:\\Users\\Me', 'C:\\Users\\Mel\\a.txt', true));
  assert.ok(within('C:\\', 'C:\\Temp', true));
  assert.ok(!within('/tmp/a', '/tmp/A/b', false));
});

test('shortcuts: front matter description and prompt', () => {
  fs.writeFileSync(path.join(tmp, 'sum.md'), '---\ndescription: Summarize\n---\nDo it.\n');
  fs.writeFileSync(path.join(tmp, 'bad name.md'), 'x');
  assert.deepEqual(listShortcuts(tmp), [{ id: 'sum', command: 'sum', description: 'Summarize', prompt: 'Do it.', isWorkflow: false }]);
});
