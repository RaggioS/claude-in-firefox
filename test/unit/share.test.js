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
const askId = (share) => share.state().ask.id;
const grants = (log) => log.filter((l) => l.startsWith('grant')).length;

test('share: the user answers the open request', async () => {
  const { share, log } = make();
  const p = share.request('a', 'bank', 'a:1');
  same(share.state(), { ask: { id: 1, sid: 'a', hint: 'bank' }, held: null });
  assert.equal(log.includes('asked'), true);
  same(await share.answer(1, tab, true), { tab });
  same(await p, { tab });
  assert.equal(log.includes('grant a 7'), true);
  assert.equal(share.state().ask, null);
});

test('share: an answer carries the request it was given for', async () => {
  const { share, log } = make();
  const a = share.request('a');
  const first = askId(share);
  await share.answer(first, null, false); // Not now
  same(await a, { text: NONE });
  const b = share.request('b'); // another session asks right after
  assert.notEqual(askId(share), first);
  assert.equal(await share.answer(first, tab, true), null); // the click was for the first request
  assert.equal(await share.answer(first, null, false), null);
  assert.notEqual(share.state().ask, null);
  assert.equal(grants(log), 0);
  same(await share.answer(askId(share), tab, true), { tab });
  same(await b, { tab });
});

test('share: one request at a time across sessions, a second answer does nothing', async () => {
  const { share, log } = make({ eligible: async () => { await sleep(10); return 'ok'; } });
  const p = share.request('a');
  same(await share.request('b'), { text: BUSY });
  same(await share.request('a'), { text: NONE });
  const id = askId(share);
  const first = share.answer(id, tab, true);
  assert.equal(await share.answer(id, tab, true), null); // already being answered
  same(await first, { tab });
  await p;
  assert.equal(grants(log), 1);
  assert.equal(await share.answer(id, tab, true), null); // no request open
});

test('share: Not now, timeout, cancel by session or by call, and reset all end with the plain answer', async () => {
  const { share } = make();
  let p = share.request('a');
  await share.answer(askId(share), null, false);
  same(await p, { text: NONE });
  p = share.request('a');
  same(await p, { text: NONE }); // timeout
  p = share.request('a');
  share.cancel('b'); // another session ends: nothing happens
  assert.notEqual(share.state().ask, null);
  share.cancel('a');
  same(await p, { text: NONE });
  p = share.request('a', undefined, 'a:7');
  share.cancelKey('a:8'); // another call of the same session: nothing happens
  assert.notEqual(share.state().ask, null);
  share.cancelKey('a:7');
  same(await p, { text: NONE });
  p = share.request('a');
  share.reset();
  same(await p, { text: NONE });
});

test('share: a call that is refused at once never cancels the request that is waiting', async () => {
  const { share } = make();
  const waiting = share.request('a', undefined, 'a:1');
  same(await share.request('b', undefined, 'b:1'), { text: BUSY });
  share.cancelKey('b:1');
  assert.notEqual(share.state().ask, null);
  share.cancelKey('a:1');
  same(await waiting, { text: NONE });
});

