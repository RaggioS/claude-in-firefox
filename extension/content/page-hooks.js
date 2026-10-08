'use strict';
// MAIN world, injected into every new document of a session tab (and again before page actions). Answers
// alert/confirm/prompt so a dialog never blocks the page: dismissed by default, accepted only when the
// agent asked for it on that action. Console capture is switched on per tab by the first read_console_messages call (like Chrome),
// and from then on at every new document of that tab.
(() => {
  if (Object.prototype.hasOwnProperty.call(window, '__cifHooks')) return;
  const MAX = 1000;
  const buf = [];
  const dialogs = [];
  let policy = { accept: false, text: null };
  let consoleOn = false;

  // Bounded formatting: never calls toJSON or getters, at most 2 levels and 20 keys deep.
  const fmt = (a, depth = 0) => {
    try {
      if (typeof a === 'string') return depth ? JSON.stringify(a.slice(0, 200)) : a;
      if (a === null || (typeof a !== 'object' && typeof a !== 'function')) return String(a);
      if (typeof a === 'function') return `ƒ ${a.name || 'anonymous'}()`;
      if (a instanceof Error) return `${a.name}: ${a.message}${a.stack ? '\n' + String(a.stack).trim().split('\n').slice(0, 10).map((l) => '    at ' + l).join('\n') : ''}`;
      if (a instanceof Node) return `<${a.nodeName.toLowerCase()}>`;
      if (Array.isArray(a)) return depth >= 2 ? `Array(${a.length})` : `[${a.slice(0, 20).map((v) => fmt(v, depth + 1)).join(', ')}${a.length > 20 ? ', …' : ''}]`;
      if (depth >= 2) return '{…}';
      const d = Object.getOwnPropertyDescriptors(a);
      const keys = Object.keys(d).filter((k) => d[k].enumerable);
      return `{${keys.slice(0, 20).map((k) => `${k}: ${'value' in d[k] ? fmt(d[k].value, depth + 1) : '(getter)'}`).join(', ')}${keys.length > 20 ? ', …' : ''}}`;
    } catch { return '[unprintable]'; }
  };
  // Caller location from the stack ("fn@url:line:col" in Firefox), skipping this hook's own frame.
  const caller = () => {
    const line = (new Error().stack ?? '').split('\n')[2] ?? '';
    return line.slice(line.lastIndexOf('@') + 1);
  };
  const push = (level, args, source) => {
    buf.push({ t: Date.now(), level, source, text: args.map((a) => fmt(a)).join(' ').slice(0, 4000) });
    if (buf.length > MAX) buf.shift();
  };
  const enableConsole = () => {
    if (consoleOn) return;
    consoleOn = true;
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const orig = console[level];
      console[level] = function (...args) { push(level, args, caller()); return orig.apply(this, args); };
    }
    addEventListener('error', (e) => push('exception', [e.error ?? e.message], e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : ''));
    addEventListener('unhandledrejection', (e) => push('exception', ['Uncaught (in promise)', e.reason], ''));
  };

  // fetch/XHR still in flight, so the agent can wait for requests an action started (webRequest events
  // reach the background too late to be sure).
  let inflight = 0;
  const done = () => { inflight = Math.max(0, inflight - 1); };
  const origFetch = window.fetch;
  window.fetch = function fetch(...args) {
    inflight++;
    let p;
    try { p = origFetch.apply(this, args); } catch (e) { done(); throw e; }
    p.then(done, done);
    return p;
  };
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function send(...args) {
    inflight++;
    this.addEventListener('loadend', done, { once: true });
    try { return origSend.apply(this, args); } catch (e) { done(); throw e; }
  };

  const note = (type, message, answer) => {
    dialogs.push({ type, message: String(message ?? '').slice(0, 500), answer });
    if (dialogs.length > 20) dialogs.shift();
  };
  window.alert = function alert(message) { note('alert', message, 'closed'); };
  window.confirm = function confirm(message) {
    note('confirm', message, policy.accept ? 'accepted (OK)' : 'dismissed (Cancel)');
    return policy.accept;
  };
  window.prompt = function prompt(message, value) {
    const answer = policy.accept ? String(policy.text ?? value ?? '') : null;
    note('prompt', message, answer == null ? 'dismissed (Cancel)' : `answered "${answer.slice(0, 200)}"`);
    return answer;
  };

  // Not configurable: the page cannot swap the hooks for its own after they are installed.
  Object.defineProperty(window, '__cifHooks', {
    configurable: false,
    writable: false,
    value: Object.freeze({
      enableConsole,
      consoleOn: () => consoleOn,
      inflight: () => inflight,
      readConsole: () => JSON.stringify(buf),
      clearConsole: () => { buf.length = 0; },
      setDialogPolicy: (accept, text) => { policy = { accept: Boolean(accept), text: text == null ? null : String(text) }; },
      takeDialogs: () => JSON.stringify(dialogs.splice(0)),
    }),
  });
})();
