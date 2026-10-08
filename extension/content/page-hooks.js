'use strict';
// Page hooks, kept in the extension's isolated world (no page-visible global the page could pre-define or
// read). The wrappers are exported into the page with exportFunction:
// - alert/confirm/prompt are answered only inside an action window that the agent opens (around an action,
//   or while navigate loads a page); at all other times the page's own dialogs work as usual;
// - fetch/XHR started during an action window, and short timers set as it starts, are counted, so the agent
//   can wait for them;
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
    if (!consoleOn) return; // after uninstall(), a wrapper the page kept in its own chain records nothing
    buf.push({ t: Date.now(), level, source, text: Array.prototype.map.call(args, (a) => fmt(a)).join(' ').slice(0, 4000) });
    if (buf.length > MAX) buf.shift();
  };
  // Caller of the page's console call ("fn@url:line:col"): first stack line outside this extension.
  const caller = () => {
    const line = String(new Error().stack ?? '').split('\n').find((l) => l && !l.includes('moz-extension://')) ?? '';
    return line.slice(line.lastIndexOf('@') + 1);
  };

  // Every replaced page function, so uninstall() can put the original back (only where ours is still there).
  const installed = [];
  const wrap = (obj, name, fn) => {
    const orig = obj[name];
    exportFunction(fn(orig), obj, { defineAs: name });
    // Read back through the same path uninstall() reads: the value exportFunction returns is another wrapper.
    installed.push({ obj, name, orig, mine: obj[name] });
  };

  const onError = (e) => push('exception', [e.error ?? e.message], e.filename ? `${e.filename}:${e.lineno}:${e.colno}` : '');
  const onRejection = (e) => push('exception', ['Uncaught (in promise)', e.reason], '');
  function enableConsole() {
    if (consoleOn) return;
    consoleOn = true;
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      wrap(page.console, level, (orig) => function (...args) { push(level, args, caller()); return Reflect.apply(orig, page.console, args); });
    }
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
  }

  const note = (type, message, answer) => {
    dialogs.push({ type, message: String(message ?? '').slice(0, 500), answer });
    if (dialogs.length > 20) dialogs.shift();
  };
  wrap(page, 'alert', (orig) => function alert(message) {
    if (!answering()) return Reflect.apply(orig, page, [message]);
    note('alert', message, 'closed');
  });
  wrap(page, 'confirm', (orig) => function confirm(message) {
    if (!answering()) return Reflect.apply(orig, page, [message]);
    const yes = policy.accept;
    policy.accept = false;
    note('confirm', message, yes ? 'accepted (OK)' : 'dismissed (Cancel)');
    return yes;
  });
  wrap(page, 'prompt', (orig) => function prompt(message, value) {
    if (!answering()) return Reflect.apply(orig, page, [message, value]);
    const answer = policy.accept ? String(policy.text ?? value ?? '') : null;
    policy.accept = false;
    note('prompt', message, answer == null ? 'dismissed (Cancel)' : `answered "${answer.slice(0, 200)}"`);
    return answer;
  });

  const track = () => {
    if (!answering()) return () => {};
    const entry = { t: Date.now() };
    requests.push(entry);
    let done = false;
    return () => { if (!done) { done = true; requests.splice(requests.indexOf(entry), 1); } };
  };
  wrap(page, 'fetch', (orig) => function fetch(...args) {
    const done = track();
    let p;
    try { p = Reflect.apply(orig, page, args); } catch (e) { done(); throw e; }
    p.then(exportFunction(done, page), exportFunction(done, page));
    return p;
  });
  wrap(page.XMLHttpRequest.prototype, 'send', (orig) => function send(...args) {
    const done = track();
    this.addEventListener('loadend', exportFunction(done, page), { once: true });
    try { return Reflect.apply(orig, this, args); } catch (e) { done(); throw e; }
  });

  // Short timers that the page sets as an action starts (debounce, delayed UI) count as in flight too: in a
  // background tab they fire a second late, and the action's report waits for them. The wrappers exist only
  // while an action runs (hookTimers from the agent's before, gone at close), so no page keeps them: after the
  // extension shuts down, they would make every timer call of the page throw.
  const timers = new Map(); // timer id -> done
  let timerHooks = null; // [name, original, ours] while an action runs
  let since = 0; // start of the current action
  const hookTimers = () => {
    since = Date.now();
    if (timerHooks) return;
    const orig = { setTimeout: page.setTimeout, clearTimeout: page.clearTimeout, clearInterval: page.clearInterval };
    const opts = { allowCrossOriginArguments: true }; // arguments are only passed on
    const clear = (name) => function (id) {
      timers.get(id)?.();
      timers.delete(id);
      return Reflect.apply(orig[name], page, [id]);
    };
    const own = {
      // Later timers (loops, polling) are not counted, so a busy page cannot hold every action at its cap.
      setTimeout(fn, ms, ...rest) {
        if (typeof fn !== 'function' || Number(ms) > 1000 || !answering() || Date.now() - since > 300) {
          return Reflect.apply(orig.setTimeout, page, [fn, ms, ...rest]);
        }
        const done = track();
        let id;
        const run = exportFunction((...args) => { timers.delete(id); done(); return Reflect.apply(fn, page, args); }, page, opts);
        id = Reflect.apply(orig.setTimeout, page, [run, ms, ...rest]);
        timers.set(id, done);
        return id;
      },
      clearTimeout: clear('clearTimeout'),
      clearInterval: clear('clearInterval'), // timeouts and intervals share their ids
    };
    timerHooks = Object.keys(own).map((name) => {
      exportFunction(own[name], page, { defineAs: name, ...opts });
      return [name, orig[name], page[name]];
    });
  };
  const unhookTimers = () => {
    for (const [name, orig, mine] of timerHooks ?? []) if (page[name] === mine) page[name] = orig;
    timerHooks = null;
    for (const done of timers.values()) done();
    timers.clear();
  };

  // The user's own click or key press: they are using this tab, so it stays theirs at session end. Listening
  // from here, installed at commit before page scripts, the page cannot stop the event before it is seen.
  const onInput = (e) => {
    if (!e.isTrusted) return;
    for (const t of ['pointerdown', 'keydown']) window.removeEventListener(t, onInput, true);
    browser.runtime.sendMessage({ type: 'seen' }).catch(() => {});
  };
  for (const t of ['pointerdown', 'keydown']) window.addEventListener(t, onInput, true);

  globalThis.__cifHooks = {
    enableConsole,
    consoleOn: () => consoleOn,
    readConsole: () => buf.slice(),
    clearConsole: () => { buf.length = 0; },
    open(accept, text, ms = 15000) { policy = { active: true, accept: Boolean(accept), text: text == null ? null : String(text), until: Date.now() + ms }; },
    close() { policy = { active: false, accept: false, text: null, until: 0 }; unhookTimers(); },
    hookTimers,
    inflight: (since) => requests.filter((r) => r.t >= since).length,
    takeDialogs: () => dialogs.splice(0),
    // Session over: the page gets its own functions back and nothing is captured any more.
    uninstall() {
      policy = { active: false, accept: false, text: null, until: 0 };
      unhookTimers();
      for (const t of ['pointerdown', 'keydown']) window.removeEventListener(t, onInput, true);
      consoleOn = false;
      for (const { obj, name, orig, mine } of installed) if (obj[name] === mine) obj[name] = orig;
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
      buf.length = 0;
      delete globalThis.__cifHooks;
    },
  };
}