test('share: a blocked site ends the request, a tab that cannot be shared leaves it open', async () => {
  let verdict = 'blocked';
  const { share, log } = make({ eligible: async () => verdict });
  let p = share.request('a');
  same(await share.answer(askId(share), tab, true), { text: BLOCKED });
  same(await p, { text: BLOCKED });
  assert.equal(grants(log), 0);

  verdict = 'refused';
  p = share.request('a');
  assert.equal(await share.answer(askId(share), tab, true), null); // the popup shows why; the user picks another tab
  assert.notEqual(share.state().ask, null);
  verdict = 'ok';
  same(await share.answer(askId(share), tab, true), { tab });
  same(await p, { tab });

  const failing = make({ grant: () => { throw new Error('session ended'); } });
  p = failing.share.request('a');
  await failing.share.answer(askId(failing.share), tab, true);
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
  same(await share.request('b'), { tab, offered: true });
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

test('share: a tab the menu cannot offer leaves an open request open', async () => {
  let verdict = 'refused';
  const { share } = make({ eligible: async () => verdict });
  const p = share.request('a');
  assert.equal(await share.offer(tab), 'refused');
  assert.notEqual(share.state().ask, null);
  verdict = 'ok';
  assert.equal(await share.offer(tab), 'answered');
  same(await p, { tab });
});

test('share: an offer goes unasked only to a lone session that was there, and nothing is shared once the request ended', async () => {
  let live = ['a', 'b'];
  const { share, log } = make({ solo: () => live.length === 1, sessions: () => live });
  assert.equal(await share.offer(tab), 'held');
  const p = share.request('a'); // two sessions: the user is asked
  assert.equal(log.includes('asked'), true);
  share.reset(); // Stop: the offer is gone too
  same(await p, { text: NONE });
  assert.equal(share.state().held, null);

  live = ['a'];
  assert.equal(await share.offer(tab), 'held');
  same(await share.request('a'), { tab, offered: true });

  const slow = make({ eligible: async () => { await sleep(20); return 'ok'; } });
  const q = slow.share.request('a');
  const answered = slow.share.answer(askId(slow.share), tab, true);
  slow.share.cancel('a'); // the session ends while the tab is being checked
  await answered;
  same(await q, { text: NONE });
  assert.equal(grants(slow.log), 0);
});

test('share: an offer that no longer qualifies opens a normal request', async () => {
  let verdict = 'ok';
  const { share, log } = make({ eligible: async () => verdict });
  assert.equal(await share.offer(tab), 'held');
  verdict = 'refused'; // the user went elsewhere in that tab
  const p = share.request('a');
  await sleep(5);
  assert.equal(log.includes('asked'), true);
  assert.notEqual(share.state().ask, null);
  verdict = 'ok';
  await share.answer(askId(share), tab, true);
  same(await p, { tab });
});

test('share: an offer ends with the session, and a session that connects later does not inherit it', async () => {
  let live = ['a'];
  const { share, log } = make({ sessions: () => live, heldMs: 1000 });
  assert.equal(await share.offer(tab), 'held');
  share.dropHeld(); // a session ended
  assert.equal(share.state().held, null);

  assert.equal(await share.offer(tab), 'held');
  share.started('b'); // another session connects: the offer was not meant for it
  assert.equal(share.state().held, null);
  same(await Promise.race([share.request('b'), sleep(20).then(() => 'asked')]), 'asked');
  assert.equal(log.includes('asked'), true);
  share.reset();

  live = [];
  assert.equal(await share.offer(tab), 'held'); // no session yet: the first one to connect takes it
  share.started('c');
  assert.equal(share.state().held, 7);
  share.started('d');
  assert.equal(share.state().held, null);
});

test('share: a request whose time ran out while its answer was being checked still ends', async () => {
  let verdict = 'refused';
  const { share } = make({ eligible: async () => { await sleep(60); return verdict; }, askMs: 20 });
  const p = share.request('a');
  assert.equal(await share.answer(askId(share), tab, true), null); // the timer fired while the tab was checked
  same(await p, { text: NONE });
  assert.equal(share.state().ask, null);
});

test('share: a tab given from an offer without a question says so', async () => {
  const { share } = make();
  assert.equal(await share.offer(tab), 'held');
  same(await share.request('a'), { tab, offered: true });
  const p = share.request('a');
  same(await share.answer(askId(share), tab, true), { tab }); // an answered question is not "offered"
  same(await p, { tab });
});

test('share: a refused tab is not offered', async () => {
  const { share } = make({ eligible: async () => 'blocked' });
  assert.equal(await share.offer(tab), 'refused');
  assert.equal(share.state().held, null);
});

test('tools: request_user_tab and result size, no read-only hints', () => {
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
  // Claude Code would run readOnlyHint tools in parallel, but the extension queues a session's calls and the time limit
  // of each starts on arrival: queued reads could time out.
  for (const tool of TOOLS) assert.equal(tool.annotations, undefined, tool.name);
});

test('manifest: menus permission, share.js loads before the background script', () => {
  const m = JSON.parse(fs.readFileSync(new URL('../../extension/manifest.json', import.meta.url), 'utf8'));
  assert.ok(m.permissions.includes('menus'));
  const scripts = m.background.scripts;
  assert.ok(scripts.indexOf('share.js') >= 0 && scripts.indexOf('share.js') < scripts.indexOf('background.js'));
});
