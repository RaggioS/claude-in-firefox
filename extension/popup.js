'use strict';
// Toolbar popup: live sessions, the action timeline (newest first) and Pause/Resume/Stop for all sessions.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text != null ? { textContent: text } : {});

async function send(cmd) {
  render(await browser.runtime.sendMessage({ type: 'popup', cmd }));
}

function render({ sessions, audit }) {
  const active = sessions.length > 0;
  const paused = active && sessions.every((s) => s.paused);
  $('dot').classList.toggle('on', active && !paused);
  $('status').textContent = !active ? 'Idle' : paused ? 'Paused' : `Working — ${sessions.length} session${sessions.length > 1 ? 's' : ''}`;
  $('pause').textContent = paused ? 'Resume' : 'Pause';
  $('pause').disabled = !active;
  $('stop').disabled = !active;
  $('sessions').replaceChildren(...(active ? sessions.map((s) => {
    const box = el('div', 'session');
    box.append(el('div', '', `${s.paused ? '⏸ ' : ''}${s.recording ? `● recording ${s.recording} · ` : ''}${s.tabs.length} tab${s.tabs.length === 1 ? '' : 's'}`));
    for (const t of s.tabs) box.append(el('small', '', `${t.title} — ${t.host}`), el('br'));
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
