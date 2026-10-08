'use strict';
// Page hooks, kept in the extension's isolated world (no page-visible global the page could pre-define or
// read). The wrappers are exported into the page with exportFunction:
// - alert/confirm/prompt are answered only inside an action window that the agent opens (around an action,
//   or while navigate loads a page); at all other times the page's own dialogs work as usual;
// - fetch/XHR started during an action window are counted, so the agent can wait for them;
// - console capture is switched on by the first read_console_messages call of a tab, like Chrome.
// Installed in the top frame of session tabs at each commit, and in the frame of each action.
// Page functions are always called through Reflect.apply of this world: the page's own apply could not
// read this world's argument arrays.
if (!globalThis.__cifHooks) {
  const page = window.wrappedJSObject;
  const MAX = 1000;
  const buf = [];
  const dialogs = [];
  const requests = []; // fetch/XHR started in an action window and still in flight
  // Answering is on only between open() and close() (and at most `until`); an accept is used once.
  let policy = { active: false, accept: false, text: null, until: 0 };
  let consoleOn = false;

  const answering = () => policy.active && Date.now() < policy.until;

  // Bounded formatting of page values seen through Xrays: page getters and toJSON never run.
  const fmt = (a, depth = 0) => {
    try {
      if (typeof a === 'string') return depth ? JSON.stringify(a.slice(0, 200)) : a;
      if (a === null || (typeof a !== 'object' && typeof a !== 'function')) return String(a);
      if (typeof a === 'function') return 'ƒ()';
      if (typeof a.message === 'string' && typeof a.stack === 'string') {
        return `${a.name}: ${a.message}${a.stack ? '\n' + String(a.stack).trim().split('\n').slice(0, 10).map((l) => '    at ' + l).join('\n') : ''}`;
      }
      if (typeof a.nodeName === 'string') return `<${a.nodeName.toLowerCase()}>`;
      if (Array.isArray(a)) return depth >= 2 ? `Array(${a.length})` : `[${Array.prototype.slice.call(a, 0, 20).map((v) => fmt(v, depth + 1)).join(', ')}${a.length > 20 ? ', …' : ''}]`;
      if (depth >= 2) return '{…}';
      const keys = Object.keys(a);
      return `{${keys.slice(0, 20).map((k) => {
        const d = Object.getOwnPropertyDescriptor(a, k);
        return `${k}: ${d && 'value' in d ? fmt(d.value, depth + 1) : '(getter)'}`;
      }).join(', ')}${keys.length > 20 ? ', …' : ''}}`;
    } catch { return '[unprintable]'; }
  };
  const push = (level, args, source) => {
    buf.push({ t: Date.now(), level, source, text: Array.prototype.map.call(args, (a) => fmt(a)).join(' ').slice(0, 4000) });
    if (buf.length > MAX) buf.shift();
  };
  // Caller of the page's console call ("fn@url:line:col"): first stack line outside this extension.
  const caller = () => {
    const line = String(new Error().stack ?? '').split('\n').find((l) => l && !l.includes('moz-extension://')) ?? '';
    return line.slice(line.lastIndexOf('@') + 1);
  };

  function enableConsole() {
    if (consoleOn) return;
    consoleOn = true;
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const orig = page.console[level];
      exportFunction(function (...args) { push(level, args, caller()); return Reflect.apply(orig, page.console, args); }, page.console, { defineAs: level });
    }
    window.addEventListener('error', (e) => push('exception', [e.error ?? e.message], e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : ''));
    window.addEventListener('unhandledrejection', (e) => push('exception', ['Uncaught (in promise)', e.reason], ''));
  }

  const note = (type, message, answer) => {
    dialogs.push({ type, message: String(message ?? '').slice(0, 500), answer });
    if (dialogs.length > 20) dialogs.shift();
  };
  const orig = { alert: page.alert, confirm: page.confirm, prompt: page.prompt };
  exportFunction(function alert(message) {
    if (!answering()) return Reflect.apply(orig.alert, page, [message]);
    note('alert', message, 'closed');
  }, page, { defineAs: 'alert' });
  exportFunction(function confirm(message) {
    if (!answering()) return Reflect.apply(orig.confirm, page, [message]);
    const yes = policy.accept;
    policy.accept = false;
    note('confirm', message, yes ? 'accepted (OK)' : 'dismissed (Cancel)');
    return yes;
  }, page, { defineAs: 'confirm' });
  exportFunction(function prompt(message, value) {
    if (!answering()) return Reflect.apply(orig.prompt, page, [message, value]);
    const answer = policy.accept ? String(policy.text ?? value ?? '') : null;
    policy.accept = false;
    note('prompt', message, answer == null ? 'dismissed (Cancel)' : `answered "${answer.slice(0, 200)}"`);
    return answer;
  }, page, { defineAs: 'prompt' });

  const track = () => {
    if (!answering()) return () => {};
    const entry = { t: Date.now() };
    requests.push(entry);
    let done = false;
    return () => { if (!done) { done = true; requests.splice(requests.indexOf(entry), 1); } };
  };
  const origFetch = page.fetch;
  exportFunction(function fetch(...args) {
    const done = track();
    let p;
    try { p = Reflect.apply(origFetch, page, args); } catch (e) { done(); throw e; }
    p.then(exportFunction(done, page), exportFunction(done, page));
    return p;
  }, page, { defineAs: 'fetch' });
  const proto = page.XMLHttpRequest.prototype;
  const origSend = proto.send;
  exportFunction(function send(...args) {
    const done = track();
    this.addEventListener('loadend', exportFunction(done, page), { once: true });
    try { return Reflect.apply(origSend, this, args); } catch (e) { done(); throw e; }
  }, proto, { defineAs: 'send' });

  globalThis.__cifHooks = {
    enableConsole,
    consoleOn: () => consoleOn,
    readConsole: () => buf.slice(),
    clearConsole: () => { buf.length = 0; },
    open(accept, text, ms = 15000) { policy = { active: true, accept: Boolean(accept), text: text == null ? null : String(text), until: Date.now() + ms }; },
    close() { policy = { active: false, accept: false, text: null, until: 0 }; },
    inflight: (since) => requests.filter((r) => r.t >= since).length,
    takeDialogs: () => dialogs.splice(0),
  };
}
