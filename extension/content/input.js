'use strict';
// Mouse and keyboard input for one frame, in that frame's CSS pixels.
// Pointer/mouse/keyboard events are synthetic (isTrusted=false): Firefox has no extension API for trusted
// input. Text goes through execCommand('insertText'), which produces trusted beforeinput/input events.
if (!globalThis.__cifInput) {
  const MODS = { ctrl: 'ctrlKey', control: 'ctrlKey', shift: 'shiftKey', alt: 'altKey', option: 'altKey', opt: 'altKey',
    cmd: 'metaKey', command: 'metaKey', meta: 'metaKey', win: 'metaKey', windows: 'metaKey', super: 'metaKey' };
  const FOCUSABLE = 'a[href], button, input, select, textarea, summary, [tabindex], [contenteditable=""], [contenteditable="true"]';
  let hovered = null;

  function mods(spec) {
    const m = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
    for (const p of String(spec || '').toLowerCase().split('+')) if (MODS[p.trim()]) m[MODS[p.trim()]] = true;
    return m;
  }

  // Firefox hit-tests our top-layer indicator and cursor despite pointer-events: none, so skip them. They
  // are recognised by reference (indicator.js and cursor.js register their hosts), not by an attribute the page could set.
  const own = (globalThis.__cifOwn ??= new WeakSet());
  const hit = (root, x, y) => root.elementsFromPoint(x, y).find((e) => !own.has(e)) ?? null;

  // Element at a point, descending into open shadow roots.
  function at(x, y) {
    let el = hit(document, x, y);
    while (el?.shadowRoot) {
      const inner = hit(el.shadowRoot, x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function deepActive() {
    let a = document.activeElement;
    while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  const isText = (el) => el && (el.isContentEditable || el.tagName === 'TEXTAREA'
    || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'image', 'range', 'color'].includes(el.type)));

  const describe = (el) => `<${el.tagName.toLowerCase()}>`;

  function fire(el, Type, type, init) {
    return el.dispatchEvent(new Type(type, { bubbles: true, cancelable: true, composed: true, ...init }));
  }

  function mouseInit(x, y, m, extra = {}) {
    return { clientX: x, clientY: y, screenX: x + window.mozInnerScreenX, screenY: y + window.mozInnerScreenY, ...m, ...extra };
  }

  function moveTo(el, x, y, m) {
    if (hovered !== el) {
      if (hovered?.isConnected) {
        fire(hovered, PointerEvent, 'pointerout', { ...mouseInit(x, y, m), pointerType: 'mouse', isPrimary: true, relatedTarget: el });
        fire(hovered, MouseEvent, 'mouseout', mouseInit(x, y, m, { relatedTarget: el }));
      }
      fire(el, PointerEvent, 'pointerover', { ...mouseInit(x, y, m), pointerType: 'mouse', isPrimary: true });
      fire(el, MouseEvent, 'mouseover', mouseInit(x, y, m));
      el.dispatchEvent(new MouseEvent('mouseenter', mouseInit(x, y, m)));
      hovered = el;
    }
    fire(el, PointerEvent, 'pointermove', { ...mouseInit(x, y, m), pointerType: 'mouse', isPrimary: true });
    fire(el, MouseEvent, 'mousemove', mouseInit(x, y, m));
  }

  // Real clicks move focus and the caret; synthetic mousedown does not, so do it explicitly.
  function focusAt(el, x, y) {
    const target = el.closest(FOCUSABLE) ?? (el.isContentEditable ? el : null);
    if (!target) { if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur(); return; }
    target.focus({ preventScroll: true });
    if (target.isContentEditable) {
      const pos = document.caretPositionFromPoint(x, y);
      if (pos && target.contains(pos.offsetNode)) { const r = document.createRange(); r.setStart(pos.offsetNode, pos.offset); r.collapse(true); getSelection().removeAllRanges(); getSelection().addRange(r); }
    }
  }

  function selectBlock(el) {
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') { el.select(); return; }
    const block = el.closest('p, li, td, th, h1, h2, h3, h4, h5, h6, div') ?? el;
    const r = document.createRange();
    r.selectNodeContents(block);
    getSelection().removeAllRanges();
    getSelection().addRange(r);
  }

  const ops = {
    hitTest(x, y) {
      const el = at(x, y);
      if (!el || (el.tagName !== 'IFRAME' && el.tagName !== 'FRAME')) return { frameId: null };
      const b = el.getBoundingClientRect();
      return { frameId: browser.runtime.getFrameId(el), x: x - b.left - el.clientLeft, y: y - b.top - el.clientTop };
    },

    click(x, y, button = 'left', count = 1, modifiers = '') {
      const el = at(x, y);
      if (!el) return { error: `No element at (${Math.round(x)}, ${Math.round(y)}). The point may be outside the page.` };
      const m = mods(modifiers);
      const btn = button === 'right' ? 2 : 0;
      moveTo(el, x, y, m);
      for (let i = 1; i <= count; i++) {
        const p = { ...mouseInit(x, y, m, { button: btn, buttons: btn === 2 ? 2 : 1, detail: i }), pointerType: 'mouse', isPrimary: true };
        fire(el, PointerEvent, 'pointerdown', p);
        if (fire(el, MouseEvent, 'mousedown', mouseInit(x, y, m, { button: btn, buttons: p.buttons, detail: i })) && i === 1) focusAt(el, x, y);
        fire(el, PointerEvent, 'pointerup', { ...p, buttons: 0 });
        fire(el, MouseEvent, 'mouseup', mouseInit(x, y, m, { button: btn, detail: i }));
        if (btn === 0) fire(el, MouseEvent, 'click', mouseInit(x, y, m, { button: 0, detail: i }));
      }
      if (btn === 2) fire(el, MouseEvent, 'contextmenu', mouseInit(x, y, m, { button: 2 }));
      if (count === 2) fire(el, MouseEvent, 'dblclick', mouseInit(x, y, m, { detail: 2 }));
      if (count === 3) selectBlock(el);
      if (el.tagName === 'SELECT' || el.closest('select')) return { value: '(native dropdowns do not open on a click: use form_input with the select\'s ref)' };
      if (el.tagName === 'INPUT' && el.type === 'file') return { value: '(file pickers do not open: use file_upload with the input\'s ref)' };
      return { value: '' };
    },

    hover(x, y) {
      const el = at(x, y);
      if (!el) return { error: `No element at (${Math.round(x)}, ${Math.round(y)}).` };
      moveTo(el, x, y, mods(''));
      return { value: '' };
    },

    type(text) {
      const el = deepActive();
      if (!el || el === document.body || el === document.documentElement) return { error: 'No focused element. Click the field first, then type.' };
      const bulk = text.length > 400;
      if (bulk) insert(el, text);
      else for (const ch of text) {
        if (ch === '\n') { pressKey('Enter', mods(''), 'Enter'); continue; }
        const init = { key: ch, code: codeOf(ch), ...mods('') };
        if (fire(el, KeyboardEvent, 'keydown', init)) {
          fire(el, KeyboardEvent, 'keypress', { ...init, charCode: ch.charCodeAt(0) });
          insert(deepActive() ?? el, ch);
        }
        fire(deepActive() ?? el, KeyboardEvent, 'keyup', init);
      }
      return { value: '' };
    },

    // Tokens come parsed from the background (extension/keys.js).
    key(tokens, repeat = 1) {
      const notes = new Set();
      for (let i = 0; i < repeat; i++) {
        for (const t of tokens) {
          const m = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
          for (const k of t.mods ?? []) m[{ Control: 'ctrlKey', Shift: 'shiftKey', Alt: 'altKey', Meta: 'metaKey' }[k]] = true;
          const note = t.text !== undefined ? pressKey(t.text, m) : pressKey(t.key, m, t.code);
          if (note) notes.add(note);
        }
      }
      return { value: notes.size ? `(${[...notes].join(' ')})` : '' };
    },

    scroll(x, y, direction, amount = 3) {
      const el = at(x, y) ?? document.scrollingElement;
      const px = 100 * amount;
      const dx = direction === 'left' ? -px : direction === 'right' ? px : 0;
      const dy = direction === 'up' ? -px : direction === 'down' ? px : 0;
      if (!fire(el, WheelEvent, 'wheel', { ...mouseInit(x, y, mods('')), deltaX: dx, deltaY: dy, deltaMode: 0 })) return { value: '' };
      const scroller = scrollableAncestor(el, dx ? 'x' : 'y');
      const before = [scroller.scrollLeft, scroller.scrollTop];
      scroller.scrollBy({ left: dx, top: dy, behavior: 'instant' });
      const moved = before[0] !== scroller.scrollLeft || before[1] !== scroller.scrollTop;
      return { value: moved ? '' : '(already at the edge: nothing moved)' };
    },

    drag(sx, sy, ex, ey) {
      const src = at(sx, sy);
      if (!src) return { error: `No element at (${Math.round(sx)}, ${Math.round(sy)}).` };
      const m = mods('');
      moveTo(src, sx, sy, m);
      fire(src, PointerEvent, 'pointerdown', { ...mouseInit(sx, sy, m, { buttons: 1 }), pointerType: 'mouse', isPrimary: true });
      fire(src, MouseEvent, 'mousedown', mouseInit(sx, sy, m, { buttons: 1 }));
      const draggable = src.closest('[draggable="true"], img, a[href]');
      const dt = draggable ? new DataTransfer() : null;
      if (dt) fire(draggable, DragEvent, 'dragstart', { ...mouseInit(sx, sy, m), dataTransfer: dt });
      let over = src;
      for (let i = 1; i <= 10; i++) {
        const x = sx + ((ex - sx) * i) / 10, y = sy + ((ey - sy) * i) / 10;
        over = at(x, y) ?? over;
        fire(over, PointerEvent, 'pointermove', { ...mouseInit(x, y, m, { buttons: 1 }), pointerType: 'mouse', isPrimary: true });
        fire(over, MouseEvent, 'mousemove', mouseInit(x, y, m, { buttons: 1 }));
        if (dt) { fire(over, DragEvent, 'dragenter', { ...mouseInit(x, y, m), dataTransfer: dt }); fire(over, DragEvent, 'dragover', { ...mouseInit(x, y, m), dataTransfer: dt }); }
      }
      if (dt) { fire(over, DragEvent, 'drop', { ...mouseInit(ex, ey, m), dataTransfer: dt }); fire(draggable, DragEvent, 'dragend', { ...mouseInit(ex, ey, m), dataTransfer: dt }); }
      fire(over, PointerEvent, 'pointerup', { ...mouseInit(ex, ey, m), pointerType: 'mouse', isPrimary: true });
      fire(over, MouseEvent, 'mouseup', mouseInit(ex, ey, m));
      return { value: '' };
    },

    // Puts files (base64) into the file input of a ref (Chrome's file_upload).
    setFiles(ref, list) {
      const el = globalThis.__cifA11y?.resolve(ref);
      if (!el) return { error: `No element found with reference: "${ref}". The element may have been removed from the page.` };
      const input = el.matches('input[type="file"]') ? el : el.querySelector('input[type="file"]');
      if (!input) return { error: `Element ${ref} is not a file input. Use read_page or find to locate the <input type="file"> (it may be hidden).` };
      if (input.disabled) return { error: `The file input ${ref} is disabled.` };
      if (list.length > 1 && !input.multiple) return { error: `The file input ${ref} accepts only one file.` };
      const dt = new DataTransfer();
      for (const f of list) dt.items.add(new File([Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))], f.name, { type: f.type }));
      input.files = dt.files;
      fire(input, Event, 'input', {});
      fire(input, Event, 'change', {});
      return { value: '' };
    },

    focusedFrame() {
      const a = deepActive();
      if (!a || (a.tagName !== 'IFRAME' && a.tagName !== 'FRAME')) return null;
      try { return browser.runtime.getFrameId(a); } catch { return null; }
    },

    scrollTo(ref) {
      const el = globalThis.__cifA11y?.resolve(ref);
      if (!el) return { error: `No element found with reference: "${ref}". The element may have been removed from the page.` };
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      return { value: '' };
    },

    // Result texts follow Claude in Chrome 1.0.106: `Set text value to "x" (previous: "")`, `Checkbox checked (previous: unchecked)`.
    async formInput(ref, value) {
      const el = globalThis.__cifA11y?.resolve(ref);
      if (!el) return { error: `No element found with reference: "${ref}". The element may have been removed from the page.` };
      const rect = el.getBoundingClientRect();
      el.scrollIntoView({ behavior: 'instant', block: rect.bottom <= 0 || rect.top >= innerHeight ? 'center' : 'nearest', inline: rect.right <= 0 || rect.left >= innerWidth ? 'center' : 'nearest' });
      // Passwords, hidden fields and one-time or card codes never come back in the result.
      const secret = el.tagName === 'INPUT' && (el.type === 'password' || el.type === 'hidden')
        || /\b(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)\b/.test((el.getAttribute('autocomplete') || '').toLowerCase());
      const shown = (v) => (secret ? '[redacted]' : String(v));
      if (el.tagName === 'SELECT') {
        const want = String(value);
        const opts = [...el.options];
        const opt = opts.find((o) => o.value === want) ?? opts.find((o) => o.textContent.trim() === want)
          ?? opts.find((o) => o.textContent.trim().toLowerCase().includes(want.toLowerCase()));
        if (!opt) return { error: `Option "${shown(want)}" not found. Available options: ${secret ? '[redacted]' : opts.slice(0, 30).map((o) => `"${o.text}" (value: "${o.value}")`).join(', ')}` };
        const previous = el.value;
        el.focus({ preventScroll: true });
        opt.selected = true;
        fire(el, Event, 'input', {});
        fire(el, Event, 'change', {});
        return { value: `Selected option "${shown(want)}" in dropdown (previous: "${shown(previous)}")` };
      }
      const role = el.getAttribute('role');
      const isBox = el.type === 'checkbox' || role === 'checkbox' || role === 'switch';
      if (isBox || el.type === 'radio') {
        const radio = el.type === 'radio';
        const name = radio ? 'radio button' : 'checkbox';
        const want = radio || value === true || value === 'true' || value === 1 || value === 'on';
        const checked = () => el.checked ?? el.getAttribute('aria-checked') === 'true';
        const mixed = () => !radio && (el.indeterminate || el.getAttribute('aria-checked') === 'mixed');
        const word = (c) => (c ? 'checked' : 'unchecked');
        const previous = radio ? (checked() ? 'selected' : 'not selected') : mixed() ? 'mixed' : word(checked());
        if (!radio && mixed() && checked() === want) {
          return { error: `The checkbox is shown as mixed, and a click would make it ${word(!want)}. To make it ${word(want)}, set it to ${!want} first, then ${want}.` };
        }
        const ok = () => (radio ? checked() : checked() === want && !mixed());
        const why = () => (radio ? 'is still not selected' : `${mixed() ? 'is shown as mixed' : `is ${word(checked())}`}, not ${word(want)}`);
        const failure = await clickToState(el, name, ok, why);
        if (failure) return failure;
        return { value: radio ? `Radio button selected (previous: ${previous})` : `Checkbox ${word(checked())} (previous: ${previous})` };
      }
      const str = String(value);
      const previous = el.isContentEditable ? el.textContent : el.value ?? '';
      if (el.tagName === 'INPUT' && /^(date|time|datetime-local|month|week)$/.test(el.type)) {
        el.focus({ preventScroll: true });
        setNativeValue(el, str);
        return { value: `Set ${el.type} to "${shown(el.value)}" (previous: ${shown(previous)})` };
      }
      if (el.tagName === 'INPUT' && el.type === 'range') {
        const n = Number(value);
        if (Number.isNaN(n)) return { error: 'Range input requires a numeric value' };
        el.focus({ preventScroll: true });
        setNativeValue(el, String(n));
        return { value: `Set range to ${shown(Number(el.value))} (previous: ${shown(Number(previous))})` };
      }
      if (el.tagName === 'INPUT' && el.type === 'number') {
        if (Number.isNaN(Number(value)) && value !== '') return { error: 'Number input requires a numeric value' };
        el.focus({ preventScroll: true });
        setNativeValue(el, str);
        return { value: `Set number input to ${shown(el.value)} (previous: ${shown(previous)})` };
      }
      if (isText(el)) {
        el.focus({ preventScroll: true });
        if (el.isContentEditable) { const r = document.createRange(); r.selectNodeContents(el); getSelection().removeAllRanges(); getSelection().addRange(r); }
        else el.select?.();
        if (!str) document.execCommand('delete'); else insert(el, str);
        if (!el.isContentEditable && el.value !== str) setNativeValue(el, str);
        fire(el, Event, 'change', {});
        const kind = el.isContentEditable ? 'text' : el.tagName === 'TEXTAREA' ? 'textarea' : el.type || 'text';
        return { value: `Set ${kind} value to "${shown(el.isContentEditable ? el.textContent : el.value)}" (previous: "${shown(previous)}")` };
      }
      if ('value' in el) {
        setNativeValue(el, str);
        return { value: `Set value to "${shown(str)}" (previous: "${shown(previous)}")` };
      }
      return { error: `Element ${ref} (${describe(el)}) is not a form field.` };
    },
  };

  // Clicks a checkbox or radio button that is not yet in the wanted state and checks the result: the page may
  // refuse the change, redraw the control, or start to navigate away (Chrome's three outcomes). Null when ok.
  const busyBoxes = (globalThis.__cifBusy ??= new WeakSet());
  async function clickToState(el, name, ok, why) {
    if (!ok() && (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true')) return { error: `The ${name} is disabled, so it can't be changed.` };
    if (busyBoxes.has(el)) return { error: `Another form_input call is still changing this ${name}. Take a screenshot to see its state before trying again.` };
    let left = false;
    let wake = () => {};
    const leaving = (e) => { if (e.isTrusted) { left = true; wake(); } };
    addEventListener('beforeunload', leaving);
    addEventListener('pagehide', leaving);
    busyBoxes.add(el);
    try {
      el.focus({ preventScroll: true });
      if (!ok()) el.click();
      const until = performance.now() + 750;
      while (!ok() && !left && el.isConnected && performance.now() < until) await new Promise((r) => { wake = r; setTimeout(r, 50); });
    } finally {
      busyBoxes.delete(el);
      removeEventListener('beforeunload', leaving);
      removeEventListener('pagehide', leaving);
    }
    if (!el.isConnected) return { value: `The ${name} is no longer on the page after the click. The page may have redrawn it, so read the page again to see the result.` };
    if (ok()) return null;
    return left
      ? { error: `Clicked the ${name}, but it was not in the wanted state when the page began to navigate away. Take a screenshot to see the result.` }
      : { error: `After the click, the ${name} ${why()}. The page may have refused the change or may still be updating. Take a screenshot before trying again.` };
  }

  function codeOf(ch) {
    if (/^[a-z]$/i.test(ch)) return 'Key' + ch.toUpperCase();
    if (/^[0-9]$/.test(ch)) return 'Digit' + ch;
    return ch === ' ' ? 'Space' : '';
  }

  // React and friends track value through the prototype setter; set it there, then announce the change.
  function setNativeValue(el, v) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    fire(el, Event, 'input', {});
    fire(el, Event, 'change', {});
  }

  function insert(el, text) {
    if (isText(el) && document.execCommand('insertText', false, text)) return;
    if ('value' in el && isText(el)) setNativeValue(el, (el.value ?? '') + text);
  }

  function scrollableAncestor(el, axis) {
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const cs = getComputedStyle(n);
      const ov = axis === 'x' ? cs.overflowX : cs.overflowY;
      const can = axis === 'x' ? n.scrollWidth > n.clientWidth : n.scrollHeight > n.clientHeight;
      if (can && /(auto|scroll|overlay)/.test(ov)) return n;
    }
    return document.scrollingElement ?? document.documentElement;
  }

  function tabbables() {
    return [...document.querySelectorAll(FOCUSABLE)].filter((e) => !e.disabled && e.tabIndex >= 0 && e.getClientRects().length);
  }

  // Keydown/keyup plus the browser's default action when the page does not cancel it.
  function pressKey(key, m, code = codeOf(key)) {
    const el = deepActive() ?? document.body;
    const init = { key, code, ...m };
    let note = '';
    if (fire(el, KeyboardEvent, 'keydown', init)) note = defaultAction(el, key, m);
    fire(deepActive() ?? el, KeyboardEvent, 'keyup', init);
    return note;
  }

  function defaultAction(el, key, m) {
    const cmd = m.metaKey || m.ctrlKey;
    if (cmd) {
      const k = key.toLowerCase();
      if (k === 'a') { document.execCommand('selectAll'); return ''; }
      if (k === 'z') { document.execCommand(m.shiftKey ? 'redo' : 'undo'); return ''; }
      if (k === 'y') { document.execCommand('redo'); return ''; }
      if ('cvx'.includes(k)) return 'Clipboard shortcuts are not available: use type or form_input to enter text.';
      return '';
    }
    const scroller = document.scrollingElement;
    switch (key) {
      case 'Backspace': if (isText(el)) document.execCommand('delete'); return '';
      case 'Delete': if (isText(el)) document.execCommand('forwardDelete'); return '';
      case 'Enter':
        if (el.tagName === 'TEXTAREA') insert(el, '\n');
        else if (el.isContentEditable) document.execCommand(m.shiftKey ? 'insertLineBreak' : 'insertParagraph');
        else if (el.tagName === 'INPUT' && el.form) el.form.requestSubmit();
        else if (el.matches?.('a[href], button, summary, [role="button"], [role="link"]')) el.click();
        return '';
      case ' ':
        if (isText(el)) insert(el, ' ');
        else if (el.matches?.('button, summary, [role="button"], input[type="checkbox"], input[type="radio"]')) el.click();
        else scroller.scrollBy({ top: (m.shiftKey ? -0.9 : 0.9) * innerHeight, behavior: 'instant' });
        return '';
      case 'Tab': {
        const list = tabbables();
        const i = list.indexOf(el);
        const next = list[(i + (m.shiftKey ? -1 : 1) + list.length) % list.length];
        next?.focus();
        return '';
      }
      case 'ArrowDown': case 'ArrowUp': {
        const d = key === 'ArrowDown' ? 1 : -1;
        if (el.tagName === 'SELECT') { el.selectedIndex = Math.max(0, Math.min(el.options.length - 1, el.selectedIndex + d)); fire(el, Event, 'input', {}); fire(el, Event, 'change', {}); }
        else if (!isText(el)) scroller.scrollBy({ top: 40 * d, behavior: 'instant' });
        return '';
      }
      case 'ArrowLeft': case 'ArrowRight':
        if (isText(el) && !el.isContentEditable && el.setSelectionRange) {
          const p = Math.max(0, (el.selectionStart ?? 0) + (key === 'ArrowRight' ? 1 : -1));
          el.setSelectionRange(p, p);
        }
        return '';
      case 'PageDown': case 'PageUp':
        if (!isText(el)) scroller.scrollBy({ top: (key === 'PageDown' ? 0.9 : -0.9) * innerHeight, behavior: 'instant' });
        return '';
      case 'Home': case 'End':
        if (!isText(el)) scroller.scrollTo({ top: key === 'Home' ? 0 : scroller.scrollHeight, behavior: 'instant' });
        return '';
      default:
        if (key.length === 1 && isText(el)) insert(el, key);
        return '';
    }
  }

  globalThis.__cifInput = { ops };
}
