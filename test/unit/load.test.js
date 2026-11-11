// When a page load counts as held by a dialog, and which document a script goes into.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const CifLoad = vm.runInNewContext(`${fs.readFileSync(new URL('../../extension/load.js', import.meta.url), 'utf8')}; CifLoad`);

test('a load is held by a dialog only when Firefox marks the tab with attention', () => {
  const polls = (tabs, armed = true) => tabs.reduce((hits, t) => CifLoad.next(hits, t, armed), 0);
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
  // The flag outlives its dialog (Firefox clears it when the tab is selected): a tab that had it before the
  // navigation never counts, whatever it shows.
  assert.equal(CifLoad.stalled(polls(Array(20).fill(dialog), false)), false);
  assert.equal(CifLoad.POLL_MS * CifLoad.NEED, 1500);
});

test('a guarded script goes into its document, an unguarded one into its frame', () => {
  assert.equal(JSON.stringify(CifLoad.target(7, 0, 'doc-1')), '{"tabId":7,"documentIds":["doc-1"]}');
  assert.equal(JSON.stringify(CifLoad.target(7, 3, null)), '{"tabId":7,"frameIds":[3]}');
  assert.equal('frameIds' in CifLoad.target(7, 3, 'doc-1'), false);
});
