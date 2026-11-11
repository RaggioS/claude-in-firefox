'use strict';
// Accessibility tree with element refs for read_page, find and ref-based actions, in Claude in Chrome's
// line format: `role "name" [ref_N] attr="v"`, one leading space per level.
// Refs live in this frame's isolated world; subframes get "ref_<frameId>_<n>" so ids never collide.
if (!globalThis.__cifA11y) {
  const byRef = new Map(); // ref -> WeakRef<Element>
  const refOf = new WeakMap(); // Element -> ref
  let counter = 0;
  let frameId = 0;

  const INPUT_ROLES = {
    button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio',
    range: 'slider', number: 'spinbutton', search: 'searchbox', file: 'button', color: 'button',
  };
  const TAG_ROLES = {
    BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', OPTION: 'option', NAV: 'navigation', MAIN: 'main',
    ASIDE: 'complementary', ARTICLE: 'article', UL: 'list', OL: 'list', LI: 'listitem', TABLE: 'table', TR: 'row',
    TH: 'columnheader', TD: 'cell', DIALOG: 'dialog', SUMMARY: 'button', DETAILS: 'group', PROGRESS: 'progressbar',
    IFRAME: 'iframe', FRAME: 'iframe', P: 'paragraph', H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading',
    H6: 'heading', FORM: 'form', FIELDSET: 'group', LABEL: 'label', IMG: 'image', VIDEO: 'video', AUDIO: 'audio', HR: 'separator',
  };
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio',
    'slider', 'spinbutton', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem']);
  // Roles whose name comes from their content (a control's text is its name, its children are not listed).
  const NAME_FROM_CONTENT = new Set([...INTERACTIVE_ROLES, 'heading', 'cell', 'columnheader', 'rowheader', 'label', 'tooltip', 'alert', 'status']);
  // Roles worth reporting when they appear after an action (besides controls): popups, toasts, headings.
  const NOTABLE = new Set(['dialog', 'alertdialog', 'alert', 'status', 'heading', 'menu', 'listbox', 'tooltip', 'tabpanel']);
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK']);

  function ref(el) {
    let r = refOf.get(el);
    if (!r) {
      r = frameId ? `ref_${frameId}_${++counter}` : `ref_${++counter}`;
      refOf.set(el, r);
      byRef.set(r, new WeakRef(el));
    }
    return r;
  }

  function role(el) {
    const explicit = el.getAttribute('role')?.trim().split(/\s+/)[0];
    if (explicit && explicit !== 'presentation' && explicit !== 'none') return explicit === 'img' ? 'image' : explicit;
    const tag = el.tagName;
    if (tag === 'A') return el.hasAttribute('href') ? 'link' : null;
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'hidden') return null;
      return INPUT_ROLES[type] ?? 'textbox';
    }
    if (tag === 'SELECT' && (el.multiple || el.size > 1)) return 'listbox';
    if (tag === 'IMG' && el.getAttribute('alt') === '') return null;
    if (el.isContentEditable && (el.parentElement == null || !el.parentElement.isContentEditable)) return 'textbox';
    if ((tag === 'HEADER' || tag === 'FOOTER') && !el.closest('article, section, main, aside, nav')) return tag === 'HEADER' ? 'banner' : 'contentinfo';
    if (tag === 'SECTION' && (el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby'))) return 'region';
    return TAG_ROLES[tag] ?? null;
  }

  const clean = (s, n = 120) => {
    const t = String(s ?? '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
  };

  // A wrapping <label> also contains its control (a select's options): leave the control's text out.
  const textWithout = (node, skip) => [...node.childNodes].map((c) => (c === skip ? ''
    : c.nodeType === Node.TEXT_NODE ? c.textContent : c.nodeType === Node.ELEMENT_NODE ? textWithout(c, skip) : '')).join('');

  // Text of the element's own text nodes (not its children's).
  const ownText = (el) => [...el.childNodes].filter((c) => c.nodeType === Node.TEXT_NODE).map((c) => c.textContent).join(' ');

  function name(el, r) {
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = by.split(/\s+/).map((id) => el.ownerDocument.getElementById(id)?.textContent ?? '').join(' ');
      if (clean(t)) return clean(t);
    }
    const aria = el.getAttribute('aria-label');
    if (clean(aria)) return clean(aria);
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
      const t = (el.labels?.length ? [...el.labels].map((l) => textWithout(l, el)).join(' ') : '') || el.getAttribute('title') || '';
      if (clean(t)) return clean(t);
      if (r === 'button') return clean(el.value || el.getAttribute('alt') || '');
      return '';
    }
    if (el.tagName === 'IMG') return clean(el.getAttribute('alt') || el.getAttribute('title') || '');
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') return clean(el.getAttribute('title') || el.getAttribute('name') || '');
    if (r && NAME_FROM_CONTENT.has(r)) return clean(el.textContent || el.getAttribute('title') || '');
    return clean(ownText(el) || el.getAttribute('title') || '', 200);
  }

  function attrs(el, r) {
    const a = [];
    const q = (v, n = 100) => `"${clean(v, n).replace(/"/g, '\\"')}"`;
    if (r === 'link') { const h = el.getAttribute('href'); if (h && !h.startsWith('javascript:')) a.push(`href=${q(h, 200)}`); }
    if (el.tagName === 'BUTTON' || el.tagName === 'INPUT') { const t = el.getAttribute('type'); if (t) a.push(`type=${q(t)}`); }
    if (el.getAttribute('placeholder')) a.push(`placeholder=${q(el.getAttribute('placeholder'))}`);
    if (r === 'heading') a.push(`level="${/^H[1-6]$/.test(el.tagName) ? el.tagName[1] : el.getAttribute('aria-level') ?? 2}"`);
    if ((r === 'textbox' || r === 'searchbox' || r === 'combobox' || r === 'spinbutton' || r === 'slider') && !el.isContentEditable) {
      const v = el.tagName === 'SELECT' ? el.selectedOptions?.[0]?.textContent : el.value;
      if (v) a.push(el.type === 'password' ? 'value="••••"' : `value=${q(v, 60)}`);
    }
    if (el.checked || el.getAttribute('aria-checked') === 'true') a.push('checked');
    if (el.selected || el.getAttribute('aria-selected') === 'true') a.push('selected');
    if (el.getAttribute('aria-expanded')) a.push(`expanded="${el.getAttribute('aria-expanded')}"`);
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') a.push('disabled');
    if (el.required) a.push('required');
    return a.length ? ' ' + a.join(' ') : '';
  }

  function interactive(el, r) {
    if (r && INTERACTIVE_ROLES.has(r)) return true;
    if (el.isContentEditable) return true;
    const ti = el.getAttribute('tabindex');
    return (ti != null && Number(ti) >= 0) || el.hasAttribute('onclick');
  }

  function hidden(el) {
    if (el.hidden || el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('data-cif-ignore')) return true;
    const cs = el.ownerDocument.defaultView.getComputedStyle(el);
    return cs.display === 'none' || cs.visibility === 'hidden';
  }

  const line = (el, r, n) => `${r ?? 'generic'}${n ? ` "${n.replace(/"/g, '\\"')}"` : ''} [${ref(el)}]${attrs(el, r)}`;

  // Children in light DOM, or the open shadow root's children when present.
  const kids = (el) => (el.shadowRoot ? el.shadowRoot.children : el.children);

  // Lines of this frame; an iframe becomes "\0frame:<frameId>:<level>" for the background to fill in.
  function snapshot({ filter = 'all', depth = 15, refId, ignore = [] } = {}) {
    const lines = [];
    const onlyInteractive = filter === 'interactive';
    const skip = ignore.join(', ');
    if (skip) { try { document.querySelector(skip); } catch { return { error: `Invalid ignore_selectors: ${skip}` }; } }
    let root = document.body ?? document.documentElement;
    if (refId) {
      root = resolve(refId);
      if (!root) return { error: `No element found with reference: "${refId}". The element may have been removed from the page.` };
    }
    const walk = (el, level) => {
      if (SKIP_TAGS.has(el.tagName) || hidden(el) || (skip && el !== root && el.matches(skip))) return;
      const r = role(el);
      const isInteractive = interactive(el, r);
      const n = name(el, r);
      const emit = el === root && refId ? true : onlyInteractive ? isInteractive || r === 'iframe' : Boolean(r) || isInteractive || Boolean(n);
      let next = level;
      if (emit && level < depth) {
        lines.push(' '.repeat(level) + line(el, r, n));
        next = level + 1;
      }
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let id = -1;
        try { id = browser.runtime.getFrameId(el); } catch {}
        if (id > 0 && next < depth) lines.push(`\u0000frame:${id}:${next}`);
        return;
      }
      if (isInteractive && el.tagName !== 'SELECT') return;
      for (const c of kids(el)) walk(c, next);
    };
    walk(root, 0);
    return { lines };
  }

  function resolve(r) {
    const el = byRef.get(r)?.deref();
    return el && el.isConnected ? el : null;
  }

  const SYNONYMS = {
    search: ['searchbox', 'search'], bar: ['searchbox', 'textbox'], field: ['textbox', 'searchbox', 'combobox'], input: ['textbox', 'searchbox', 'combobox'],
    box: ['textbox', 'searchbox', 'checkbox'], button: ['button'], btn: ['button'], link: ['link'], dropdown: ['combobox', 'listbox', 'menu'],
    select: ['combobox', 'listbox'], menu: ['menu', 'menuitem', 'combobox'], checkbox: ['checkbox'], check: ['checkbox'], radio: ['radio'],
    image: ['image'], icon: ['image', 'button'], logo: ['image', 'link'], tab: ['tab'], heading: ['heading'], title: ['heading'],
    toggle: ['switch', 'checkbox', 'button'], row: ['row'], table: ['table'], option: ['option'], dialog: ['dialog'],
    campo: ['textbox', 'searchbox', 'combobox'], pulsante: ['button'], bottone: ['button'], tasto: ['button'],
  };
  const STOP = new Set(['the', 'a', 'an', 'of', 'to', 'in', 'on', 'for', 'with', 'and', 'or', 'that', 'is', 'containing',
    'il', 'lo', 'la', 'i', 'gli', 'le', 'di', 'del', 'della', 'per', 'con', 'e', 'un', 'una']);

  // Lexical scoring over role, accessible name and identifying attributes (no model inside the extension).
  function find(query) {
    const words = clean(query, 300).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w && !STOP.has(w));
    if (!words.length) return [];
    const phrase = words.join(' ');
    const scored = [];
    for (const el of (document.body ?? document.documentElement).querySelectorAll('*')) {
      if (SKIP_TAGS.has(el.tagName) || el.closest('[data-cif-ignore]')) continue;
      const r = role(el);
      const n = name(el, r);
      if (!r && !n && !interactive(el, r)) continue;
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) continue;
      const ln = n.toLowerCase();
      const at = ['id', 'name', 'placeholder', 'data-testid', 'aria-label', 'title', 'alt', 'type', 'href']
        .map((a) => el.getAttribute(a) ?? '').join(' ').toLowerCase();
      let score = 0;
      const hits = [];
      for (const w of words) {
        if (ln.includes(w)) { score += 3; hits.push(w); }
        else if (at.includes(w)) { score += 1; hits.push(w); }
        if (SYNONYMS[w]?.includes(r) || r === w) score += 2;
      }
      if (!hits.length) continue;
      if (phrase.length > 2 && ln.includes(phrase)) score += 4;
      if (interactive(el, r)) score += 1;
      if (rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth) score += 0.5;
      scored.push({ el, r, n, score, hits });
    }
    scored.sort((a, b) => b.score - a.score);
    const best = scored[0]?.score ?? 0;
    return scored.filter((m) => m.score >= Math.max(3, best / 2)).map((m) => {
      const href = m.r === 'link' && m.el.getAttribute('href');
      const kind = href ? `href="${clean(href, 200)}"` : m.el.getAttribute('type') || m.el.tagName.toLowerCase();
      const where = m.el.closest('dialog, [role="dialog"], form, nav, header, footer, main, table');
      return {
        score: m.score,
        line: `- ${ref(m.el)}: ${m.r ?? 'generic'}${m.n ? ` "${m.n}"` : ''} (${kind}) - matches ${m.hits.map((h) => `"${h}"`).join(', ')}`
          + `${where && where !== m.el ? ` inside <${where.tagName.toLowerCase()}>` : ''}`,
      };
    });
  }

  // Tree line for an element that appeared after an action, or null when it is not worth reporting.
  function describe(el) {
    if (SKIP_TAGS.has(el.tagName) || !el.getClientRects().length || el.closest('[data-cif-ignore]')) return null;
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) if (hidden(n)) return null;
    const r = role(el);
    if (!interactive(el, r) && !NOTABLE.has(r)) return null;
    return line(el, r, name(el, r));
  }

  globalThis.__cifA11y = {
    setFrameId(id) { frameId = id; },
    snapshot, find, resolve, describe,
    // Center of an element in this frame's viewport (CSS px), scrolled into view first.
    center(r) {
      const el = resolve(r);
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const b = el.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2, shown: b.width > 0 && b.height > 0 && el.getClientRects().length > 0 };
    },
  };
}
