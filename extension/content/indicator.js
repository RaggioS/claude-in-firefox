'use strict';
// "Claude is working" overlay: orange frame + Stop pill. Best effort against hostile pages: top layer
// (popover), inline !important display, re-attached when removed, closed shadow root. A page can still
// cover or fight it; the trustworthy signals are the toolbar badge and the orange "Claude" tab group.
if (!globalThis.__cifIndicator?.alive() && document.documentElement) {
  const host = document.createElement('cif-indicator');
  host.setAttribute('data-cif-ignore', '');
  host.setAttribute('popover', 'manual');
  host.style.cssText = 'display:block!important;position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;'
    + 'margin:0!important;padding:0!important;border:0!important;background:transparent!important;overflow:visible!important;'
    + 'pointer-events:none!important;opacity:1!important;visibility:visible!important;z-index:2147483647!important';
  const root = host.attachShadow({ mode: 'closed' });
  // Constructed stylesheet: page CSP (style-src) does not apply to it, unlike an inline <style>.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    .frame { position: fixed; inset: 0; pointer-events: none;
      box-shadow: inset 0 0 0 3px hsl(15 63% 60% / .9), inset 0 0 24px hsl(15 63% 60% / .35);
      animation: pulse 2.4s ease-in-out infinite; }
    .pill { position: fixed; bottom: 14px; left: 50%; transform: translateX(-50%); pointer-events: auto;
      display: flex; align-items: center; gap: 10px; padding: 7px 8px 7px 14px; border-radius: 999px;
      background: hsl(20 14% 12% / .92); color: #fff; font: 500 13px/1 system-ui, -apple-system, sans-serif;
      box-shadow: 0 6px 24px rgb(0 0 0 / .25); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: hsl(15 63% 60%); animation: pulse 1.2s ease-in-out infinite; }
    button { all: unset; cursor: pointer; padding: 5px 12px; border-radius: 999px; background: hsl(0 0% 100% / .14);
      transition: background .15s ease; }
    button:hover { background: hsl(0 70% 55%); }
    @keyframes pulse { 50% { opacity: .55; } }`);
  root.adoptedStyleSheets = [sheet];
  root.innerHTML = '<div class="frame"></div><div class="pill"><span class="dot"></span><span>Claude is working in this tab</span><button type="button">Stop</button></div>';
  root.querySelector('button').addEventListener('click', () => browser.runtime.sendMessage({ type: 'stop' }));

  let removed = false;
  const attach = () => {
    if (!host.isConnected) document.documentElement.append(host);
    try { if (!host.matches(':popover-open')) host.showPopover(); } catch {}
  };
  const observer = new MutationObserver(() => { if (!removed && !host.isConnected) attach(); });
  observer.observe(document.documentElement, { childList: true });
  attach();
  // Lets the e2e run check, from the page, that styling survived the page's CSP.
  host.setAttribute('data-cif-styled', String(getComputedStyle(root.querySelector('.pill')).position === 'fixed'));

  globalThis.__cifIndicator = {
    alive: () => !removed && host.isConnected,
    remove() { removed = true; observer.disconnect(); host.remove(); },
  };
}
