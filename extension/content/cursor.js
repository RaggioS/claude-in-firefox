'use strict';
// Visible pointer for the human: an orange cursor glides to each action point, a ripple marks clicks and a
// label says what happens ("Click", "Typing…", the model's action_summary). Top frame only, top-frame CSS px.
// Hidden while the model's own screenshots are taken; kept in recordings so they show every step.
if (!globalThis.__cifCursor && document.documentElement) {
  const host = document.createElement('div');
  (globalThis.__cifOwn ??= new WeakSet()).add(host); // input.js skips these by reference, not by the attribute a page can set
  const root = host.attachShadow({ mode: 'closed' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    :host { all: initial; }
    .layer { position: fixed; inset: 0; pointer-events: none; overflow: hidden; }
    .cursor { position: absolute; left: 0; top: 0; width: 22px; height: 22px; opacity: 0;
      transition: transform .18s cubic-bezier(.2,.7,.3,1), opacity .2s ease; filter: drop-shadow(0 1px 2px rgb(0 0 0 / .4)); }
    .cursor.on { opacity: 1; }
    .ripple { position: absolute; width: 36px; height: 36px; margin: -18px 0 0 -18px; border-radius: 50%;
      border: 2px solid hsl(15 63% 60%); background: hsl(15 63% 60% / .18); animation: ripple .6s ease-out forwards; }
    @keyframes ripple { from { transform: scale(.3); opacity: 1; } to { transform: scale(1.6); opacity: 0; } }
    .label { position: absolute; left: 0; top: 0; max-width: 320px; padding: 5px 10px; border-radius: 8px;
      background: hsl(20 14% 11% / .9); color: hsl(30 20% 96%); border: 1px solid hsl(30 20% 96% / .12);
      font: 500 12px/1.3 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; box-shadow: 0 4px 14px rgb(0 0 0 / .25);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; opacity: 0; transition: opacity .2s ease, transform .18s cubic-bezier(.2,.7,.3,1); }
    .label.on { opacity: 1; }
    .path { position: absolute; height: 3px; background: hsl(0 75% 55% / .85); transform-origin: 0 50%; border-radius: 2px;
      animation: fade 1.2s ease-out forwards; }
    @keyframes fade { 70% { opacity: 1; } to { opacity: 0; } }
    @media (prefers-reduced-motion: reduce) { .cursor, .label { transition: opacity .2s ease; } .ripple, .path { animation-duration: .01s; } }`);
  const hideSheet = new CSSStyleSheet();
  hideSheet.replaceSync('.layer { opacity: 0 !important; }');
  root.adoptedStyleSheets = [sheet];
  root.innerHTML = `<div class="layer"><svg class="cursor" viewBox="0 0 24 24"><path d="M4 2l15 9.5-6.5 1.6L9.6 20z"
    fill="hsl(15 63% 60%)" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg><div class="label"></div></div>`;
  const layer = root.querySelector('.layer');
  const cursor = root.querySelector('.cursor');
  const label = root.querySelector('.label');
  const STYLE = 'display:block!important;position:fixed!important;inset:0!important;pointer-events:none!important;'
    + 'z-index:2147483647!important;margin:0!important;border:0!important;padding:0!important;background:transparent!important;visibility:visible!important;opacity:1!important;';
  let labelTimer = null;

  const attach = () => {
    if (host.getAttribute('style') !== STYLE) host.setAttribute('style', STYLE);
    if (host.getAttribute('popover') !== 'manual') host.setAttribute('popover', 'manual');
    if (!host.hasAttribute('data-cif-ignore')) host.setAttribute('data-cif-ignore', '');
    if (!host.isConnected) document.documentElement.append(host);
    try { if (!host.matches(':popover-open')) host.showPopover(); } catch {}
  };
  const observer = new MutationObserver(attach);
  observer.observe(document.documentElement, { childList: true });
  observer.observe(host, { attributes: true });

  const place = (x, y) => {
    cursor.style.transform = `translate(${x - 4}px, ${y - 2}px)`;
    const lx = Math.min(Math.max(8, x + 18), innerWidth - 330);
    const ly = y + 44 > innerHeight ? y - 34 : y + 20;
    label.style.transform = `translate(${lx}px, ${ly}px)`;
  };

  globalThis.__cifCursor = {
    // kind: click | hover | type | key | drag | scroll. Resolves once the glide is done.
    act(x, y, kind, text, x2, y2) {
      attach();
      cursor.classList.add('on');
      place(x, y);
      label.textContent = text;
      label.classList.add('on');
      clearTimeout(labelTimer);
      labelTimer = setTimeout(() => label.classList.remove('on'), 1600);
      // In a background tab nobody watches the glide, and page timers wait a second or more.
      const glide = document.hidden ? (fn) => fn() : (fn) => setTimeout(fn, 160);
      return new Promise((resolve) => glide(() => {
        if (kind === 'click') {
          const r = document.createElement('div');
          r.className = 'ripple';
          r.style.left = `${x}px`;
          r.style.top = `${y}px`;
          layer.append(r);
          setTimeout(() => r.remove(), 700);
        }
        if (kind === 'drag' && x2 != null) {
          const p = document.createElement('div');
          p.className = 'path';
          p.style.left = `${x}px`;
          p.style.top = `${y}px`;
          p.style.width = `${Math.hypot(x2 - x, y2 - y)}px`;
          p.style.transform = `rotate(${Math.atan2(y2 - y, x2 - x)}rad)`;
          layer.append(p);
          setTimeout(() => p.remove(), 1300);
          place(x2, y2);
        }
        resolve(true);
      }));
    },
    // Inside the closed shadow root, so the page cannot tell when the model takes a screenshot.
    setHidden(h) { root.adoptedStyleSheets = h ? [sheet, hideSheet] : [sheet]; },
    remove() { observer.disconnect(); host.remove(); delete globalThis.__cifCursor; },
  };
  attach();
}
