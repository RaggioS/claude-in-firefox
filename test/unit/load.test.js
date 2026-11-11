// When a page load counts as held by a dialog.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const CifLoad = vm.runInNewContext(`${fs.readFileSync(new URL('../../extension/load.js', import.meta.url), 'utf8')}; CifLoad`);

test('a load is held by a dialog only when Firefox marks the tab with attention', () => {
  const polls = (tabs) => tabs.reduce((hits, t) => CifLoad.next(hits, t), 0);
  const dialog = { status: 'loading', attention: true };
  // A slow page, however long it takes, never counts.
  assert.equal(CifLoad.stalled(polls(Array(500).fill({ status: 'loading' }))), false);
  assert.equal(CifLoad.stalled(polls(Array(500).fill({ status: 'loading', attention: false }))), false);
  // Neither does a tab that shows a dialog after its load ended, or a vanished tab.
  assert.equal(CifLoad.stalled(polls(Array(10).fill({ status: 'complete', attention: true }))), false);
  assert.equal(CifLoad.stalled(polls(Array(10).fill(null))), false);
  // A dialog that stays up is reported after NEED polls, not before.
  assert.equal(CifLoad.stalled(polls(Array(CifLoad.NEED - 1).fill(dialog))), false);
  assert.equal(CifLoad.stalled(polls(Array(CifLoad.NEED).fill(dialog))), true);
  // One that comes and goes (the hooks answering it) starts counting again.
  assert.equal(CifLoad.stalled(polls([dialog, dialog, { status: 'loading', attention: false }, dialog, dialog])), false);
  assert.equal(CifLoad.POLL_MS * CifLoad.NEED, 1500);
});
