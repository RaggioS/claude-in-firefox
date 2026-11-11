// Key names and the parsing rules of Claude in Chrome 1.0.106 (parseKeyToken), with its exact error texts.
// Plain script (no modules) so the background page and node tests can both load it.
var CifKeys = (() => {
  const named = (key, code) => ({ key, code });
  const T = {
    enter: named('Enter', 'Enter'), return: named('Enter', 'Enter'), kp_enter: named('Enter', 'NumpadEnter'), numpadenter: named('Enter', 'NumpadEnter'),
    tab: named('Tab', 'Tab'), delete: named('Delete', 'Delete'), backspace: named('Backspace', 'Backspace'),
    escape: named('Escape', 'Escape'), esc: named('Escape', 'Escape'), space: named(' ', 'Space'), ' ': named(' ', 'Space'),
    arrowup: named('ArrowUp', 'ArrowUp'), arrowdown: named('ArrowDown', 'ArrowDown'), arrowleft: named('ArrowLeft', 'ArrowLeft'), arrowright: named('ArrowRight', 'ArrowRight'),
    up: named('ArrowUp', 'ArrowUp'), down: named('ArrowDown', 'ArrowDown'), left: named('ArrowLeft', 'ArrowLeft'), right: named('ArrowRight', 'ArrowRight'),
    home: named('Home', 'Home'), end: named('End', 'End'), pageup: named('PageUp', 'PageUp'), pagedown: named('PageDown', 'PageDown'),
    capslock: named('CapsLock', 'CapsLock'), numlock: named('NumLock', 'NumLock'), scrolllock: named('ScrollLock', 'ScrollLock'),
    pause: named('Pause', 'Pause'), insert: named('Insert', 'Insert'), printscreen: named('PrintScreen', 'PrintScreen'),
    ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, named(`F${i + 1}`, `F${i + 1}`)])),
    ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`numpad${i}`, named(String(i), `Numpad${i}`)])),
    numpadmultiply: named('*', 'NumpadMultiply'), numpadadd: named('+', 'NumpadAdd'), numpadsubtract: named('-', 'NumpadSubtract'),
    numpaddecimal: named('.', 'NumpadDecimal'), numpaddivide: named('/', 'NumpadDivide'),
  };
  // Punctuation: the character itself is the key, on the code of its physical key.
  const PUNCT = { ';': 'Semicolon', '=': 'Equal', ',': 'Comma', '-': 'Minus', '.': 'Period', '/': 'Slash', '`': 'Backquote', '[': 'BracketLeft',
    '\\': 'Backslash', ']': 'BracketRight', "'": 'Quote', '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', $: 'Digit4', '%': 'Digit5', '^': 'Digit6',
    '&': 'Digit7', '*': 'Digit8', '(': 'Digit9', ')': 'Digit0', _: 'Minus', '+': 'Equal', '{': 'BracketLeft', '}': 'BracketRight', '|': 'Backslash',
    ':': 'Semicolon', '"': 'Quote', '<': 'Comma', '>': 'Period', '?': 'Slash', '~': 'Backquote' };
  for (const [ch, code] of Object.entries(PUNCT)) T[ch] = named(ch, code);
  // Modifiers: name -> DOM key; the name set is what Chrome treats as a modifier.
  const MOD_KEY = { shift: 'Shift', shift_l: 'Shift', ctrl: 'Control', control: 'Control', control_l: 'Control', alt: 'Alt', alt_l: 'Alt', option: 'Alt', opt: 'Alt',
    meta: 'Meta', meta_l: 'Meta', cmd: 'Meta', command: 'Meta', super: 'Meta', super_l: 'Meta', win: 'Meta', windows: 'Meta' };
  const MOD_CODE = { Shift: 'ShiftLeft', Control: 'ControlLeft', Alt: 'AltLeft', Meta: 'MetaLeft' };
  for (const [name, key] of Object.entries(MOD_KEY)) T[name] = named(key, MOD_CODE[key]);
  // del, pgup, pgdn and opt are not in Chrome's table; they worked in 0.2.0 and stay.
  const ALIAS = { del: 'delete', pgup: 'pageup', pgdn: 'pagedown', page_up: 'pageup', prior: 'pageup', page_down: 'pagedown', next: 'pagedown', caps_lock: 'capslock', num_lock: 'numlock',
    scroll_lock: 'scrolllock', minus: '-', plus: '+', equal: '=', comma: ',', period: '.', slash: '/', kp_add: 'numpadadd', kp_subtract: 'numpadsubtract',
    kp_multiply: 'numpadmultiply', kp_divide: 'numpaddivide', kp_decimal: 'numpaddecimal', ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`kp_${i}`, `numpad${i}`])) };
  for (const [a, n] of Object.entries(ALIAS)) T[a] = T[n];

  const graphemes = (s) => (typeof Intl.Segmenter === 'function' ? [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)].map((x) => x.segment) : [...s]);
  // Quoted for messages, cut at 40 characters.
  const quote = (e) => { const g = graphemes(e); return g.length > 40 ? `"${g.slice(0, 40).join('')}…"` : `"${e}"`; };
  const HINT = 'Use a key name (for example Enter, Tab, Escape, ArrowDown or PageDown) or a key combination (for example ctrl+a). To enter text, use the type action.';

  const isMod = (lower) => Object.hasOwn(MOD_KEY, lower);
  function lookup(e) {
    const lower = e.toLowerCase();
    if (Object.hasOwn(T, lower)) return T[lower];
    if (e.length === 1) {
      if (/[a-z]/i.test(e)) return { key: e, code: `Key${e.toUpperCase()}` };
      if (/[0-9]/.test(e)) return { key: e, code: `Digit${e}` };
    }
    return null;
  }

  // One token -> { text } (a single character that is no key name), { key, code, mods: [..], lone } or an Error.
  function parseKeyToken(e) {
    if (e === '+' || !e.includes('+')) {
      const k = lookup(e);
      if (k) return isMod(e.toLowerCase()) ? { ...k, mods: [], lone: true } : { ...k, mods: [] };
      if (graphemes(e).length === 1) return { text: e };
      throw new Error(`Unknown key ${quote(e)}. ${HINT}`);
    }
    const lower = e.toLowerCase();
    const parts = lower.endsWith('++') ? [...lower.slice(0, -2).split('+'), '+'] : lower.split('+');
    const mods = [];
    const rest = [];
    for (const p of parts) { if (isMod(p)) mods.push(MOD_KEY[p]); else rest.push(p); }
    if (!rest.length || rest.includes('')) throw new Error(`${quote(e)} is incomplete. Join modifiers and one key with "+", for example ctrl+a, or shift++ for the + key.`);
    if (rest.length > 1) throw new Error(`${quote(e)} has more than one key. The modifiers are shift, ctrl, alt and cmd, as in shift+tab. To press keys one after another, separate them with spaces. To enter text, use the type action.`);
    const k = lookup(rest[0]);
    if (!k) throw new Error(`Unknown key ${quote(rest[0])} in ${quote(e)}. ${HINT}`);
    const shifted = mods.includes('Shift') && /^[a-z]$/.test(k.key) ? { ...k, key: k.key.toUpperCase() } : k; // shift+a types "A"
    return { ...shifted, mods: [...new Set(mods)] };
  }

  // A modifier on its own only counts when no key follows it.
  function parseKeys(tokens) {
    return tokens.map((t, i) => {
      const p = parseKeyToken(t);
      const next = tokens[i + 1]?.toLowerCase();
      if (p.lone && next !== undefined && !isMod(next)) throw new Error(`${quote(t)} on its own doesn't hold for the next key. Join them with "+", for example ctrl+a.`);
      return p;
    });
  }

  // Page zoom shortcuts (cmd/ctrl + plus, minus or 0): 'in' | 'out' | 'reset' | null.
  const CMD = new Set(['ctrl', 'control', 'cmd', 'meta', 'command', 'win', 'windows', 'super', 'control_l', 'meta_l', 'super_l']);
  const SHIFT = new Set(['shift', 'shift_l']);
  const IN = new Set(['+', '=', 'plus', 'equal', 'add', 'numpadadd', 'kp_add']);
  const OUT = new Set(['-', 'minus', 'subtract', 'numpadsubtract', 'kp_subtract']);
  const RESET = new Set(['0', 'numpad0', 'kp_0']);
  function pageZoom(token) {
    const t = token.toLowerCase().replace(/\+\+$/, '+plus').split('+');
    const n = t.findIndex((x) => x && !CMD.has(x) && !SHIFT.has(x));
    const key = n >= 0 ? t.splice(n, 1)[0] : t.pop();
    if (!key) return null;
    const plus = IN.has(key);
    let cmd = false;
    for (const m of t) { if (CMD.has(m)) cmd = true; else if (!SHIFT.has(m) || !plus) return null; }
    if (!cmd) return null;
    return plus ? 'in' : OUT.has(key) ? 'out' : RESET.has(key) ? 'reset' : null;
  }
  const zoomError = (token) => `"${token}" was not pressed: page zoom keyboard shortcuts are not supported. To magnify part of the page for closer inspection, use the zoom action with a region instead.`;

  return { parseKeyToken, parseKeys, pageZoom, zoomError };
})();
