import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { TOOLS } from '../../host/tools.js';

const src = fs.readFileSync(new URL('../../extension/share.js', import.meta.url), 'utf8');
const { CifShare } = vm.runInNewContext(`${src}; ({ CifShare })`, { setTimeout, clearTimeout });
// Objects made inside the vm context have another Object prototype: compare them as JSON.
const same = (a, b) => assert.deepEqual(JSON.parse(JSON.stringify(a)), b);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const NONE = 'No tab was shared.';
const BLOCKED = "The user chose a tab on a site you can't use.";
const BUSY = `${NONE} Another Claude session is already asking the user for a tab, so a tab they share now goes there. Tell the user, and don't retry.`;
const tab = { id: 7, url: 'https://example.com/' };

function make(over = {}) {
  const log = [];
  const share = CifShare.create({
    eligible: async () => 'ok',
    grant: (sid, t) => log.push(`grant ${sid} ${t.id}`),
    changed: () => log.push('changed'),
    asked: () => log.push('asked'),
    askMs: 40, heldMs: 40, ...over,
  });
  return { share, log };
}

test('share: the user answers the open request', async () => {
  const { share, log } = make();
  const p = share.request('a', 'bank');
  same(share.state(), { ask: { sid: 'a', hint: 'bank' }, held: null });
  assert.equal(log.includes('asked'), true);
  same(await share.answer(tab, true), { tab });
  same(await p, { tab });
  assert.equal(log.includes('grant a 7'), true);
  assert.equal(share.state().ask, null);
});

test('share: one request at a time across sessions, a second answer does nothing', async () => {
  const { share, log } = make({ eligible: async () => { await sleep(10); return 'ok'; } });
  const p = share.request('a');
  same(await share.request('b'), { text: BUSY });
  same(await share.request('a'), { text: NONE });
  const first = share.answer(tab, true);
  assert.equal(await share.answer(tab, true), null); // already being answered
  same(await first, { tab });
  await p;
  assert.equal(log.filter((l) => l.startsWith('grant')).length, 1);
  assert.equal(await share.answer(tab, true), null); // no request open
});

test('share: Not now, timeout, cancel and reset all end with the plain answer', async () => {
  const { share } = make();
  let p = share.request('a');
  await share.answer(null, false);
  same(await p, { text: NONE });
  same(await share.request('a'), { text: NONE });
  assert.equal(share.state().ask, null);
  p = share.request('a');
  same(await p, { text: NONE });
  p = share.request('a');
  share.cancel('b'); // another session ends: nothing happens
  assert.notEqual(share.state().ask, null);
  share.cancel('a');
  same(await p, { text: NONE });
  p = share.request('a');
  share.reset();
  same(await p, { text: NONE });
});

test('share: a blocked site, a changed tab and a failed grant are not shared', async () => {
  for (const [verdict, text] of [['blocked', BLOCKED], ['refused', NONE]]) {
    const { share, log } = make({ eligible: async () => verdict });
    const p = share.request('a');
    await share.answer(tab, true);
    same(await p, { text });
    assert.equal(log.some((l) => l.startsWith('grant')), false);
    assert.equal(share.state().ask, null);
  }
  const { share } = make({ grant: () => { throw new Error('session ended'); } });
  const p = share.request('a');
  await share.answer(tab, true);
  same(await p, { text: NONE });
});

test('share: the toolbar menu answers a request or keeps an offer for the next one', async () => {
  const { share, log } = make();
  const p = share.request('a');
  assert.equal(await share.offer(tab), 'answered');
  same(await p, { tab });

  assert.equal(await share.offer(tab), 'held');
  assert.equal(share.state().held, 7);
  log.length = 0;
  same(await share.request('b'), { tab });
  assert.equal(log.includes('asked'), false);
  assert.equal(share.state().held, null);

  assert.equal(await share.offer(tab), 'held');
  share.release(8); // another tab: the offer stays
  assert.equal(share.state().held, 7);
  share.release(7);
  assert.equal(share.state().held, null);

  assert.equal(await share.offer(tab), 'held');
  await sleep(80);
  assert.equal(share.state().held, null); // the offer expired
});

test('share: an offer goes unasked only to a lone session, and nothing is shared once the request ended', async () => {
  let sessions = 2;
  const { share, log } = make({ solo: () => sessions === 1 });
  assert.equal(await share.offer(tab), 'held');
  const p = share.request('a'); // two sessions: the user is asked
  assert.equal(log.includes('asked'), true);
  share.reset(); // Stop: the offer is gone too
  same(await p, { text: NONE });
  assert.equal(share.state().held, null);

  sessions = 1;
  assert.equal(await share.offer(tab), 'held');
  same(await share.request('a'), { tab });

  const slow = make({ eligible: async () => { await sleep(20); return 'ok'; } });
  const q = slow.share.request('a');
  const answered = slow.share.answer(tab, true);
  slow.share.cancel('a'); // the session ends while the tab is being checked
  await answered;
  same(await q, { text: NONE });
  assert.equal(slow.log.some((l) => l.startsWith('grant')), false);
});

test('share: a refused tab is not offered', async () => {
  const { share } = make({ eligible: async () => 'blocked' });
  assert.equal(await share.offer(tab), 'refused');
  assert.equal(share.state().held, null);
});

test('tools: request_user_tab, result size and read-only hints', () => {
  const by = (n) => TOOLS.find((t) => t.name === n);
  const t = by('request_user_tab');
  assert.equal(t.description, "Ask the user to share a Firefox tab they already have open. Use only when they refer to their own tab or page. If none is shared, say so and don't ask again unless they ask.");
  assert.deepEqual(t.inputSchema.required, []);
  assert.equal(t.inputSchema.properties.hint.type, 'string');
  for (const n of ['read_page', 'get_page_text', 'javascript_tool']) {
    const size = by(n)._meta['anthropic/maxResultSizeChars'];
    assert.ok(size > 0 && size <= 500000, n);
  }
  assert.ok(by('javascript_tool')._meta['anthropic/maxResultSizeChars'] >= 60000);
  for (const n of ['read_page', 'get_page_text', 'find', 'list_downloads', 'list_connected_browsers']) {
    assert.equal(by(n).annotations.readOnlyHint, true, n);
    assert.equal(typeof by(n).annotations.title, 'string', n);
  }
  for (const tool of TOOLS) if (!tool.annotations?.readOnlyHint) assert.equal(tool.annotations?.readOnlyHint, undefined, tool.name);
});

test('manifest: menus permission, share.js loads before the background script', () => {
  const m = JSON.parse(fs.readFileSync(new URL('../../extension/manifest.json', import.meta.url), 'utf8'));
  assert.ok(m.permissions.includes('menus'));
  const scripts = m.background.scripts;
  assert.ok(scripts.indexOf('share.js') >= 0 && scripts.indexOf('share.js') < scripts.indexOf('background.js'));
});
