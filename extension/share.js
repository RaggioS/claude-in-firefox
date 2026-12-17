// Tab sharing for request_user_tab. One request is open at a time, across sessions, and only the extension's own UI
// (toolbar popup, toolbar menu) answers it: nothing a page, the host or the model sends can. The texts are Claude in
// Chrome 1.0.112's. Plain script (no modules) so the background page and node tests can both load it.
var CifShare = (() => {
  const NONE = 'No tab was shared.';
  const BLOCKED = "The user chose a tab on a site you can't use.";
  const BUSY = `${NONE} Another Claude session is already asking the user for a tab, so a tab they share now goes there. Tell the user, and don't retry.`;

  // eligible(tab) -> 'ok' | 'blocked' | 'refused' for the { id, url } the user saw; grant(sid, tab) shares it and throws
  // when it cannot; changed() runs after every state change and asked() when a request opens. A tab the user offered
  // before any request goes to the next request without a question only while solo() says that one session exists
  // and the request comes from a session that existed at the offer (sessions() lists the live ones).
  function create({ eligible, grant, changed, asked, solo = () => true, sessions = () => [], askMs = 110000, heldMs = 300000 }) {
    let ask = null; // { id, sid, key, hint, resolve, timer, busy, expired }
    let held = null; // { tab, sids, timer }: a tab the user offered from the toolbar menu before Claude asked
    let count = 0;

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
    // Resolves the answer for Claude, or null when the tab is not one that can be shared (the user may choose another).
    // `open()` is false once the request ended (Stop, session end) while the verdict was awaited: nothing is shared then.
    async function give(sid, tab, open = () => true) {
      const verdict = await eligible(tab);
      if (!open()) return { text: NONE };
      if (verdict === 'blocked') return { text: BLOCKED };
      if (verdict !== 'ok') return null;
      try { await grant(sid, tab); } catch { return { text: NONE }; }
      return { tab };
    }
    const busy = (sid) => ({ text: ask.sid === sid ? NONE : BUSY });

    const api = {
      // Resolves { tab } when the user shared one, else { text } in Chrome's words. `key` names the call, for cancelKey.
      async request(sid, hint, key) {
        if (ask) return busy(sid);
        if (held && solo() && (!held.sids.length || held.sids.includes(sid))) {
          const { tab } = held;
          drop();
          const r = await give(sid, tab);
          if (r) return r.tab ? { ...r, offered: true } : r;
          if (ask) return busy(sid);
        }
        return new Promise((resolve) => {
          const a = { id: ++count, sid, key, hint, resolve, busy: false };
          // An answer being checked ends the request itself; if that finds no tab to share, the time is already up.
          a.timer = setTimeout(() => { a.expired = true; if (!a.busy) settle(a, { text: NONE }); }, askMs);
          ask = a;
          changed();
          asked();
        });
      },
      // The user's answer to request `id`, from the extension's own UI: `tab` is the { id, url } they saw. Resolves what
      // Claude gets, or null when nothing was decided: no such request, or a tab that cannot be shared (it stays open).
      async answer(id, tab, yes) {
        const a = ask;
        if (!a || a.busy || a.id !== id) return null;
        let result = { text: NONE };
        if (yes) {
          a.busy = true;
          result = await give(a.sid, tab, () => ask === a);
          if (!result) {
            a.busy = false;
            if (a.expired) settle(a, { text: NONE });
            return null;
          }
        }
        settle(a, result);
        return result;
      },
      // "Let Claude use this tab": answers an open request, else keeps the offer for the next one (5 minutes).
      async offer(tab) {
        const verdict = await eligible(tab);
        if (verdict === 'refused') return 'refused';
        if (ask) return (await api.answer(ask.id, tab, true))?.tab ? 'answered' : 'refused';
        if (verdict !== 'ok') return 'refused';
        drop();
        held = { tab, sids: sessions(), timer: setTimeout(drop, heldMs) };
        changed();
        return 'held';
      },
      // A session connected: an offer belongs to the sessions that existed when it was made (to the first one, when none did).
      started(sid) {
        if (!held) return;
        if (!held.sids.length) held.sids = [sid];
        else if (!held.sids.includes(sid)) drop();
      },
      // A tab closed, or the user stopped sharing it: an offer for it ends.
      release(tabId) { if (held?.tab.id === tabId) drop(); },
      dropHeld: drop,
      cancel(sid) { if (ask?.sid === sid) settle(ask, { text: NONE }); },
      cancelKey(key) { if (ask && ask.key === key) settle(ask, { text: NONE }); },
      reset() {
        if (ask) settle(ask, { text: NONE });
        drop();
      },
      state: () => ({ ask: ask ? { id: ask.id, sid: ask.sid, hint: ask.hint } : null, held: held?.tab.id ?? null }),
    };
    return api;
  }

  return { create };
})();
