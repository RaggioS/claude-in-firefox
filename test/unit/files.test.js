import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { readUploads, uploadRoots, winPathError, linkError } from '../../host/files.js';
import { IS_WIN, within, outsideProfile } from '../../host/paths.js';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cif-files-')));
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
  assert.ok(!uploadRoots(os.homedir()).includes(fs.realpathSync.native(os.homedir())));
  assert.ok(!uploadRoots('/').includes('/'));
  assert.ok(uploadRoots(tmp).includes(tmp));
});

test('uploads: Claude\'s temporary folder follows CLAUDE_CODE_TMPDIR', () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cif-ctmp-')));
  const dir = path.join(base, IS_WIN ? 'claude' : `claude-${process.getuid()}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  const before = process.env.CLAUDE_CODE_TMPDIR;
  process.env.CLAUDE_CODE_TMPDIR = base;
  try {
    assert.ok(uploadRoots(os.homedir()).includes(fs.realpathSync.native(dir)));
    process.env.CLAUDE_CODE_TMPDIR = 'relative/dir';
    assert.ok(!uploadRoots(os.homedir()).some((r) => r.includes('relative')));
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CODE_TMPDIR; else process.env.CLAUDE_CODE_TMPDIR = before;
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('uploads: a link to a network share is refused before anything is resolved', (t) => {
  const P = IS_WIN ? path.win32 : path.posix;
  const share = IS_WIN ? '\\\\nonexistent-host\\share\\a' : '//nonexistent-host/share/a';
  const dir = fs.mkdtempSync(path.join(tmp, 'links-'));
  // Explicit link types: without one node stats the target to guess it, which contacts the share on Windows.
  try { fs.symlinkSync(share, path.join(dir, 'net'), 'file'); } catch (e) { if (e.code === 'EPERM') return t.skip('no symlink rights'); throw e; }
  fs.symlinkSync(path.join(dir, 'net'), path.join(dir, 'twice'), 'file'); // a link to a link
  fs.mkdirSync(path.join(dir, 'ok'));
  fs.writeFileSync(path.join(dir, 'ok', 'f.txt'), 'x');
  fs.symlinkSync(path.join(dir, 'ok'), path.join(dir, 'local'), 'dir');
  assert.match(linkError(path.join(dir, 'net', 'x.txt'), P), /network share/);
  assert.match(linkError(path.join(dir, 'twice', 'x.txt'), P), /network share/);
  assert.equal(linkError(path.join(dir, 'local', 'f.txt'), P), null, 'a link inside the machine is fine');
  assert.equal(linkError(path.join(dir, 'missing', 'x.txt'), P), null);
  if (IS_WIN) assert.throws(() => readUploads([path.join(dir, 'net', 'x.txt')], [tmp]), /network share/);
});

test('uploads: the size limit holds on what was read, and a FIFO is refused without waiting', (t) => {
  const f = path.join(tmp, 'five.bin');
  fs.writeFileSync(f, Buffer.alloc(5 * 1024 * 1024));
  assert.throws(() => readUploads([f, f.replace('five', 'five2')], [tmp]), /not found|under 10 MB/);
  fs.writeFileSync(f.replace('five', 'five2'), Buffer.alloc(6 * 1024 * 1024));
  assert.throws(() => readUploads([f, f.replace('five', 'five2')], [tmp]), /under 10 MB/);
  if (IS_WIN) return;
  const fifo = path.join(tmp, 'pipe.txt');
  try { execFileSync('mkfifo', [fifo]); } catch { return t.skip('no mkfifo'); }
  assert.throws(() => readUploads([fifo], [tmp]), /Not a file/);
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

test('windows: the cif folder must be inside the user profile', () => {
  assert.equal(outsideProfile('C:\\Users\\Me\\AppData\\Local\\Temp\\cif', 'C:\\Users\\Me', true), false);
  assert.equal(outsideProfile('c:\\users\\me\\.claude-in-firefox', 'C:\\Users\\Me', true), false);
  assert.equal(outsideProfile('C:\\Temp\\cif', 'C:\\Users\\Me', true), true);
  assert.equal(outsideProfile('C:\\Users\\Mel\\cif', 'C:\\Users\\Me', true), true);
  assert.equal(outsideProfile('/tmp/cif', '/home/me', false), false, 'only Windows has the rule');
});

test('legacy shortcuts folder: removed when empty, kept when it holds files', async () => {
  const { removeLegacyShortcutsDir } = await import('../../host/install.js');
  const dir = fs.mkdtempSync(path.join(tmp, 'legacy-'));
  fs.mkdirSync(path.join(dir, 'shortcuts'));
  removeLegacyShortcutsDir(dir);
  assert.equal(fs.existsSync(path.join(dir, 'shortcuts')), false);
  fs.mkdirSync(path.join(dir, 'shortcuts'));
  fs.writeFileSync(path.join(dir, 'shortcuts', 'mine.md'), 'x');
  removeLegacyShortcutsDir(dir);
  assert.equal(fs.existsSync(path.join(dir, 'shortcuts', 'mine.md')), true);
});
