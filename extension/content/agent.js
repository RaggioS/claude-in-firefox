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

    // Frame ids of the iframes that intersect the viewport (screenshots must not show denied frames).
    visibleFrames() {
      const ids = [];
      for (const f of document.querySelectorAll('iframe, frame')) {
        const b = f.getBoundingClientRect();
        const cs = getComputedStyle(f);
        if (!b.width || !b.height || b.bottom <= 0 || b.right <= 0 || b.top >= innerHeight || b.left >= innerWidth) continue;
        if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
        try { ids.push(browser.runtime.getFrameId(f)); } catch {}
      }
      return ids;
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

    // Console buffer of the MAIN-world hook (content/console-main.js); null when not installed yet.
    console(clear) {
      const c = window.wrappedJSObject.__cifConsole;
      if (!c) return null;
      const list = JSON.parse(c.read());
      if (clear) c.clear();
      return list;
    },
  };

  const lookup = (op) => ops[op] ?? globalThis.__cifInput?.ops[op] ?? globalThis.__cifA11y?.[op];

  globalThis.__cifAgent = {
    async run(op, args, denyList, frameId) {
      // about:blank/srcdoc documents inherit their opener's origin: check the origin as well as the URL.
      const blocked = CifPolicy.check(location.href, denyList) || (self.origin !== 'null' && CifPolicy.check(self.origin + '/', denyList));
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
