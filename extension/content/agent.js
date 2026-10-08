'use strict';
// Page-side agent (isolated world). Injected on demand, never registered: idle tabs carry no extension code.
if (!globalThis.__cifAgent) {
  const BLOCK = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'ASIDE', 'NAV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'UL', 'OL', 'LI', 'TABLE', 'TR', 'BLOCKQUOTE', 'PRE', 'FIGURE', 'FIGCAPTION', 'HR', 'BR', 'DL', 'DT', 'DD']);

  // Text of an inert (DOMParser) tree with line breaks at block boundaries; innerText needs layout.
  function blockText(node) {
    let out = '';
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) out += child.textContent.replace(/\s+/g, ' ');
      else if (child.nodeType === Node.ELEMENT_NODE) {
        const inner = blockText(child);
        if (!BLOCK.has(child.tagName)) out += inner;
        else out += '\n' + (child.tagName === 'LI' ? '- ' : '') + inner.trim() + '\n';
      }
    }
    return out;
  }

  function serialize(v) {
    if (v === undefined) return 'undefined';
    if (v === null || typeof v !== 'object') return typeof v === 'string' ? v : String(v);
    if (typeof v.nodeType === 'number') return (v.outerHTML ?? v.textContent ?? String(v)).slice(0, 20000);
    try {
      const page = window.wrappedJSObject;
      const json = page ? page.JSON.stringify(v, null, 2) : JSON.stringify(v, null, 2);
      if (json !== undefined) return json.length > 50000 ? json.slice(0, 50000) + '\n[Truncated]' : json;
    } catch {}
    return String(v);
  }

  const errorText = (e) => {
    try { return `${e.name}: ${e.message}${e.stack ? '\n' + String(e.stack).split('\n').slice(0, 5).join('\n') : ''}`; }
    catch { return String(e); }
  };

  // Awaits a page-world thenable: callbacks handed to page code must be exported into the page.
  function settle(v) {
    if (!v || typeof v.then !== 'function') return Promise.resolve(v);
    return new Promise((resolve, reject) => v.then(exportFunction(resolve, window), exportFunction(reject, window)));
  }

  const ops = {
    viewport: () => ({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio, sx: scrollX, sy: scrollY }),

    pageText() {
      let text = '';
      try {
        const article = new Readability(document.cloneNode(true)).parse();
        if (article?.content) text = blockText(new DOMParser().parseFromString(article.content, 'text/html').body);
      } catch {}
      if (text.trim().length < 200) {
        const root = document.querySelector('main, article, [role="main"]') || document.body;
        text = root?.innerText ?? '';
      }
      return { title: document.title, url: location.href, text: text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() };
    },

    // Page context first (sees page variables). Strict-CSP pages forbid eval in every world, so fall back
    // to a Function in the isolated world: DOM access works, page JavaScript variables do not.
    async evaluate(code) {
      try {
        return { value: serialize(await settle(window.wrappedJSObject.eval(code))) };
      } catch (e) {
        if (!/EvalError|Content Security Policy|CSP/.test(String(e?.name) + String(e?.message))) return { value: `Error: ${errorText(e)}` };
      }
      const note = "the page's Content Security Policy blocks eval, so the code ran in the extension's isolated context: DOM access works, page JavaScript variables are not visible";
      try {
        let fn;
        try { fn = new Function(`return (${code}\n)`); } catch { fn = new Function(code); }
        return { value: serialize(await fn()), note };
      } catch (e) {
        return { value: `Error: ${errorText(e)}`, note };
      }
    },
  };

  globalThis.__cifAgent = {
    async run(op, args, denyList) {
      const blocked = CifPolicy.check(location.href, denyList);
      if (blocked) return { blocked };
      if (!ops[op]) return { error: `unknown op ${op}` };
      try { return { value: await ops[op](...args) }; }
      catch (e) { return { error: errorText(e) }; }
    },
  };
}
