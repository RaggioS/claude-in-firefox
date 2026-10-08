'use strict';
// Page-side agent (isolated world). Injected on demand, never registered: idle tabs carry no extension code.
// Dispatches to its own ops and to the a11y/input modules when those were injected alongside.
if (!globalThis.__cifAgent) {
  function serialize(v) {
    if (v === undefined) return 'undefined';
    if (v === null || typeof v !== 'object') return typeof v === 'string' ? v : String(v);
    if (typeof v.nodeType === 'number') return (v.outerHTML ?? v.textContent ?? String(v)).slice(0, 20000);
    try {
      const json = window.wrappedJSObject.JSON.stringify(v, null, 2);
      if (json !== undefined) return json.length > 50000 ? json.slice(0, 50000) + '\n[Truncated]' : json;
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

  const ops = {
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

    // Same shape as Claude in Chrome: main content element's rendered text.
    pageText() {
      const el = document.querySelector('main, [role="main"]') ?? (document.querySelectorAll('article').length === 1 ? document.querySelector('article') : null) ?? document.body;
      const text = (el?.innerText ?? '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      return { title: document.title, url: location.href, source: `<${(el?.tagName ?? 'body').toLowerCase()}>`, text };
    },

    // window.eval (the Xray, not the page's own possibly overridden eval) runs the code in the page's
    // world, so page variables are visible. Never falls back to the isolated world: code there could
    // reach extension APIs (storage, runtime) and switch off the deny-list.
    async evaluate(code) {
      try { window.eval('0'); }
      catch { return { error: "JavaScript execution error: this page's Content Security Policy blocks JavaScript evaluation. Use read_page, find, get_page_text or computer instead." }; }
      try { return { value: serialize(await settle(window.eval(code))) }; }
      catch (e) { return { error: `JavaScript execution error: ${errorText(e)}` }; }
    },

    // Console buffer of the MAIN-world hooks (content/page-hooks.js); null when not installed yet.
    // The page can tamper with the buffer: bound what goes back to the model.
    console(clear) {
      const h = window.wrappedJSObject.__cifHooks;
      if (!h?.consoleOn?.()) return null;
      const raw = String(h.readConsole());
      if (clear) h.clearConsole();
      let list = [];
      try { list = JSON.parse(raw.length > 6e6 ? '[]' : raw); } catch {}
      return (Array.isArray(list) ? list.slice(-1000) : []).map((m) => ({
        t: Number(m?.t) || 0, level: String(m?.level ?? 'log').slice(0, 10), source: String(m?.source ?? '').slice(0, 300), text: String(m?.text ?? '').slice(0, 4000),
      }));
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
      window.wrappedJSObject.__cifHooks?.setDialogPolicy(accept, text);
      watch.observer?.disconnect();
      watch.added = new Set();
      watch.last = performance.now();
      watch.url = location.href;
      watch.observer = new MutationObserver((records) => {
        watch.last = performance.now();
        for (const r of records) for (const n of r.addedNodes) if (n.nodeType === Node.ELEMENT_NODE) watch.added.add(n);
      });
      watch.observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      return true;
    },

    // After an action: wait until the DOM is quiet for quietMs (at most capMs), then report what appeared
    // (controls, dialogs, toasts), how page dialogs were answered, and pages that need the user.
    async after(quietMs, capMs) {
      const start = performance.now();
      const hooks = window.wrappedJSObject.__cifHooks;
      const busy = () => performance.now() - watch.last < quietMs || (Number(hooks?.inflight?.()) || 0) > 0;
      while (watch.observer && performance.now() - start < capMs && busy()) {
        await new Promise((r) => setTimeout(r, 40));
      }
      watch.observer?.disconnect();
      watch.observer = null;
      const h = window.wrappedJSObject.__cifHooks;
      h?.setDialogPolicy(false, null);
      let dialogs = [];
      try { dialogs = h ? JSON.parse(String(h.takeDialogs()).slice(0, 50000)).slice(0, 20) : []; } catch {}
      dialogs = dialogs.map((d) => ({ type: String(d?.type).slice(0, 10), message: String(d?.message ?? '').slice(0, 500), answer: String(d?.answer ?? '').slice(0, 600) }));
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
