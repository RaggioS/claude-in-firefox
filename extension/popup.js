'use strict';
// Toolbar popup: status, live sessions, the action timeline (newest first) and Pause/Resume/Stop for all sessions.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: text } : {});
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function send(cmd, tab, askId) {
  render(await browser.runtime.sendMessage({ type: 'popup', cmd, tab, askId }));
}

// Claude asked for one of the user's tabs (request_user_tab): the tab in front is the one to share. Only this
// page can answer, with a click on a button of its own. The popup can open by itself, over what the user is doing:
// "Share tab" waits a moment after the question appears or the tab changes, so a stray click never shares a tab.
let target = null;
let askId = null;
let shown = null; // the question on screen: the request and the tab it is about
let armed = null; // the question whose button may be used
function renderAsk(ask) {
  $('ask').hidden = !ask;
  target = ask?.tab ?? null;
  askId = ask?.id ?? null;
  const key = ask && `${ask.id} ${target?.id} ${target?.url}`;
  if (key !== shown) {
    shown = key;
    armed = null;
    if (key) setTimeout(() => { if (shown === key) { armed = key; $('share').disabled = !canShare(target); } }, 800);
  }
  if (!ask) return;
  const { tab, hint } = ask;
  const refused = !tab || tab.verdict === 'refused';
  // The site comes first and alone: the page title is the page's own text and can claim anything.
  $('ask-project').textContent = `Asked by ${ask.project}`;
  $('ask-host').textContent = !tab ? 'There is no tab to share.' : refused ? 'This tab can’t be shared with Claude. Try another tab.'
    : `${tab.host}${tab.verdict === 'blocked' ? ' (a site Claude can’t use)' : ''}`;
  $('ask-page').textContent = refused ? '' : tab.title;
  $('ask-page').hidden = refused || !tab.title;
  $('ask-hint').textContent = hint ? `Claude is looking for: “${hint}”` : '';
  $('ask-hint').hidden = !hint;
  $('share').disabled = armed !== key || !canShare(tab);
}
const canShare = (tab) => tab?.verdict === 'ok' || tab?.verdict === 'blocked';

// Pause and Stop hold every session, also later ones, until Resume.
function render({ hold, sessions, audit, connected, ask }) {
  renderAsk(ask);
  const active = sessions.length > 0;
  const state = hold === 'stopped' ? 'stopped' : hold === 'paused' ? 'paused' : !connected ? 'offline' : active ? 'working' : 'idle';
  const [title, detail] = {
    stopped: ['Stopped', 'Claude cannot use Firefox until you press Resume.'],
    paused: ['Paused', 'Claude waits until you press Resume.'],
    offline: ['Waiting for the host', 'Firefox is starting the native host. If this stays, run "cif doctor" from the plugin folder.'],
    working: ['Working', `${plural(sessions.length, 'active session')}`],
    idle: ['Connected', 'No active session.'],
  }[state];
  $('head').dataset.state = state;
  $('status').textContent = title;
  $('detail').textContent = detail;
  $('pause').textContent = hold ? 'Resume' : 'Pause';
  $('pause').disabled = !hold && !active;
  $('stop').disabled = hold === 'stopped';
  $('sessions').replaceChildren(...(active ? sessions.map((s) => {
    const box = el('div', 'session');
    box.append(el('div', '', `${hold === 'paused' ? '⏸ ' : ''}${s.recording ? `● recording ${s.recording} · ` : ''}${plural(s.tabs.length, 'tab')}`));
    for (const t of s.tabs) box.append(el('small', '', `${t.title} — ${t.host}${t.shared ? ' (shared by you)' : ''}`));
    return box;
  }) : [el('div', 'empty', 'No active session.')]));
  $('audit').replaceChildren(...(audit.length ? audit.map((a) => {
    const li = el('li');
    li.append(el('time', '', new Date(a.t).toTimeString().slice(0, 8)));
    const what = el('span', a.outcome === 'ok' ? '' : 'bad', `${a.summary || [a.tool, a.action].filter(Boolean).join(' · ')}${a.host ? ` — ${a.host}` : ''}${a.outcome === 'ok' ? '' : ` (${a.outcome})`}`);
    li.append(what);
    return li;
  }) : [el('li', 'empty', 'Nothing yet.')]));
}

$('pause').addEventListener('click', () => send($('pause').textContent === 'Pause' ? 'pause' : 'resume'));
$('stop').addEventListener('click', () => send('stop'));
$('share').addEventListener('click', () => target && send('share', { id: target.id, url: target.url }, askId));
$('decline').addEventListener('click', () => send('decline', null, askId));
send('state');
setInterval(() => send('state'), 1500);
