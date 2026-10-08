import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readUploads, uploadRoots } from '../../host/files.js';
import { listShortcuts } from '../../host/shortcuts.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cif-files-')));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('uploads: only shared folders, never hidden or credential files', () => {
  const ok = path.join(tmp, 'a.pdf');
  fs.writeFileSync(ok, 'pdf');
  fs.mkdirSync(path.join(tmp, '.ssh'));
  fs.writeFileSync(path.join(tmp, '.ssh', 'config'), 'x');
  fs.writeFileSync(path.join(tmp, 'server.pem'), 'x');
  fs.symlinkSync('/etc/hosts', path.join(tmp, 'link.txt'));
  const roots = [tmp];
  assert.deepEqual(readUploads([ok], roots).map((f) => [f.name, f.type, f.data.toString()]), [['a.pdf', 'application/pdf', 'pdf']]);
  for (const bad of [path.join(tmp, '.ssh', 'config'), path.join(tmp, 'server.pem'), path.join(tmp, 'link.txt'), '/etc/hosts']) {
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

test('shortcuts: front matter description and prompt', () => {
  fs.writeFileSync(path.join(tmp, 'sum.md'), '---\ndescription: Summarize\n---\nDo it.\n');
  fs.writeFileSync(path.join(tmp, 'bad name.md'), 'x');
  assert.deepEqual(listShortcuts(tmp), [{ id: 'sum', command: 'sum', description: 'Summarize', prompt: 'Do it.', isWorkflow: false }]);
});
