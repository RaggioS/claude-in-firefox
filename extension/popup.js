'use strict';
// Toolbar popup: status, live sessions, the action timeline (newest first) and Pause/Resume/Stop for all sessions.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: text } : {});
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function send(cmd) {
  render(await browser.runtime.sendMessage({ type: 'popup', cmd }));
}

// Pause and Stop hold every session, also later ones, until Resume.
function render({ hold, sessions, audit, connected }) {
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
    for (const t of s.tabs) box.append(el('small', '', `${t.title} — ${t.host}`));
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
send('state');
setInterval(() => send('state'), 1500);
