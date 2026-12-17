'use strict';
// Page-side agent (isolated world). Injected on demand, never registered: idle tabs carry no extension code.
// Dispatches to its own ops and to the a11y/input modules when those were injected alongside.
if (!globalThis.__cifAgent) {
  const JS_MAX = 60000; // javascript_tool output kept inline (Claude Code keeps up to 60,000 characters)
  const cap = (s) => (s.length > JS_MAX ? `${s.slice(0, JS_MAX)}\n[OUTPUT TRUNCATED: Exceeded ${JS_MAX} character limit]` : s);
  function serialize(v) {
    if (v === undefined) return 'undefined';
    if (v === null || typeof v !== 'object') return typeof v === 'string' ? v : String(v);
    if (typeof v.nodeType === 'number') return (v.outerHTML ?? v.textContent ?? String(v));
    try {
      const json = window.wrappedJSObject.JSON.stringify(v, null, 2);
      if (json !== undefined) return json;
    } catch {}
    return String(v);
  }

  const errorText = (e) => {
    try { return `${e.name}: ${e.message}${e.stack ? '\n' + String(e.stack).split('\n').slice(0, 5).map((l) => '    at ' + l).join('\n') : ''}`; }
    catch { return String(e); }
  };

  // Awaits a page-world thenable: callbacks handed to page code must be exported into the page.
  function settle(v) {
    if (!v || typeof v.then !== 'function') return Promise.resolve(v);
    return new Promise((resolve, reject) => v.then(exportFunction(resolve, window), exportFunction(reject, window)));
  }

  // Claude in Chrome refuses javascript_tool while a saved password may sit in the page, because the script could
  // read it. Firefox cannot tell a filled password from a typed one, so any password field holding a value counts
  // (type password, or marked as one by autocomplete, which covers a show-password toggle). Searched where the
  // script can reach: this document, its shadow roots and same-origin frames.
  const PASSWORD_REFUSED = "Security check failed: a saved password may have been filled into this tab, so Claude's script did not run. Use a different tab, on a different site, or the person using this browser can finish here.";
  const PASSWORD_FIELD = 'input[type="password" i], input[autocomplete~="current-password" i], input[autocomplete~="new-password" i]';
  // Shadow trees are finite and all searched; only the depth of nested documents is limited.
  function holdsPassword(root, frames = 0) {
    for (const f of root.querySelectorAll(PASSWORD_FIELD)) if (f.value) return true;
    for (const el of root.querySelectorAll('*')) {
      const shadow = el.openOrClosedShadowRoot;
      if (shadow && holdsPassword(shadow, frames)) return true;
      if (frames >= 5 || !/^(IFRAME|FRAME|OBJECT|EMBED)$/.test(el.tagName)) continue;
      let doc = null;
      try { doc = el.contentDocument; } catch {}
      if (doc && holdsPassword(doc, frames + 1)) return true;
    }
    return false;
  }

  const ops = {
    href: () => location.href,

    viewport: () => ({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio, sx: scrollX, sy: scrollY }),

    // Frame ids of this document's child frames: all that can be found (shadow roots included, closed ones
    // too) and those that intersect the viewport. The caller treats a frame it cannot find as visible.
    visibleFrames() {
      const all = [];
      const visible = [];
      const scan = (root) => {
        for (const el of root.querySelectorAll('*')) {
          const shadow = el.openOrClosedShadowRoot;
          if (shadow) scan(shadow);
          if (!/^(IFRAME|FRAME|OBJECT|EMBED)$/.test(el.tagName)) continue;
          let id = -1;
          try { id = browser.runtime.getFrameId(el); } catch {}
          if (id < 0) continue;
          all.push(id);
          const b = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          if (!b.width || !b.height || b.bottom <= 0 || b.right <= 0 || b.top >= innerHeight || b.left >= innerWidth) continue;
          if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
          visible.push(id);
        }
      };
      scan(document);
      return { all, visible };
    },

    // Same shape as Claude in Chrome: main content element's rendered text; all of <body> when that has almost
    // no text (fellBack).
    pageText() {
      let el = document.querySelector('main, [role="main"]') ?? (document.querySelectorAll('article').length === 1 ? document.querySelector('article') : null) ?? document.body;
      const clean = (e) => (e?.innerText ?? '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      let text = clean(el);
      let fellBack = false;
      if (text.length < 10 && el !== document.body && document.body) { fellBack = true; el = document.body; text = clean(el); }
      return { title: document.title, url: location.href, source: `<${(el?.tagName ?? 'body').toLowerCase()}>`, fellBack, text };
    },

    // window.eval (the Xray, not the page's own possibly overridden eval) runs the code in the page's
    // world, so page variables are visible. Never falls back to the isolated world: code there could
    // reach extension APIs (storage, runtime) and switch off the deny-list.
    async evaluate(code) {
      try { window.eval('0'); }
      catch { return { error: "JavaScript execution error: this page's Content Security Policy blocks JavaScript evaluation. Use read_page, find, get_page_text or computer instead." }; }
      if (holdsPassword(document)) return { error: PASSWORD_REFUSED };
      try {
        const value = cap(serialize(await settle(window.eval(code))));
        // Best effort: a script that makes the page fill in a saved password (a login frame) has its result withheld,
        // but it can still empty the field or send the value away first. Only the check before the run protects.
        return holdsPassword(document) ? { error: PASSWORD_REFUSED } : { value };
      }
      catch (e) { return { error: `JavaScript execution error: ${errorText(e)}` }; }
    },

    // Console buffer of the page hooks (content/page-hooks.js); null until capture is switched on.
    console(clear) {
      const h = globalThis.__cifHooks;
      if (!h?.consoleOn()) return null;
      const list = h.readConsole();
      if (clear) h.clearConsole();
      return list.map((m) => ({ ...m, source: m.source.slice(0, 300) }));
    },

    // Offset of a child frame's viewport inside this frame's viewport (for the visible cursor).
    frameOffset(childId) {
      for (const f of document.querySelectorAll('iframe, frame')) {
        let id = -1;
        try { id = browser.runtime.getFrameId(f); } catch {}
        if (id !== childId) continue;
        const b = f.getBoundingClientRect();
        return { x: b.left + f.clientLeft, y: b.top + f.clientTop };
      }
      return null;
    },

    // Before an action: how to answer a page dialog it may open, and start watching the DOM.
    before(accept, text) {
      globalThis.__cifHooks?.open(accept, text);
      globalThis.__cifHooks?.hookTimers();
      watch.observer?.disconnect();
      watch.added = new Set();
      watch.t0 = Date.now();
      watch.last = performance.now();
      // Added nodes only: attribute and text churn (animations, clocks) would keep every wait at its cap.
      watch.observer = new MutationObserver((records) => {
        for (const r of records) for (const n of r.addedNodes) {
          if (n.nodeType !== Node.ELEMENT_NODE || n.hasAttribute('data-cif-ignore')) continue;
          watch.added.add(n);
          watch.last = performance.now();
        }
      });
      watch.observer.observe(document.documentElement, { childList: true, subtree: true });
      return true;
    },

    // Ends an action window without a report (the action failed).
    reset() {
      globalThis.__cifHooks?.close();
      watch.observer?.disconnect();
      watch.observer = null;
      watch.added = null;
      return true;
    },

    // While an action settles: did the DOM change in the last quietMs, or is a page request still running?
    // The background polls this: page timers of a background tab fire at most once a second.
    busy(quietMs) {
      return !!watch.observer && (performance.now() - watch.last < quietMs || (globalThis.__cifHooks?.inflight(watch.t0) ?? 0) > 0);
    },

    // After an action has settled: report what appeared (controls, dialogs, toasts), how page dialogs were
    // answered, and pages that need the user.
    after() {
      watch.observer?.disconnect();
      watch.observer = null;
      const h = globalThis.__cifHooks;
      h?.close();
      const dialogs = h ? h.takeDialogs() : [];
      const seen = new Set();
      const lines = [];
      let more = 0;
      const a11y = globalThis.__cifA11y;
      for (const added of watch.added ?? []) {
        if (!added.isConnected) continue;
        for (const el of [added, ...added.querySelectorAll('*')]) {
          if (seen.has(el)) continue;
          seen.add(el);
          const l = a11y?.describe(el);
          if (!l) continue;
          if (lines.length < 15) lines.push(l); else more++;
        }
      }
      watch.added = null;
      return { lines, more, dialogs, attention: ops.attention() };
    },

    // Pages where the human should take over: CAPTCHA, payment fields, login forms.
    attention() {
      const vis = (el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
      const frames = [...document.querySelectorAll('iframe')];
      if (frames.some((f) => /recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile|arkoselabs|funcaptcha/i.test(f.src) && vis(f))) return 'CAPTCHA';
      if ([...document.querySelectorAll('input[autocomplete^="cc-"]')].some(vis)
        || frames.some((f) => /js\.stripe\.com|paypal\.com|braintree|adyen|checkout\.com|klarna/i.test(f.src) && vis(f))) return 'payment form';
      if ([...document.querySelectorAll('input[type="password"]')].some(vis)) return 'login form';
      return null;
    },
  };
  const watch = {};

  const lookup = (op) => ops[op] ?? globalThis.__cifInput?.ops[op] ?? globalThis.__cifA11y?.[op];

  globalThis.__cifAgent = {
    async run(op, args, denyList, frameId) {
      // about:blank/srcdoc documents inherit their creator's origin: check that origin instead of the URL
      // (the background also refuses frames below a blocked frame). Other pages: URL and origin.
      const local = /^about:(blank|srcdoc)([?#]|$)/.test(location.href);
      const blocked = (local ? null : CifPolicy.check(location.href, denyList))
        || (self.origin !== 'null' && CifPolicy.check(self.origin + '/', denyList));
      if (blocked) return { blocked };
      globalThis.__cifA11y?.setFrameId(frameId);
      const fn = lookup(op);
      if (!fn) return { error: `unknown op ${op}` };
      try {
        const r = await fn(...args);
        // Module ops report { value } or { error }; plain results are values.
        if (r && typeof r === 'object' && !Array.isArray(r) && ('error' in r || 'value' in r) && Object.keys(r).length === 1) return r;
        return { value: r };
      } catch (e) { return { error: errorText(e) }; }
    },
  };
}
