// Tab sharing for request_user_tab. One request is open at a time, across sessions, and only the extension's own UI
// (toolbar popup, toolbar menu) answers it: nothing a page, the host or the model sends can. The texts are Claude in
// Chrome 1.0.112's. Plain script (no modules) so the background page and node tests can both load it.
var CifShare = (() => {
  const NONE = 'No tab was shared.';
  const BLOCKED = "The user chose a tab on a site you can't use.";
  const BUSY = `${NONE} Another Claude session is already asking the user for a tab, so a tab they share now goes there. Tell the user, and don't retry.`;

  // eligible(tab) -> 'ok' | 'blocked' | 'refused' for the { id, url } the user saw; grant(sid, tab) shares it and throws
  // when it cannot; changed() runs after every state change and asked() when a request opens. A tab the user offered
  // before any request goes to the next request without a question only while solo() says that one session exists.
  function create({ eligible, grant, changed, asked, solo = () => true, askMs = 110000, heldMs = 300000 }) {
    let ask = null; // { sid, hint, resolve, timer, busy }
    let held = null; // { tab, timer }: a tab the user offered from the toolbar menu before Claude asked

    const settle = (a, result) => {
      if (ask === a) ask = null;
      clearTimeout(a.timer);
      a.resolve(result);
      changed();
    };
    const drop = () => {
      if (!held) return;
      clearTimeout(held.timer);
      held = null;
      changed();
    };
    // `open()` is false once the request ended (Stop, session end) while the verdict was awaited: nothing is shared then.
    async function give(sid, tab, open = () => true) {
      const verdict = await eligible(tab);
      if (!open()) return { text: NONE };
      if (verdict === 'blocked') return { text: BLOCKED };
      if (verdict !== 'ok') return { text: NONE };
      try { await grant(sid, tab); } catch { return { text: NONE }; }
      return { tab };
    }

    const api = {
      // Resolves { tab } when the user shared one, else { text } in Chrome's words.
      request(sid, hint) {
        if (ask) return Promise.resolve({ text: ask.sid === sid ? NONE : BUSY });
        if (held && solo()) {
          const { tab } = held;
          drop();
          return give(sid, tab);
        }
        return new Promise((resolve) => {
          const a = { sid, hint, resolve, busy: false };
          a.timer = setTimeout(() => { if (!a.busy) settle(a, { text: NONE }); }, askMs);
          ask = a;
          changed();
          asked();
        });
      },
      // The user's answer, from the extension's own UI: `tab` is the { id, url } they saw. Resolves what Claude gets,
      // or null when no request is open.
      async answer(tab, yes) {
        const a = ask;
        if (!a || a.busy) return null;
        let result = { text: NONE };
        if (yes) {
          a.busy = true;
          result = await give(a.sid, tab, () => ask === a);
        }
        settle(a, result);
        return result;
      },
      // "Let Claude use this tab": answers an open request, else keeps the offer for the next one (5 minutes).
      async offer(tab) {
        if (ask) return (await api.answer(tab, true))?.tab ? 'answered' : 'refused';
        if ((await eligible(tab)) !== 'ok') return 'refused';
        drop();
        held = { tab, timer: setTimeout(drop, heldMs) };
        changed();
        return 'held';
      },
      // A tab closed, or the user stopped sharing it: an offer for it ends.
      release(tabId) { if (held?.tab.id === tabId) drop(); },
      cancel(sid) { if (ask?.sid === sid) settle(ask, { text: NONE }); },
      reset() {
        if (ask) settle(ask, { text: NONE });
        drop();
      },
      state: () => ({ ask: ask ? { sid: ask.sid, hint: ask.hint } : null, held: held?.tab.id ?? null }),
    };
    return api;
  }

  return { create };
})();
