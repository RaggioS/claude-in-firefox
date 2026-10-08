'use strict';
// MAIN world, injected into session tabs only (at commit, or on the first read_console_messages call).
// Buffers console output and uncaught errors for read_console_messages.
(() => {
  if (Object.prototype.hasOwnProperty.call(window, '__cifConsole')) return;
  const MAX = 1000;
  const buf = [];
  const fmt = (a) => {
    try {
      if (typeof a === 'string') return a;
      if (a instanceof Error) return `${a.name}: ${a.message}${a.stack ? '\n' + a.stack.trim().split('\n').map((l) => '    at ' + l).join('\n') : ''}`;
      return JSON.stringify(a) ?? String(a);
    } catch { return String(a); }
  };
  // Caller location from the stack ("fn@url:line:col" in Firefox), skipping this hook's own frame.
  const caller = () => {
    const line = (new Error().stack ?? '').split('\n')[2] ?? '';
    return line.slice(line.lastIndexOf('@') + 1);
  };
  const push = (level, args, source) => {
    buf.push({ t: Date.now(), level, source, text: args.map(fmt).join(' ').slice(0, 4000) });
    if (buf.length > MAX) buf.shift();
  };
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[level];
    console[level] = function (...args) { push(level, args, caller()); return orig.apply(this, args); };
  }
  addEventListener('error', (e) => push('exception', [e.error ?? e.message], e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : ''));
  addEventListener('unhandledrejection', (e) => push('exception', ['Uncaught (in promise)', e.reason], ''));
  Object.defineProperty(window, '__cifConsole', {
    configurable: true,
    value: { read: () => JSON.stringify(buf), clear: () => { buf.length = 0; } },
  });
})();
