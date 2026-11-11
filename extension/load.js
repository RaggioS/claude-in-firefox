// Page load helpers: is a load held by a dialog, and which document a script goes into. Plain script (no
// modules) so the background page and node tests can both load it.
// Firefox marks a tab whose page shows a modal dialog with `attention: true` (MDN, tabs.Tab), but only while the
// tab is in the background, and it clears the flag only when the tab is selected, not when the dialog closes. A
// slow page, a busy one or a loaded machine never sets it. Other things that ask for the user (an HTTP login
// prompt) set it too.
var CifLoad = (() => {
  const POLL_MS = 500;
  const NEED = 3; // consecutive polls: a dialog that is gone again within a moment does not count
  const held = (tab) => tab?.status === 'loading' && tab.attention === true;
  // `armed`: the tab did not carry the flag when the navigation started. A tab that still has it from an earlier
  // dialog cannot show a new one, so its load waits for the load timeout instead.
  const next = (hits, tab, armed) => (armed && held(tab) ? hits + 1 : 0);
  // A script that must run in the document a call started on names it (Firefox 153+): when the page was
  // replaced meanwhile the injection fails instead of running on the new page.
  const target = (tabId, frameId, documentId) => (documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [frameId] });
  return { POLL_MS, NEED, held, next, stalled: (hits) => hits >= NEED, target };
})();
