// Is a page load held by a dialog? Plain script (no modules) so the background page and node tests can both load it.
// Firefox itself says so: a tab whose page shows a modal dialog has `attention: true` (MDN, tabs.Tab). A slow
// page, a busy one or a loaded machine never sets it, so a load is only reported as held on that evidence.
var CifLoad = (() => {
  const POLL_MS = 500;
  const NEED = 3; // consecutive polls with the dialog up: 1.5 s, past any flicker while the hooks answer one
  const held = (tab) => tab?.status === 'loading' && tab.attention === true;
  // The run of polls so far, given the newest tab state.
  const next = (hits, tab) => (held(tab) ? hits + 1 : 0);
  return { POLL_MS, NEED, held, next, stalled: (hits) => hits >= NEED };
})();
