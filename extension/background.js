'use strict';
// Background page: native host link, per-session tab groups, tool handlers.
// A session is one Claude Code conversation (one MCP connection, identified by sid).
// Result texts follow Claude in Chrome exactly (docs/chrome-parity.md), so switching browsers changes nothing.

const HOST = 'claude_in_firefox';
const IDLE_MS = 15 * 60 * 1000;
const TOOL_TIMEOUT_MS = 40000;
const MAX_EDGE = 1568; // longest screenshot edge sent to the model
const NET_MAX = 1000;
const SHOT_TTL_MS = 5 * 60 * 1000; // screenshots kept for upload_image (Chrome: "expire a few minutes after capture")
const SHOT_MAX = 20;
const STASH_MAX = 14.5 * 1024 * 1024; // base64 chars of pending file_upload data per session (10 MB raw = 13.4 MiB)
const IMAGE_BUDGET = 24 * 1024 * 1024; // base64 bytes of images in one result
const RESULT_MAX = 48 * 1024 * 1024; // whole result; the MCP side accepts 64 MB lines
const INTERNAL = "Can't interact with browser-internal or unparseable URLs. Navigate to a web page first.";
const NUDGE = '<system-reminder>You used a single tool call this turn. Prefer browser_batch to execute multiple actions in one call — it is significantly faster. Batch your next sequence of clicks, types, navigations, and screenshots together.</system-reminder>';
const CLEANUP = 'Tabs in this group were opened for this task and are yours to clean up: close each with tabs_close_mcp once you no longer need it and before finishing, unless the user asked to see it or wants it kept open. When this Claude Code session ends, Firefox closes the tabs the user never opened: to leave one for the user, tell them to open it.';
const PAGE_CHANGED = 'Security check failed: the page changed while Claude was using it, so the script may already have run and the result was dropped. Re-read the tab state before retrying.';
const FORM_CLOSED = 'Failed to execute form input: the page closed or navigated before the result came back, so the change may or may not have happened. Take a screenshot to check.';
const FORM_NO_ANSWER = "Failed to execute form input: the page gave no answer. It may still be loading or navigating, or a dialog it opened may be waiting. On a checkbox or radio button the change may already have been made: to try again, call form_input, which doesn't click a box that is already set, and don't click the control, since a second click could undo the first. If form_input fails the same way, the person using this browser may need to answer a dialog.";
const FORM_MS = 20000; // a form_input that gets no answer in this time reports FORM_NO_ANSWER
const A11Y = ['content/a11y.js'];
const ACTING_TOOLS = new Set(['computer', 'navigate', 'javascript_tool', 'form_input', 'file_upload', 'upload_image']);
const INPUT = ['content/a11y.js', 'content/input.js'];

let port = null;
let backoff = 500;
let profile = null;
let denyList = [];
// sid -> { tabs: Set<number>, groupId, windowId, lastActive, frame: Map<tabId, scale>, hadTabs, shots: Map,
//          seen: Set<tabId> the user looked at, opened: Map<tabId, time> tabs a session page opened,
//          shared: Set<tabId> tabs the user shared (request_user_tab), ended: Set<tabId> shares that ended }
const sessions = new Map();
const sharedBy = new Map(); // tabId -> sid of the session the user shared it with

// request_user_tab: the user shares a tab of their own, and only the extension's UI answers (toolbar popup or
// menu, see popupCommand and shareMenu): nothing a page, the host or the model sends can.
const share = CifShare.create({
  eligible: shareable,
  grant: grantShare,
  solo: () => sessions.size === 1,
  sessions: () => [...sessions.keys()],
  changed() { updateBadge(); if (!share.state().ask) browser.notifications.clear('cif-ask'); },
  asked() {
    browser.browserAction.openPopup().catch(() => browser.notifications.create('cif-ask', {
      type: 'basic', iconUrl: 'icons/icon.svg', title: 'Claude for Firefox',
      message: 'Claude asks to use one of your tabs. Click here to answer.',
    }).catch(() => {}));
  },
});

// What the user saw is what gets shared: the tab must still be there, on the same site (a page may change its own URL
// while the question is open), and a web page.
async function shareable({ id, url }) {
  const tab = await browser.tabs.get(id).catch(() => null);
  const origin = (u) => { try { return new URL(u).origin; } catch { return null; } };
  if (hold || !tab || !/^https?:/i.test(tab.url) || origin(tab.url) !== origin(url) || isClaudeTab(id) || sharedBy.has(id)) return 'refused';
  return CifPolicy.check(tab.url, denyList) ? 'blocked' : 'ok';
}

function grantShare(sid, { id, url }) {
  const s = sessions.get(sid);
  if (!s || hold) throw new Error('The session ended.');
  s.shared.add(id);
  s.ended.delete(id);
  s.seen.add(id); // the user chose it and is looking at it
  s.lastActive = Date.now();
  sharedBy.set(id, sid);
  topHost.set(id, new URL(url).host);
  showIndicator(id);
  updateBadge();
}

const notify = (message) => browser.notifications.create('cif-note', { type: 'basic', iconUrl: 'icons/icon.svg', title: 'Claude for Firefox', message }).catch(() => {});

browser.menus.create({ id: 'cif-share', title: 'Let Claude use this tab', contexts: ['browser_action'] });
browser.menus.create({ id: 'cif-stop-share', title: 'Stop sharing this tab', contexts: ['browser_action'] });
browser.menus.onClicked.addListener(async ({ menuItemId }, tab) => {
  if (!tab) return;
  if (menuItemId === 'cif-stop-share') {
    const [, s] = sessionOfTab(tab.id);
    if (s?.shared.has(tab.id)) unshare(s, tab.id); else share.release(tab.id);
    return;
  }
  const r = await share.offer({ id: tab.id, url: tab.url });
  if (r === 'refused') notify('This tab can’t be shared with Claude. Try another tab.');
  else if (r === 'held') notify('Ready to share. Ask Claude to use this tab.');
});
// The user's hold on Claude: 'paused' (toolbar Pause) or 'stopped' (Stop in a page or the toolbar). It covers
// every session, also ones that connect later, and only the user lifts it (toolbar Resume). Kept across
// restarts, so neither a reconnect nor any tool call can get around it.
let hold = null;
const HOLD_ERRORS = {
  paused: 'The user paused Claude for Firefox from the toolbar. Wait until the user resumes it, then try again.',
  stopped: 'The user pressed Stop in Firefox. Do not continue in the browser unless the user asks you to. To allow it again, the user must press Resume in the Claude for Firefox toolbar button.',
};
function setHold(value) {
  hold = value;
  if (value) { share.reset(); for (const s of sessions.values()) for (const id of [...s.shared]) unshare(s, id); } // a hold ends every share
  browser.storage.local.set({ hold }).catch(() => {});
  updateBadge();
}
const acted = new Set(); // tabs Claude clicked or typed in since their page loaded (their changes may be unsaved)
const attended = new Set(); // `${tabId}|${url}|${kind}` already signalled to the user
const cancelled = new Map(); // `${sid}:${id}` -> time; timed-out or cancelled calls must not act any more
const queues = new Map(); // sid -> tail promise; one tool call at a time per session
const network = new Map(); // tabId -> request entries, newest last
const topHost = new Map(); // tabId -> host of the top document (network log resets when it changes)
const consoleTabs = new Set(); // tabs where read_console_messages switched console capture on
const navigating = new Set(); // tabs that navigate is loading (dialogs answered meanwhile)
const commitSeq = new Map(); // tabId -> commits so far (a recording frame spanning a commit is dropped)
const navSeq = new Map(); // tabId -> count of navigate calls: tells whether a newer one has started
const navStart = new Map(); // tabId -> time of the last top-level request (network log of the new site starts there)
const actAt = new Map(); // tabId -> time of the last action or navigation by Claude (download attribution)
const attentionUrl = new Map(); // tabId -> URL of a page that needs the user (never recorded)
const audit = [];
const stash = new Map(); // sid -> { t, size, files: Map<key, string[]> } file_upload bytes sent ahead of the call
const pairs = new Map(); // notification id -> { sid, id } switch_browser requests waiting for a click
const ownDownloads = new Set(); // download ids of exported recordings
const downloads = new Map(); // download id -> sid, for downloads started by session tabs

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const textBlock = (t) => ({ type: 'text', text: t });
const imageBlock = (data) => ({ type: 'image', mimeType: 'image/jpeg', data });
// save_to_disk: a lossless PNG of the same view that only the MCP side sees. It writes the file, names it in the
// result and drops the block, so the model gets the path and not the bytes twice.
const savedBlock = (data) => ({ type: 'image', mimeType: 'image/png', data, save: true });

// ---------- native host link ----------

async function init() {
  const s = await browser.storage.local.get(['profileId', 'label', 'denyList', 'denyListRev', 'audit', 'hold', 'groups']);
  hold = HOLD_ERRORS[s.hold] ? s.hold : null;
  updateBadge(); // a hold kept from before the restart shows at once
  profile = { profileId: s.profileId || crypto.randomUUID(), label: s.label || 'Firefox' };
  denyList = s.denyList ? CifPolicy.upgrade(s.denyList, s.denyListRev) : CifPolicy.STARTER_DENY_LIST;
  audit.push(...(s.audit ?? []));
  await browser.storage.local.set({ ...profile, denyList, denyListRev: CifPolicy.DENY_LIST_REV });
  // Sessions do not outlive a restart, but Firefox restores tab groups: groups Claude made before go back to
  // the user as ordinary tabs (a group the user named "Claude" is left alone).
  // Groups restored later (session restore can run after this) are caught by tabs.onUpdated.
  for (const id of s.groups ?? []) leftoverGroups.add(id);
  for (const g of await browser.tabGroups.query({}).catch(() => [])) {
    if (!leftoverGroups.has(g.id)) continue;
    const tabs = await browser.tabs.query({ groupId: g.id }).catch(() => []);
    if (tabs.length) browser.tabs.ungroup(tabs.map((t) => t.id)).catch(() => {});
  }
  browser.storage.onChanged.addListener((c) => {
    if (c.denyList) denyList = c.denyList.newValue ?? [];
    if (c.label) { profile.label = c.label.newValue || 'Firefox'; port?.postMessage({ type: 'label', label: profile.label }); }
  });
  connect();
}

// The first connectNative after Firefox starts can fail; retry with backoff (also covers host restarts).
function connect() {
  port = browser.runtime.connectNative(HOST);
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    port = null;
    share.reset();
    for (const sid of [...sessions.keys()]) endSession(sid);
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 10000);
  });
  port.postMessage({ type: 'hello', ...profile, version: browser.runtime.getManifest().version });
}

function onHostMessage(msg) {
  if (msg.type === 'ready') backoff = 500;
  else if (msg.type === 'session_end') endSession(msg.sid, { close: true });
  else if (msg.type === 'request') handleRequest(msg);
}

const timeoutError = (name) => new Error(`The "${name}" tool did not respond in time. The page may also be loading or unresponsive, or Firefox may be waiting for the user (an alert, confirm or prompt dialog). Try a lighter operation (e.g., "get_page_text" instead of a screenshot) once. If that also gets no response, ask the user to check that Firefox is open and that nothing in it is waiting for them.`);

async function handleRequest({ sid, id, method, params }) {
  if (method === 'cancel') {
    cancelled.set(`${sid}:${params?.id}`, Date.now());
    share.cancelKey(`${sid}:${params?.id}`); // the host gave up on request_user_tab
    return;
  }
  if (method === 'stash') { port?.postMessage({ type: 'response', sid, id, ...stashChunk(sid, params) }); return; }
  if (method === 'pair') { pairRequest(sid, id); return; }
  const ctx = { sid, key: `${sid}:${id}`, s: null, tabId: null, url: '' };
  const name = params?.name;
  const items = name === 'browser_batch' && Array.isArray(params.input?.actions) ? params.input.actions.length : 1;
  // An export encodes up to 600 frames, and request_user_tab waits 110 s for the user: they get their own, longer
  // deadlines (the MCP side waits 120 s).
  const deadline = Date.now() + ({ gif_creator: 110000, request_user_tab: 115000 }[name] ?? TOOL_TIMEOUT_MS * Math.min(Math.max(items, 1), 15));
  let result, error;
  try {
    if (method !== 'tool') throw new Error(`Unknown method ${method}`);
    // The race settles the queue slot at the deadline even if the page hangs (alert), so later calls
    // still run; the hung call is marked cancelled and ensureLive stops its remaining side effects.
    // request_user_tab only waits for the user and never touches the group or a window: it must not hold the
    // queue, or the session's other calls (sub-agents) would time out behind it.
    const run = () => {
      if (Date.now() >= deadline) { cancelled.set(ctx.key, Date.now()); throw timeoutError(name); }
      return Promise.race([
        runTool(ctx, name, params.input ?? {}, params.host ?? {}),
        sleep(deadline - Date.now()).then(() => { cancelled.set(ctx.key, Date.now()); share.cancelKey(ctx.key); throw timeoutError(name); }),
      ]);
    };
    result = await (name === 'request_user_tab' ? run() : serial(sid, run));
  } catch (e) {
    error = e.message || String(e);
  }
  if (result && JSON.stringify(result).length > RESULT_MAX) {
    result = undefined;
    error = 'The result was too large to return. Ask for less at once (fewer screenshots per browser_batch, a lower limit, or a narrower read_page).';
  }
  port?.postMessage({ type: 'response', sid, id, result, error });
}

function stashChunk(sid, { key, index, data } = {}) {
  if (typeof key !== 'string' || !Number.isInteger(index) || index < 0 || index > 100 || typeof data !== 'string') return { error: 'bad stash chunk' };
  const st = stash.get(sid) ?? { t: Date.now(), size: 0, files: new Map() };
  st.size += data.length;
  if (st.size > STASH_MAX) { stash.delete(sid); return { error: 'The files are too large (10 MB per call).' }; }
  const parts = st.files.get(key) ?? [];
  parts[index] = data;
  st.files.set(key, parts);
  st.t = Date.now();
  stash.set(sid, st);
  return { result: true };
}

// Takes the stashed files of a file_upload call (each one only once).
function dropStash(sid, lists) {
  const st = stash.get(sid);
  if (!st) return;
  for (const list of lists) for (const f of Array.isArray(list) ? list : []) {
    const parts = st.files.get(f?.key);
    if (!parts) continue;
    st.size -= parts.reduce((n, p) => n + (p?.length ?? 0), 0);
    st.files.delete(f.key);
  }
  if (!st.files.size) stash.delete(sid);
}

function takeFiles(sid, list) {
  const st = stash.get(sid);
  const out = [];
  for (const f of Array.isArray(list) ? list : []) {
    const parts = st?.files.get(f.key);
    if (!parts || parts.length !== f.chunks || parts.includes(undefined)) throw new Error('The file data did not arrive. Try the upload again.');
    st.files.delete(f.key);
    st.size -= parts.reduce((n, p) => n + p.length, 0);
    out.push({ name: String(f.name).slice(0, 200), type: String(f.type).slice(0, 100), size: Number(f.size) || 0, b64: parts.join('') });
  }
  if (st && !st.files.size) stash.delete(sid);
  return out;
}

// switch_browser: a notification in this Firefox; clicking it answers the request (the first browser wins,
// the MCP side closes the others, which ends their request here).
function pairRequest(sid, id) {
  const nid = `cif-pair-${crypto.randomUUID()}`;
  pairs.set(nid, { sid, id });
  browser.notifications.create(nid, {
    type: 'basic', iconUrl: 'icons/icon.svg', title: 'Claude for Firefox',
    message: `Claude Code wants to use a browser. Click here to use this one (${profile.label}).`,
  }).catch(() => pairs.delete(nid));
}

browser.notifications.onClicked.addListener((nid) => {
  // "Page needs you": the user's click brings Claude's background tab to the front.
  const attention = /^cif-attention-(\d+)$/.exec(nid);
  if (attention) {
    const tabId = Number(attention[1]);
    browser.notifications.clear(nid);
    browser.tabs.update(tabId, { active: true })
      .then((t) => browser.windows.update(t.windowId, { focused: true })).catch(() => {});
    return;
  }
  if (nid === 'cif-ask') {
    browser.notifications.clear(nid);
    browser.windows.getLastFocused().then((w) => browser.windows.update(w.id, { focused: true })).then(() => browser.browserAction.openPopup()).catch(() => {});
    return;
  }
  const p = pairs.get(nid);
  if (!p) return;
  pairs.delete(nid);
  browser.notifications.clear(nid);
  port?.postMessage({ type: 'response', sid: p.sid, id: p.id, result: { label: profile.label } });
});

// Parallel calls of one session (e.g. two tabs_create_mcp) would race on the session window and group.
function serial(sid, fn) {
  const run = (queues.get(sid) ?? Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  queues.set(sid, tail);
  tail.then(() => { if (queues.get(sid) === tail) queues.delete(sid); });
  return run;
}

// Called right before every side effect: the session may have ended, been stopped, or this call timed out.
function ensureLive(ctx) {
  if (hold === 'paused') throw new Error(HOLD_ERRORS.paused);
  if (sessions.get(ctx.sid) !== ctx.s || hold || cancelled.has(ctx.key)) {
    throw new Error('Cancelled: the session ended, the user pressed Stop, or the call timed out.');
  }
}

// ---------- sessions ----------

function session(sid) {
  let s = sessions.get(sid);
  if (!s) {
    s = { tabs: new Set(), groupId: null, windowId: null, lastActive: Date.now(), frame: new Map(), hadTabs: false, shots: new Map(), seen: new Set(), opened: new Map(), shared: new Set(), ended: new Set() };
    sessions.set(sid, s);
    share.started(sid);
    syncNetwork();
  }
  s.lastActive = Date.now();
  updateBadge();
  return s;
}

// When Claude Code ends the conversation (close: true), tabs the user never looked at close: Claude's work
// there is over. Every other tab goes back to the user as an ordinary tab, without anything of Claude in the
// page. Tabs that wait for the user (login, CAPTCHA, payment) always stay. Stop and a lost native host keep
// all tabs: the user can see where Claude was.
function endSession(sid, { close = false } = {}) {
  stash.delete(sid);
  share.cancel(sid);
  share.dropHeld(); // an offer belongs to the sessions that were there when the user made it
  for (const [nid, p] of pairs) if (p.sid === sid) { pairs.delete(nid); browser.notifications.clear(nid); }
  const s = sessions.get(sid);
  if (!s) return;
  sessions.delete(sid);
  recStop(s);
  s.rec = null;
  for (const tabId of [...s.shared]) unshare(s, tabId); // the user's own tabs stay open, as they were
  for (const tabId of s.tabs) {
    if (close && !s.seen.has(tabId) && !attentionUrl.has(tabId)) browser.tabs.remove(tabId).catch(() => releaseTab(tabId));
    else releaseTab(tabId);
  }
  syncNetwork();
  updateBadge();
}

// A tab leaves Claude: no indicator, cursor, page hooks or logs stay, and it is an ordinary tab again.
function releaseTab(tabId) {
  cleanTab(tabId);
  browser.tabs.ungroup([tabId]).catch(() => {});
}

// What Claude put into a tab, taken out again (a tab the user shared never leaves its own tab group).
function cleanTab(tabId) {
  removeIndicator(tabId);
  dropEarlyHooks(tabId);
  network.delete(tabId);
  consoleTabs.delete(tabId);
  browser.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => { globalThis.__cifCursor?.remove(); globalThis.__cifHooks?.uninstall(); },
  }).catch(() => {});
}

// The user's tab is theirs alone again, without anything of Claude in it.
function unshare(s, tabId) {
  s.shared.delete(tabId);
  s.ended.add(tabId);
  sharedBy.delete(tabId);
  share.release(tabId);
  cleanTab(tabId);
  updateBadge();
}

function stopAll() {
  setHold('stopped');
  for (const sid of [...sessions.keys()]) endSession(sid);
}

// The session a tab works for: its own tab or a tab the user shared with it.
function sessionOfTab(tabId) {
  for (const [sid, s] of sessions) if (s.tabs.has(tabId) || s.shared.has(tabId)) return [sid, s];
  return [];
}

// Claude's own tab (in its group), not a tab of the user's that was shared.
const isClaudeTab = (tabId) => [...sessions.values()].some((s) => s.tabs.has(tabId));

function updateBadge() {
  const n = sessions.size;
  const asking = share.state().ask != null;
  browser.browserAction.setBadgeText({ text: hold === 'paused' ? '⏸' : hold === 'stopped' ? '■' : asking ? '?' : n ? String(n) : '' });
  browser.browserAction.setBadgeBackgroundColor({ color: '#d97757' });
  browser.browserAction.setTitle({ title: asking ? 'Claude for Firefox — Claude asks to use a tab' : n ? `Claude for Firefox — ${n} active session${n > 1 ? 's' : ''}` : 'Claude for Firefox — idle' });
}

setInterval(() => {
  const now = Date.now();
  for (const [sid, s] of sessions) {
    // Idle: tabs the user uses go back to them, so Claude does not keep reading them. Claude's other tabs
    // stay until Claude Code ends the session (or Stop): Claude may come back to them.
    if (now - s.lastActive > IDLE_MS) {
      for (const id of [...s.tabs]) if (s.seen.has(id)) { s.tabs.delete(id); releaseTab(id); }
      for (const id of [...s.shared]) unshare(s, id);
      if (!s.tabs.size) endSession(sid);
      syncNetwork();
    }
    for (const [id, shot] of s.shots) if (now - shot.t > SHOT_TTL_MS) s.shots.delete(id);
  }
  for (const [sid, st] of stash) if (now - st.t > 2 * 60000) stash.delete(sid);
  for (const [key, t] of cancelled) if (now - t > 5 * 60000) cancelled.delete(key);
}, 60000);

browser.tabs.onRemoved.addListener((tabId) => {
  for (const s of sessions.values()) {
    s.tabs.delete(tabId);
    s.frame.delete(tabId);
    s.opened.delete(tabId);
    if (s.shared.delete(tabId)) s.ended.add(tabId);
  }
  sharedBy.delete(tabId);
  share.release(tabId);
  network.delete(tabId);
  topHost.delete(tabId);
  consoleTabs.delete(tabId);
  for (const m of [commitSeq, navStart, actAt, attentionUrl, earlyGen, navSeq]) m.delete(tabId);
  acted.delete(tabId);
  dropEarlyHooks(tabId);
});

// Claude works in background tabs of the user's window. A tab or window that a Claude page opens by itself
// (target=_blank, window.open) must not take the user's view: the user's tab or window comes back at once.
const lastSwitch = new Map(); // windowId -> { tabId, previousTabId } of the latest tab switch
let focus = [null, null]; // the previously and the currently focused window
let openingAt = 0; // when Claude last opened a window
const acting = new Map(); // tabId -> number of Claude's page actions running there

browser.windows.onRemoved.addListener((windowId) => lastSwitch.delete(windowId));

const justOpened = (s, tabId) => Date.now() - (s.opened.get(tabId) ?? 0) < 500;

// Gives the user their tab back, unless they moved on in the meantime.
async function keepUserTab(s, tabId, previousTabId) {
  if (previousTabId != null && !isClaudeTab(previousTabId)) {
    if ((await browser.tabs.get(tabId).catch(() => null))?.active) browser.tabs.update(previousTabId, { active: true }).catch(() => {});
  } else if (s.seen.has(previousTabId)) s.seen.add(tabId); // the user was watching Claude's tab
}

// Tabs opened from a session tab belong to that session when Claude opened them: from a tab the user never
// looked at, or during an action of Claude there. A tab the user opens from a Claude tab they are reading
// (ctrl-click, middle click) stays theirs.
browser.tabs.onCreated.addListener((tab) => {
  const [, s] = sessionOfTab(tab.openerTabId);
  if (!s || (s.seen.has(tab.openerTabId) && !acting.has(tab.openerTabId))) return;
  s.tabs.add(tab.id);
  // Opened while the user is reading the opener: it may be the user's own middle click, so it is given back.
  if (s.seen.has(tab.openerTabId)) s.seen.add(tab.id);
  s.opened.set(tab.id, Date.now());
  // Firefox selects such a tab, or focuses a new window, right before or right after reporting it.
  setTimeout(async () => {
    const t = await browser.tabs.get(tab.id).catch(() => null);
    if (!t) return;
    const sw = lastSwitch.get(t.windowId);
    if (t.active && sw?.tabId === t.id) keepUserTab(s, t.id, sw.previousTabId);
    const [prev, cur] = focus;
    if (cur === t.windowId && prev != null && prev !== cur && (await browser.tabs.query({ windowId: t.windowId })).length === 1) {
      browser.windows.update(prev, { focused: true }).catch(() => {});
    }
  }, 150);
  if (s.groupId != null) browser.tabs.group({ groupId: s.groupId, tabIds: [tab.id] }).then(() => expandGroup(s.groupId), () => {});
});

// Any other activation of a session tab is the user's own click: the user has seen it.
browser.tabs.onActivated.addListener(({ tabId, previousTabId, windowId }) => {
  lastSwitch.set(windowId, { tabId, previousTabId });
  const [, s] = sessionOfTab(tabId);
  if (!s) return;
  if (justOpened(s, tabId)) keepUserTab(s, tabId, previousTabId);
  else if (Date.now() - openingAt >= 1000) s.seen.add(tabId); // not Firefox selecting it in a window Claude opens
});

// The user pins a Claude tab or takes it out of the group: it is theirs now.
browser.tabs.onUpdated.addListener((tabId, change) => {
  if (leftoverGroups.has(change.groupId)) { browser.tabs.ungroup([tabId]).catch(() => {}); return; }
  if (change.pinned === undefined && change.groupId !== -1) return;
  const [, s] = sessionOfTab(tabId);
  if (s && !justOpened(s, tabId)) s.seen.add(tabId);
});

// A window of its own (no normal window was open, or resize_window): the user looks at it by focusing it.
browser.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === browser.windows.WINDOW_ID_NONE) return;
  focus = [focus[1], windowId];
  if (Date.now() - openingAt < 1000) return; // Firefox focusing a window Claude opens
  const [tab] = await browser.tabs.query({ windowId, active: true }).catch(() => []);
  const s = tab && sessionOfTab(tab.id)[1];
  if (s && !justOpened(s, tab.id)) s.seen.add(tab.id);
});

const isWeb = (url) => /^(https?|data):/i.test(url ?? '');
const deniedWeb = (url) => /^https?:/i.test(url ?? '') && CifPolicy.check(url, denyList);
// Deny-list match on the host of any URL (ws:, wss:, ftp: included); null when allowed or hostless.
function deniedHost(url) {
  let host = '';
  try { host = new URL(url).hostname; } catch {}
  return host ? CifPolicy.check(`https://${host}/`, denyList) : null;
}

// Every commit in a session tab: leave denied sites at once (also late JS/meta redirects), reset the
// network log on a new site (if no request did already), and install the page hooks as early as possible.
browser.webNavigation.onCommitted.addListener(({ tabId, frameId, url }) => {
  if (!sessionOfTab(tabId)[1]) return;
  commitSeq.set(tabId, (commitSeq.get(tabId) ?? 0) + 1);
  if (frameId === 0) { dropEarlyHooks(tabId); acted.delete(tabId); }
  if (frameId === 0 && deniedWeb(url)) {
    // The user's own shared tab is never sent to about:blank: Claude just loses it.
    const [, s] = sessionOfTab(tabId);
    if (s.shared.has(tabId)) unshare(s, tabId); else browser.tabs.update(tabId, { url: 'about:blank' }).catch(() => {});
    return;
  }
  if (frameId !== 0) return;
  let host = '';
  try { host = new URL(url).host; } catch {}
  if (topHost.get(tabId) !== host) network.set(tabId, (network.get(tabId) ?? []).filter((e) => e.t >= (navStart.get(tabId) ?? Infinity)));
  // The user moved their shared tab to another site themselves: that is not what they shared.
  const [, owner] = sessionOfTab(tabId);
  if (owner.shared.has(tabId) && topHost.get(tabId) !== host && !acting.has(tabId) && !navigating.has(tabId)) { unshare(owner, tabId); return; }
  topHost.set(tabId, host);
  if (/^https?:/i.test(url) && !CifPolicy.check(url, denyList)) injectHooks(tabId, 0, { console: consoleTabs.has(tabId), answer: answerLoads(tabId) });
});

// Dialogs of a page that loads while Claude works in the tab (navigate, or a click that loads a page)
// are answered too; otherwise a load-time alert() would hold the page until the user closes it.
function answerLoads(tabId) {
  const s = sessionOfTab(tabId)[1];
  return navigating.has(tabId) || (s?.busy ?? 0) > 0;
}

// Hooks must be in place before the page's first script, which the commit event cannot guarantee. So a
// top-level request of a session tab that loads while Claude works waits (blocking webRequest) until a
// document_start content script for exactly that URL is registered; it goes at the commit, a redirect,
// an error, a download, or after 30 s, whichever comes first.
// ponytail: Firefox registrations cannot be limited to one tab, so the same URL loading in another tab
// during those few ms gets the hooks too; they only dismiss (never accept) its load-time dialogs, and the
// commit handler below closes the window there. Console capture is never part of the registration.
const earlyHooks = new Map(); // tabId -> { reg, url, timer }
const earlyGen = new Map(); // tabId -> generation: a registration that resolves after a newer request is dropped
async function onTopRequest(d) {
  if (d.tabId < 0 || !sessionOfTab(d.tabId)[1]) return {};
  dropEarlyHooks(d.tabId);
  if (!/^https?:/i.test(d.url) || CifPolicy.check(d.url, denyList) || !answerLoads(d.tabId)) return {};
  const gen = earlyGen.get(d.tabId);
  const u = new URL(d.url);
  u.hash = '';
  // Match patterns have no port and treat * as a wildcard: both only widen the match, never narrow it.
  const pattern = `${u.protocol}//${u.hostname}${u.pathname}${u.search}`;
  try {
    const reg = await browser.contentScripts.register({
      matches: [pattern], runAt: 'document_start', allFrames: false,
      js: [{ file: 'content/page-hooks.js' }, { code: 'globalThis.__cifHooks.open(false, null, 30000);' }],
    });
    if (earlyGen.get(d.tabId) !== gen) { reg.unregister().catch(() => {}); return {}; }
    const timer = setTimeout(() => { if (earlyHooks.get(d.tabId)?.reg === reg) dropEarlyHooks(d.tabId); }, 30000);
    earlyHooks.set(d.tabId, { reg, url: u.href, timer });
  } catch {}
  return {};
}

function dropEarlyHooks(tabId) {
  earlyGen.set(tabId, (earlyGen.get(tabId) ?? 0) + 1); // also voids a registration still in progress
  const e = earlyHooks.get(tabId);
  if (!e) return;
  earlyHooks.delete(tabId);
  clearTimeout(e.timer);
  e.reg.unregister().catch(() => {});
}

const dropOnEnd = (d) => { if (d.tabId >= 0) dropEarlyHooks(d.tabId); };

// Firefox shows JSON documents in its built-in viewer, a privileged page no extension can read. In session
// tabs they arrive as plain text instead, which Firefox shows raw like Chrome does.
const JSON_TYPE = /^\s*(application|text)\/([\w.-]+\+)?(x-)?json\s*(;|$)/i;
function onTopHeaders(d) {
  if (d.tabId < 0 || !sessionOfTab(d.tabId)[1] || sharedBy.has(d.tabId)) return {}; // the user's own tab keeps Firefox's JSON viewer
  const h = d.responseHeaders?.find((x) => x.name.toLowerCase() === 'content-type');
  if (!h || !JSON_TYPE.test(h.value ?? '')) return {};
  // JSON is UTF-8 by definition (RFC 8259); as bare text/plain Firefox would decode it with its legacy fallback.
  h.value = h.value.replace(/^[^;]*/, 'text/plain') + (/;\s*charset\s*=/i.test(h.value) ? '' : '; charset=utf-8');
  return { responseHeaders: d.responseHeaders };
}

// Another tab committed a page while a registration was live: close any dialog window it opened there.
browser.webNavigation.onCommitted.addListener(({ tabId, frameId, url }) => {
  if (frameId !== 0 || !earlyHooks.size || sessionOfTab(tabId)[1]) return;
  const bare = url.replace(/#.*$/, '');
  if (![...earlyHooks.values()].some((e) => e.url === bare)) return;
  browser.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: () => globalThis.__cifHooks?.close() }).catch(() => {});
});

// New document in a session tab: put the indicator back.
browser.webNavigation.onCompleted.addListener(({ tabId, frameId, url }) => {
  if (frameId !== 0 || !sessionOfTab(tabId)[1] || !isWeb(url) || CifPolicy.check(url, denyList)) return;
  showIndicator(tabId);
  if (!acting.has(tabId) && !navigating.has(tabId) && !sessionOfTab(tabId)[1].shared.has(tabId)) lateAttention(tabId); // the user's own tab: their navigation, not Claude's
});

// A page that needs the user can load after the action that caused it returned (a redirect from a timer, a
// slow login): the session's next tool result carries the note, so the model still asks the user.
async function lateAttention(tabId) {
  const [sid, s] = sessionOfTab(tabId);
  try {
    const kind = await agent({ sid, s }, tabId, 'attention');
    const note = await attend(await browser.tabs.get(tabId), kind);
    if (note) (s.pending ??= []).push(`Tab ${tabId} loaded a new page meanwhile.${note.replace(/^\n\n/, ' ')}`);
  } catch {}
}

// Files a session tab downloads, for list_downloads: only right after Claude acted in that tab, and only
// when the tab itself requested the file (its network log) or made it (blob:/data: of its page). The
// user's own downloads, even from the same site in other tabs, are never listed.
browser.downloads.onCreated.addListener(async (d) => {
  for (const [tabId, e] of earlyHooks) if (e.url === d.url) dropEarlyHooks(tabId); // a download never commits
  if (!sessions.size || ownDownloads.has(d.id)) return;
  const origin = (u) => { try { const o = new URL(u).origin; return o === 'null' ? null : o; } catch { return null; } };
  for (const [sid, s] of sessions) {
    for (const t of await allTabs(s)) {
      if (Date.now() - (actAt.get(t.id) ?? 0) > 15000 || (s.shared.has(t.id) && !acting.has(t.id))) continue; // a shared tab: the user's own downloads there are theirs
      const made = /^(blob|data):/i.test(d.url) && (origin(d.url) === origin(t.url) || /^data:/i.test(d.url));
      const requested = (network.get(t.id) ?? []).some((e) => e.url === redactUrl(d.url) || (d.finalUrl && e.url === redactUrl(d.finalUrl)));
      if (!made && !requested) continue;
      downloads.set(d.id, sid);
      if (downloads.size > 200) downloads.delete(downloads.keys().next().value);
      return;
    }
  }
});

// Local paths are shown from the home folder on (~/Downloads/x), without the account name.
const shortPath = (p) => String(p ?? '').replace(/^\/(Users|home)\/[^/]+\//, '~/').replace(/^[A-Za-z]:\\Users\\[^\\]+\\/, '~\\');

const POPUP_URL = browser.runtime.getURL('popup.html');

browser.runtime.onMessage.addListener((msg, sender) => {
  // The user clicked or typed in a session tab (trusted input, seen by the page hooks).
  if (msg?.type === 'seen' && sender.tab) { sessionOfTab(sender.tab.id)[1]?.seen.add(sender.tab.id); return; }
  if (msg?.type === 'stop' && sender.tab) {
    if (sessionOfTab(sender.tab.id)[0]) stopAll();
    return;
  }
  // The toolbar popup: only that extension page (never a tab or a content script) may pause or stop.
  if (msg?.type === 'popup' && !sender.tab && sender.url === POPUP_URL) return popupCommand(msg.cmd, msg.tab, msg.askId);
});

const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ''; } };

// `tab` is the { id, url } the popup showed for "share" and `askId` the request it answers: share.js and shareable()
// check that both are still what the user saw.
async function popupCommand(cmd, tab, askId) {
  if (cmd === 'pause' && !hold) setHold('paused');
  else if (cmd === 'resume') setHold(null);
  else if (cmd === 'stop') stopAll();
  else if (cmd === 'share' && Number.isInteger(tab?.id) && typeof tab.url === 'string') await share.answer(askId, { id: tab.id, url: tab.url }, true);
  else if (cmd === 'decline') await share.answer(askId, null, false);
  updateBadge();
  const list = [];
  for (const [sid, s] of sessions) {
    const tabs = await allTabs(s);
    list.push({ id: sid.slice(0, 8), recording: s.rec?.recording ? s.rec.format : null,
      tabs: tabs.map((t) => ({ title: titleOf(t), host: hostOf(t.url), shared: s.shared.has(t.id) })) });
  }
  let ask = null;
  const asking = share.state().ask;
  if (asking) {
    const [t] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
    ask = { id: asking.id, hint: asking.hint ?? '', project: CifLabels.groupTitle(sessions.get(asking.sid)?.project),
      tab: t && { id: t.id, url: t.url, title: titleOf(t), host: hostOf(t.url), verdict: await shareable(t) } };
  }
  return { hold, connected: port != null, sessions: list, audit: audit.slice(-40).reverse(), ask };
}

// Page hooks (content/page-hooks.js, isolated world); idempotent. `console` switches capture on, `answer`
// opens a dialog window while navigate loads the page.
async function injectHooks(tabId, frameId, { console = false, answer = false } = {}) {
  const target = { tabId, frameIds: [frameId] };
  await browser.scripting.executeScript({ target, files: ['content/page-hooks.js'], injectImmediately: true }).catch(() => {});
  if (console || answer) {
    await browser.scripting.executeScript({
      target, injectImmediately: true, args: [console, answer],
      func: (console, answer) => { if (console) globalThis.__cifHooks?.enableConsole(); if (answer) globalThis.__cifHooks?.open(false, null, 30000); },
    }).catch(() => {});
  }
}

// Does the page ask "Leave site?" when it unloads? Firefox shows that dialog only for pages the user has
// interacted with, and in a background tab it waits for the user, so navigate asks the page's own handlers
// first, like a real unload would: a synthetic beforeunload event whose returnValue the page sets or whose
// default it prevents. With `discard`, a page that asks stops asking, so the navigation goes through.
async function asksToStay(tabId, discard) {
  // `acted`: Claude clicked or typed in this page (Chrome's input counts as a gesture, ours does not).
  const run = browser.scripting.executeScript({
    target: { tabId, frameIds: [0] }, world: 'MAIN', injectImmediately: true, args: [discard, acted.has(tabId)],
    func: (discard, acted) => {
      try {
        if (!acted && !navigator.userActivation?.hasBeenActive) return false; // Firefox would not ask either
        let asked = false;
        const ev = new Event('beforeunload', { cancelable: true });
        Object.defineProperty(ev, 'returnValue', { configurable: true, get: () => !asked, set(v) { if (typeof v === 'string' ? v !== '' : v === false) asked = true; } });
        const own = window.onbeforeunload;
        if (typeof own === 'function') window.onbeforeunload = function (e) { const out = own.call(this, e); if (out != null) asked = true; return out; };
        try { window.dispatchEvent(ev); } finally { if (typeof own === 'function') window.onbeforeunload = own; }
        asked = asked || ev.defaultPrevented;
        if (asked && discard) {
          window.onbeforeunload = null;
          window.addEventListener('beforeunload', (e) => e.stopImmediatePropagation(), true);
        }
        return asked;
      } catch { return false; }
    },
  }).catch(() => []);
  // A page held by a dialog never answers: navigate goes on.
  const [r] = await Promise.race([run, sleep(1500).then(() => [])]);
  return r?.result === true;
}

// A page that opens a dialog while it loads waits for the user. The hooks answer such dialogs when they are in
// place before the page's first script, but Firefox hands a newly registered content script to its content
// processes asynchronously (slow on Windows, issue #6), so a page can be first. Firefox marks a tab that shows
// a dialog with `attention`: only that ends the wait early, never the time a load takes (see extension/load.js).
const STALLED = 'Navigation did not complete: the page stopped responding while loading, most likely because it opened a dialog (alert, confirm, prompt or a login request) that is waiting for the user, and Claude for Firefox could not answer it in time. Ask the user to close the dialog in the tab (it is in the orange Claude tab group), then navigate again.';
async function stalledLoad(tabId, watch, armed) {
  let hits = 0;
  while (!watch.over) {
    await sleep(CifLoad.POLL_MS);
    if (watch.over) break;
    hits = CifLoad.next(hits, await browser.tabs.get(tabId).catch(() => null), armed);
    if (CifLoad.stalled(hits)) return { ok: false, stalled: true };
  }
  return new Promise(() => {}); // the load settled first
}

// Flashes the window and shows a notification: a click opens the tab.
function flashTab(tab) {
  browser.windows.update(tab.windowId, { drawAttention: true }).catch(() => {});
  browser.notifications.create(`cif-attention-${tab.id}`, {
    type: 'basic', iconUrl: 'icons/icon.svg', title: 'Claude for Firefox',
    message: 'A page opened a dialog while loading and is waiting for you. Click here to open the tab and close it.',
  }).catch(() => {});
}

// Closes navigate's dialog window and returns the dialogs it answered. With a document id only that document.
async function closeHooks(tabId, documentId) {
  const [r] = await browser.scripting.executeScript({
    target: documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] },
    func: () => { const h = globalThis.__cifHooks; h?.close(); return h ? h.takeDialogs() : []; },
  }).catch(() => []);
  return r?.result ?? [];
}

async function newGroup(windowId, tabId, project) {
  const g = await browser.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
  await browser.tabGroups.update(g, { title: CifLabels.groupTitle(project), color: 'orange', collapsed: false });
  ourGroups.add(g);
  saveGroups();
  return g;
}

// Ids of the groups Claude made, kept across restarts (Firefox keeps group ids) to give them back after one.
const ourGroups = new Set();
const leftoverGroups = new Set(); // made before the last restart
const saveGroups = () => browser.storage.local.set({ groups: [...ourGroups, ...leftoverGroups] }).catch(() => {});
// A window closing at shutdown keeps its groups for session restore, so they stay listed.
browser.tabGroups.onRemoved.addListener((g, info) => {
  if (info?.isWindowClosing) return;
  if (ourGroups.delete(g.id) | leftoverGroups.delete(g.id)) saveGroups();
});

async function addToGroup(s, tabId) {
  s.tabs.add(tabId);
  s.hadTabs = true;
  // The group disappears when its last tab closes: start a new one.
  s.groupId = s.groupId == null ? await newGroup(s.windowId, tabId, s.project)
    : await browser.tabs.group({ groupId: s.groupId, tabIds: [tabId] }).catch(async () => {
      // The group is still there (Firefox refuses while a private window is in front): keep it, this tab
      // stays ungrouped but is still the session's.
      if (await browser.tabGroups.get(s.groupId).then(() => true, () => false)) return s.groupId;
      return newGroup(s.windowId, tabId, s.project);
    });
  await expandGroup(s.groupId);
}

// A collapsed group hides Claude's tabs from the user: it is opened again whenever Claude adds or acts on a tab.
async function expandGroup(groupId) {
  if (groupId == null || groupId < 0) return;
  try { if ((await browser.tabGroups.get(groupId)).collapsed) await browser.tabGroups.update(groupId, { collapsed: false }); } catch {}
}

// The window the user works in: the last focused normal, non-private one.
// A window that holds Claude's tabs only (resize_window, or no window was open) is not the user's.
async function userWindow() {
  const ok = (w) => w && w.type === 'normal' && !w.incognito && w.tabs.some((t) => !isClaudeTab(t.id));
  const last = await browser.windows.getLastFocused({ windowTypes: ['normal'], populate: true }).catch(() => null);
  if (ok(last)) return last;
  return (await browser.windows.getAll({ windowTypes: ['normal'], populate: true })).find(ok) ?? null;
}

// Firefox ignores focused: false (windows.json: "Opening inactive windows is not supported"): the window
// that had the focus gets it back, and the focus Firefox gives the new window does not count as the user
// looking at it.
async function openWindow(props) {
  const prev = await browser.windows.getLastFocused().catch(() => null);
  openingAt = Date.now();
  const w = await browser.windows.create(props);
  openingAt = Date.now();
  if (prev?.focused && prev.id !== w.id) await browser.windows.update(prev.id, { focused: true }).catch(() => {});
  return w;
}

// A background tab in the user's own window: no new window, and the user stays on their tab.
// Only when no window of the user is open does Claude get a window of its own.
async function createTab(ctx) {
  const { s } = ctx;
  const win = (s.windowId != null && await browser.windows.get(s.windowId).catch(() => null)) || await userWindow();
  let tab;
  ensureLive(ctx);
  if (win) {
    tab = await browser.tabs.create({ windowId: win.id, url: 'about:blank', active: false });
  } else {
    tab = (await openWindow({ url: 'about:blank' })).tabs[0];
  }
  if (s.windowId !== tab.windowId) { s.windowId = tab.windowId; s.groupId = null; }
  await addToGroup(s, tab.id);
  return tab;
}

async function liveTabs(s) {
  const tabs = [];
  for (const id of s.tabs) {
    const t = await browser.tabs.get(id).catch(() => null);
    if (t) tabs.push(t); else s.tabs.delete(id);
  }
  return tabs;
}

// The tabs the user shared with the session, those that still exist.
async function liveShared(s) {
  const tabs = [];
  for (const id of [...s.shared]) {
    const t = await browser.tabs.get(id).catch(() => null);
    if (t) tabs.push(t); else unshare(s, id);
  }
  return tabs;
}

const allTabs = async (s) => [...await liveTabs(s), ...await liveShared(s)];

function titleOf(t) {
  if (t.title && t.title !== t.url) return t.title;
  try { return new URL(t.url).hostname || t.title || ''; } catch { return t.title || ''; }
}

async function tabContext(s, executedOn) {
  const tabs = await allTabs(s);
  return '\n\nTab Context:\n' + (executedOn != null ? `- Executed on tabId: ${executedOn}\n` : '') + '- Available tabs:\n'
    + tabs.map((t) => `  • tabId ${t.id}: "${titleOf(t)}" ("${CifPrivacy.redactUrl(t.url)}")`).join('\n');
}

const tabEntries = async (s) => (await allTabs(s)).map((t) => ({ tabId: t.id, title: titleOf(t), url: CifPrivacy.redactUrl(t.url), ...(s.shared.has(t.id) && { shared: true }) }));

async function contextJson(s) {
  return JSON.stringify({ availableTabs: await tabEntries(s), tabGroupId: s.groupId ?? -1 });
}

// Resolves a session tab and records it on ctx (audit log + indicator use only resolved session tabs).
async function requireTab(ctx, tabId) {
  const { s } = ctx;
  if (typeof tabId !== 'number' || !(s.tabs.has(tabId) || s.shared.has(tabId))) {
    if (s.ended.has(tabId)) throw new Error(`Tab ${tabId} is no longer shared with you. Ask the user to share it again if you still need it.`);
    throw new Error(`Tab ${tabId} is not in Claude's tab group for this session. Tools can only target tabs inside the group. Call tabs_context_mcp to list valid tabs (or create the group with createIfEmpty: true), or tabs_create_mcp to add a tab.`);
  }
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab) { s.tabs.delete(tabId); if (s.shared.has(tabId)) unshare(s, tabId); throw new Error(`Tab ${tabId} no longer exists. Call tabs_context_mcp to list valid tabs.`); }
  ctx.tabId = tabId;
  ctx.url = tab.url;
  if (ourGroups.has(tab.groupId)) expandGroup(tab.groupId);
  return tab;
}

function requireAllowed(url) {
  const why = CifPolicy.check(url, denyList);
  if (why) throw new Error(`Blocked: ${why}`);
}

// Page tools work on web pages only (about:blank of a fresh tab included in "not a page").
function requireWeb(url) {
  if (!isWeb(url)) throw new Error(INTERNAL);
  requireAllowed(url);
}

// ---------- page-side helpers ----------

// Frames that must not be read, captured or driven: on a denied site, or inside such a frame (an
// about:blank/srcdoc/data: child of a denied frame shows that site's content). frameId -> reason.
// Subframe navigations that have not committed yet: getAllFrames still lists the previous document, so a frame
// that is loading a denied site already counts as showing it.
const loadingFrames = new Map(); // tabId -> Map(frameId -> { url, parentFrameId })
browser.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId, parentFrameId, url }) => {
  if (frameId <= 0 || !sessionOfTab(tabId)[1]) return;
  if (!loadingFrames.has(tabId)) loadingFrames.set(tabId, new Map());
  loadingFrames.get(tabId).set(frameId, { url, parentFrameId, t: Date.now() });
});
const frameSettled = ({ tabId, frameId }) => {
  if (frameId === 0) loadingFrames.delete(tabId); // a new top document drops the old one's frames
  else loadingFrames.get(tabId)?.delete(frameId);
};
browser.webNavigation.onCommitted.addListener(frameSettled);
browser.webNavigation.onErrorOccurred.addListener(frameSettled);
browser.tabs.onRemoved.addListener((tabId) => loadingFrames.delete(tabId));

const frameReason = (url) => (/^(about:(blank|srcdoc)|data:)/i.test(url) ? null
  : (deniedHost(url) ?? (/^(https?|data):/i.test(url) ? null : CifPolicy.check(url, denyList))));

async function blockedFrames(tabId) {
  const frames = (await browser.webNavigation.getAllFrames({ tabId })) ?? [];
  // A frame removed while loading never reports back: after a minute its entry no longer blocks.
  const loading = new Map([...(loadingFrames.get(tabId) ?? [])].filter(([, l]) => Date.now() - l.t < 60000));
  const byId = new Map(frames.map((f) => [f.frameId, f]));
  for (const [frameId, l] of loading) if (!byId.has(frameId)) byId.set(frameId, { frameId, ...l });
  const memo = new Map();
  const why = (id, hops = 0) => {
    if (memo.has(id)) return memo.get(id);
    const f = byId.get(id);
    let r = null;
    if (f && id !== 0) {
      r = frameReason(f.url) ?? (loading.has(id) ? frameReason(loading.get(id).url) : null);
      if (!r && hops < 20) r = why(f.parentFrameId, hops + 1);
    }
    memo.set(id, r);
    return r;
  };
  const out = new Map();
  for (const id of byId.keys()) { const r = why(id); if (r) out.set(id, r); }
  return { out, parent: new Map([...byId.values()].map((f) => [f.frameId, f.parentFrameId])) };
}

// Runs an op of content/agent.js (plus the given modules) in one frame. The agent re-checks the deny-list
// against the frame's own location, so a redirect between check and injection cannot slip through; for
// subframes the background also refuses frames below a blocked one.
// `guard` is an error text for actions that may change the page: when the document that answers is not the
// one the call started on, the call may already have run, so it is reported with that text.
async function docIdOf(tabId, frameId) {
  return (await browser.webNavigation.getFrame({ tabId, frameId }).catch(() => null))?.documentId ?? null;
}

async function agent(ctx, tabId, op, args = [], { frameId = 0, files = [], inject = true, guard = null } = {}) {
  ensureLive(ctx);
  if (frameId) {
    const why = (await blockedFrames(tabId)).out.get(frameId);
    if (why) throw new Error(`Blocked: ${why}`);
  }
  let before = guard ? await docIdOf(tabId, frameId) : null;
  if (guard && !before) { await sleep(150); before = await docIdOf(tabId, frameId); } // a frame still loading has no id yet
  // A guarded call names its document: if the page is replaced before the script goes in, Firefox refuses it
  // instead of running it on the new page.
  const target = CifLoad.target(tabId, frameId, before);
  let r;
  let stop = () => {};
  try {
    const run = (async () => {
      if (inject) {
        await browser.scripting.executeScript({ target, files: ['policy.js', ...files, 'content/agent.js'] });
        ensureLive(ctx); // a page dialog can hold the injection past the deadline
      }
      return (await browser.scripting.executeScript({
        target,
        func: (op, args, denyList, frameId) => globalThis.__cifAgent.run(op, args, denyList, frameId),
        args: [op, args, denyList, frameId],
      }))[0];
    })();
    if (before) {
      // A script that never ends in a page that was replaced would leave the call hanging: the new document ends it.
      const replaced = new Promise((_, no) => {
        const onCommit = (d) => { if (d.tabId === tabId && d.frameId === frameId && d.documentId !== before) no(new Error(guard)); };
        browser.webNavigation.onCommitted.addListener(onCommit);
        stop = () => browser.webNavigation.onCommitted.removeListener(onCommit);
      });
      replaced.catch(() => {});
      run.catch(() => {}); // when the new document wins, the old call may still fail later
      r = await Promise.race([run, replaced]);
    } else r = await run;
  } catch (e) {
    // The page was replaced while the script ran (or before it started): the script may already have run.
    if (before && e.message !== guard && !/^(Cancelled|Blocked)/.test(e.message) && (await docIdOf(tabId, frameId)) !== before) throw new Error(guard);
    throw e;
  } finally { stop(); }
  if (before && r?.documentId && r.documentId !== before) throw new Error(guard);
  if (r?.error) throw new Error(String(r.error?.message ?? r.error));
  const out = r?.result;
  if (out?.blocked) throw new Error(`Blocked: ${out.blocked}`);
  if (out?.error) throw new Error(out.error);
  return out?.value;
}

function showIndicator(tabId) {
  browser.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content/indicator.js'] }).catch(() => {});
}

function removeIndicator(tabId) {
  browser.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: () => globalThis.__cifIndicator?.remove() }).catch(() => {});
}

// Only a load that commits after this call counts: a completion event of the previous document can
// still be in flight. A fresh tab's initial about:blank can also commit late: when the target is a real
// URL, about:blank events are ignored. A commit on a denied site ends the wait at once.
function waitForLoad(tabId, { skipBlank = false, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    let committed = false;
    const done = (r) => {
      browser.webNavigation.onCommitted.removeListener(onCommit);
      browser.webNavigation.onCompleted.removeListener(onDone);
      browser.webNavigation.onErrorOccurred.removeListener(onErr);
      clearTimeout(timer);
      resolve(r);
    };
    const mine = (d) => d.tabId === tabId && d.frameId === 0 && !(skipBlank && d.url === 'about:blank');
    const onCommit = (d) => {
      if (!mine(d)) return;
      committed = true;
      const blocked = deniedWeb(d.url);
      if (blocked) done({ ok: false, blocked });
    };
    const onDone = (d) => { if (mine(d) && committed) done({ ok: true }); };
    // NS_BINDING_ABORTED (0x804B0002) also fires when Firefox moves a load to another process; the load goes on.
    const onErr = (d) => { if (mine(d) && !/2152398850|NS_BINDING_ABORTED/.test(d.error)) done({ ok: false, error: `${d.error} (${CifPrivacy.redactUrl(d.url)})` }); };
    const timer = setTimeout(() => done({ ok: false, error: `still loading after ${timeoutMs / 1000} s` }), timeoutMs);
    browser.webNavigation.onCommitted.addListener(onCommit);
    browser.webNavigation.onCompleted.addListener(onDone);
    browser.webNavigation.onErrorOccurred.addListener(onErr);
  });
}

// 'example.com:8080/x' must not be read as scheme 'example.com:'; only known schemes pass through.
function normalizeUrl(url) {
  const u = url.trim();
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(u)) return 'http://' + u;
  if (/^(https?|data|about):/i.test(u)) return u;
  return 'https://' + u;
}

function logAction(ctx, name, input, outcome) {
  let host = '';
  try { host = new URL(ctx.url).hostname; } catch {}
  // Never store typed text or code: only the tool, the action, the outcome and the model's own summary.
  audit.push({ t: Date.now(), sid: ctx.sid.slice(0, 8), tool: name, action: input.action ?? '', outcome,
    summary: String(input.action_summary ?? '').slice(0, 200), host });
  if (audit.length > 500) audit.splice(0, audit.length - 500);
  browser.storage.local.set({ audit });
}

// ---------- screenshots ----------

// Viewport in CSS px. Pages no script can enter (data:, the built-in PDF viewer) fall back to the tab
// size; a deny-list hit or a cancel propagates.
async function viewport(ctx, tab) {
  const size = { w: tab.width, h: tab.height, dpr: devicePixelRatio, sx: 0, sy: 0 };
  if (/^data:/i.test(tab.url)) return size;
  try { return await agent(ctx, tab.id, 'viewport'); }
  catch (e) {
    if (/^(Cancelled|Blocked)/.test(e.message) || (await blockedFrames(tab.id)).out.size) throw e;
    return size;
  }
}

// Coordinate frame = the scale-1 screenshot image; css px = frame px / scale.
async function frameScale(ctx, tab) {
  let f = ctx.s.frame.get(tab.id);
  if (f == null) {
    const vp = await viewport(ctx, tab);
    f = Math.min(1, MAX_EDGE / Math.max(vp.w, vp.h));
    ctx.s.frame.set(tab.id, f);
  }
  return f;
}

// An image shows every visible frame, so a visible frame on a denied site (or another extension's frame,
// e.g. a password manager menu) blocks the capture. Checked before and after capturing.
// Fails closed: a blocked frame counts as visible unless the top document lists its top-level ancestor
// among its own frames and that frame is off screen.
async function requireCapturable(ctx, tabId) {
  const tab = await browser.tabs.get(tabId);
  requireWeb(tab.url);
  const { out, parent } = await blockedFrames(tabId);
  if (!out.size) return;
  const topLevel = (id) => { for (let i = 0; i < 20 && (parent.get(id) ?? 0) > 0; i++) id = parent.get(id); return id; };
  let frames = null;
  if (!/^data:/i.test(tab.url)) frames = await agent(ctx, tabId, 'visibleFrames').catch((e) => { if (/^Cancelled/.test(e.message)) throw e; return null; });
  const hit = [...out].find(([id]) => !frames || !frames.all.includes(topLevel(id)) || frames.visible.includes(topLevel(id)));
  if (hit) throw new Error(`Blocked: a visible frame of this page shows a blocked site (${hit[1]}). Scroll it out of view, or ask the user to do this step.`);
}

// The model sees the page as it is: indicator and cursor are hidden for its screenshots (recordings keep them).
function overlays(tabId, hidden) {
  return browser.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    func: (hidden) => {
      globalThis.__cifIndicator?.setHidden?.(hidden);
      globalThis.__cifCursor?.setHidden(hidden);
      // Two frames so the change is painted before the capture; capped for throttled windows. A background
      // tab paints nothing on its own (captureTab renders it), and its frames and timers wait a second or more.
      if (document.hidden) return;
      return Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), new Promise((r) => setTimeout(r, 120))]);
    },
    args: [hidden],
  }).catch(() => {});
}

async function capture(ctx, tabId, options) {
  await requireCapturable(ctx, tabId);
  await overlays(tabId, true);
  let dataUrl;
  try { dataUrl = await browser.tabs.captureTab(tabId, options); }
  finally { overlays(tabId, false); }
  await requireCapturable(ctx, tabId);
  return dataUrl.slice(dataUrl.indexOf(',') + 1);
}

const clampScale = (v) => Math.min(1, Math.max(0.1, Number(v) || 1));

// Copies a fresh PNG of the same view to the clipboard (the user pastes it elsewhere).
async function copyToClipboard(ctx, tab, options) {
  const png = await capture(ctx, tab.id, { ...options, format: 'png' });
  const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
  await browser.clipboard.setImageData(bytes.buffer, 'png');
  return ' Copied to the clipboard as PNG.';
}

function shotId() {
  const b = crypto.getRandomValues(new Uint8Array(9));
  return 'ss_' + [...b].map((x) => '0123456789abcdefghijklmnopqrstuvwxyz'[x % 36]).join('');
}

// Takes a screenshot; returns { text, data } in Chrome's wording and keeps it for upload_image.
async function screenshot(ctx, tab, scale) {
  const vp = await viewport(ctx, tab);
  const f = Math.min(1, MAX_EDGE / Math.max(vp.w, vp.h));
  ctx.s.frame.set(tab.id, f);
  const fw = Math.round(vp.w * f), fh = Math.round(vp.h * f);
  const data = await capture(ctx, tab.id, { format: 'jpeg', quality: 80, scale: f * scale });
  await recFrame(ctx.s, tab.id, { data, cssWidth: vp.w });
  const id = shotId();
  ctx.s.shots.set(id, { data, t: Date.now() });
  if (ctx.s.shots.size > SHOT_MAX) ctx.s.shots.delete(ctx.s.shots.keys().next().value);
  const w = Math.round(fw * scale), h = Math.round(fh * scale);
  const text = `Successfully captured screenshot (${w}x${h}, jpeg) - ID: ${id}`
    + (scale < 1 ? ` — ${Number(scale.toFixed(2))}-scale view; coordinate frame: ${fw}x${fh}.` : '');
  return { text, data };
}

async function zoom(ctx, tab, region, scale) {
  if (!Array.isArray(region) || region.length !== 4) throw new Error('zoom requires region [x0, y0, x1, y1].');
  const vp = await viewport(ctx, tab);
  const f = await frameScale(ctx, tab);
  const [x0, y0, x1, y1] = region.map((v) => v / f);
  const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
  // captureTab rects are document-relative, regions are viewport-relative.
  const rect = { x: x0 + vp.sx, y: y0 + vp.sy, width: w, height: h };
  const detail = Math.min(vp.dpr, MAX_EDGE / Math.max(w, h)) * scale;
  const data = await capture(ctx, tab.id, { format: 'jpeg', quality: 85, rect, scale: detail });
  return {
    text: `Successfully captured zoomed screenshot of region (${region[0]},${region[1]}) to (${region[2]},${region[3]}) - ${Math.round(w * detail)}x${Math.round(h * detail)} pixels`,
    images: [data], context: 'executed', capture: { rect, scale: detail },
  };
}

// ---------- pointing ----------

const refFrame = (ref) => Number(/^ref_(\d+)_\d+$/.exec(ref ?? '')?.[1] ?? 0);

// Descends from the top frame into the iframe under the point, converting to that frame's coordinates.
async function locate(ctx, tabId, x, y) {
  let frameId = 0;
  for (let i = 0; i < 5; i++) {
    const h = await agent(ctx, tabId, 'hitTest', [x, y], { frameId, files: INPUT });
    if (h?.frameId == null || h.frameId < 0) break;
    ({ frameId, x, y } = h);
  }
  return { frameId, x, y };
}

// Action target from a ref or from frame coordinates.
const notShown = (ref) => new Error(`The element with reference "${ref}" is not shown on the page right now. No mouse event was sent. Read the page again before you retry.`);

// A ref used for a mouse event must be shown (it has a box on the page); Chrome checks again right before sending.
async function pointOf(ctx, tab, ref, coordinate, what = 'coordinate', { mouse = false } = {}) {
  if (ref) {
    const frameId = refFrame(ref);
    const c = await agent(ctx, tab.id, 'center', [ref], { frameId, files: INPUT });
    if (!c) throw new Error(`No element found with reference: "${ref}". The element may have been removed from the page.`);
    if (mouse && !c.shown) throw notShown(ref);
    const top = await topPoint(ctx, tab.id, frameId, c.x, c.y);
    return { frameId, x: c.x, y: c.y, top, label: `on element ${ref}`, hoverLabel: `over element ${ref}` };
  }
  if (!Array.isArray(coordinate) || coordinate.length !== 2) throw new Error(`${what} [x, y] or ref is required for this action.`);
  const f = await frameScale(ctx, tab);
  const p = await locate(ctx, tab.id, coordinate[0] / f, coordinate[1] / f);
  const at = `at (${coordinate[0]}, ${coordinate[1]})`;
  return { ...p, top: { x: coordinate[0] / f, y: coordinate[1] / f }, label: at, hoverLabel: at };
}

// Drops files on the element at a point (or into a file input there). Runs in the page's world: Firefox
// hides DataTransfer files that the extension's world created from the page. The agent call first checks
// the frame against the deny-list; the page step only runs if the frame still shows that document.
async function dropFiles(ctx, tab, p, files) {
  const href = await agent(ctx, tab.id, 'href', [], { frameId: p.frameId });
  ensureLive(ctx);
  const [r] = await browser.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [p.frameId] }, world: 'MAIN', args: [p.x, p.y, files, href],
    func: (x, y, files, href) => {
      if (location.href !== href) return 'The page changed before the drop.';
      // Our overlays are not a drop target: like a real hit test, skip what has pointer-events: none (they carry
      // it !important). The page world cannot see the extension's own references, and a page-set attribute
      // would let it hide elements from the drop. Open shadow roots are entered like input.js does.
      const hit = (root) => root.elementsFromPoint(x, y).find((e) => getComputedStyle(e).pointerEvents !== 'none') ?? null;
      let el = hit(document);
      while (el?.shadowRoot) {
        const inner = hit(el.shadowRoot);
        if (!inner || inner === el) break;
        el = inner;
      }
      if (!el) return `No element at (${Math.round(x)}, ${Math.round(y)}).`;
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(new File([Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))], f.name, { type: f.type }));
      const input = el.closest('input[type="file"]');
      if (input) {
        input.files = dt.files;
        for (const t of ['input', 'change']) input.dispatchEvent(new Event(t, { bubbles: true }));
        return '';
      }
      const init = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, dataTransfer: dt };
      for (const t of ['dragenter', 'dragover', 'drop']) el.dispatchEvent(new DragEvent(t, init));
      return '';
    },
  });
  if (r?.error) throw new Error(String(r.error?.message ?? r.error));
  if (r?.result) throw new Error(r.result);
}

// Right before the mouse event: the ref's element is still shown, and where it is now (the page may have shifted).
async function recheckRef(ctx, tab, ref, p) {
  const c = await Promise.race([
    agent(ctx, tab.id, 'center', [ref], { frameId: p.frameId, files: INPUT }),
    sleep(5000).then(() => 'busy'),
  ]);
  if (c === 'busy') throw new Error('The page is busy or loading. Try again in a moment.');
  if (!c) throw new Error(`No element found with reference: "${ref}". The element may have been removed from the page. No mouse event was sent.`);
  if (!c.shown) throw notShown(ref);
  return c;
}

// Frame that has the keyboard focus (iframes included).
async function focusedFrame(ctx, tabId) {
  let frameId = 0;
  for (let i = 0; i < 5; i++) {
    const id = await agent(ctx, tabId, 'focusedFrame', [], { frameId, files: INPUT });
    if (id == null || id < 0) break;
    frameId = id;
  }
  return frameId;
}

const withNote = (text, note) => (note ? `${text} ${note}` : text);

// Converts a point in a frame to top-frame CSS px (for the visible cursor).
async function topPoint(ctx, tabId, frameId, x, y) {
  if (!frameId) return { x, y };
  const frames = (await browser.webNavigation.getAllFrames({ tabId })) ?? [];
  const parent = new Map(frames.map((f) => [f.frameId, f.parentFrameId]));
  while (frameId > 0) {
    const up = parent.get(frameId) ?? 0;
    const off = await agent(ctx, tabId, 'frameOffset', [frameId], { frameId: up }).catch(() => null);
    if (!off) return null;
    x += off.x;
    y += off.y;
    frameId = up;
  }
  return { x, y };
}

// Moves the visible cursor and shows the action label; never fails the action itself.
async function showCursor(tabId, at, kind, label, to) {
  try {
    await browser.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content/cursor.js'] });
    await browser.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      func: (x, y, kind, label, x2, y2) => globalThis.__cifCursor?.act(x, y, kind, label, x2, y2),
      args: [at?.x ?? null, at?.y ?? null, kind, label, to?.x ?? null, to?.y ?? null],
    });
  } catch {}
}

const SETTLE_MS = 3000;

// After an action: in-flight requests it started, a navigation it caused, then a quiet DOM (all capped).
async function settle(ctx, tabId, frameId, t0) {
  await sleep(120); // webRequest events of requests the action started reach this page asynchronously
  while (Date.now() - t0 < SETTLE_MS && pendingFor(tabId, t0) > 0) await sleep(50);
  for (let t = await browser.tabs.get(tabId).catch(() => null); t?.status === 'loading' && Date.now() - t0 < 2 * SETTLE_MS;) {
    await sleep(100);
    t = await browser.tabs.get(tabId).catch(() => null);
  }
  try {
    const cap = Math.max(300, SETTLE_MS - (Date.now() - t0));
    let inject = true; // once: the polls only ask the page
    // A poll fails when the page navigated: stop polling, the report below injects again.
    const busy = () => agent(ctx, tabId, 'busy', [200], { frameId, files: INPUT, inject })
      .catch((e) => { if (/^(Cancelled|Blocked)/.test(e.message)) throw e; return false; });
    for (const start = Date.now(); Date.now() - start < cap && await busy();) {
      inject = false;
      await sleep(40);
    }
    return await agent(ctx, tabId, 'after', [], { frameId, files: INPUT });
  }
  catch (e) {
    if (/^(Cancelled|Blocked)/.test(e.message)) throw e;
    // The action window ends here too: no dialog answer or timer wrapper stays in the page.
    await browser.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, func: () => globalThis.__cifAgent?.run('reset', [], [], 0) }).catch(() => {});
    return null;
  }
}

// Signals a page that needs the human (login, CAPTCHA, payment): flashes the Claude window and notifies,
// once per tab, page and kind. Returns the note for the model, or ''.
async function attend(tab, kind) {
  if (!kind) return '';
  attentionUrl.set(tab.id, tab.url);
  const key = `${tab.id}|${tab.url}|${kind}`;
  if (attended.has(key)) return '';
  attended.add(key);
  if (attended.size > 500) attended.delete(attended.values().next().value);
  browser.windows.update(tab.windowId, { drawAttention: true }).catch(() => {});
  let host = '';
  try { host = new URL(tab.url).hostname; } catch {}
  browser.notifications.create(`cif-attention-${tab.id}`, {
    type: 'basic', iconUrl: 'icons/icon.svg', title: 'Claude for Firefox',
    message: `${host} shows a ${kind}. If it needs you (credentials, CAPTCHA, payment), click here to open the tab and take over.`,
  }).catch(() => {});
  return `\n\nNote: this page shows a ${kind}. If it needs the user's own credentials, a CAPTCHA or a payment, ask the user to complete this step in Firefox (${isClaudeTab(tab.id) ? 'the tab is in the orange Claude tab group, and the notification opens it' : 'the notification opens the tab'}), then continue.`;
}

function reportText(r, before, after) {
  let t = '';
  if (after && before && after !== before) t += `\n\nThe page navigated to ${CifPrivacy.redactUrl(after)}`;
  for (const d of r?.dialogs ?? []) {
    t += `\n\nThe page opened ${d.type === 'alert' ? 'an' : 'a'} ${d.type} dialog: "${d.message}". It was ${d.answer}.`;
    if (d.type !== 'alert' && d.answer.startsWith('dismissed')) t += ' To accept it, repeat the action with dialog: "accept" (plus dialog_text for a prompt).';
  }
  if (r?.lines?.length) t += `\n\nNew on the page:\n${r.lines.join('\n')}${r.more ? `\n(+${r.more} more: use read_page)` : ''}`;
  return t;
}

// Tabs that a page opened during an action (a link with target=_blank) belong to the session: they join its
// group and the click's text names them, like Chrome's note.
async function openedTabs(s, fromTab, since) {
  // Only tabs this tab opened: another tab of the session may open one at the same moment.
  const ids = [];
  for (const [id, t] of s.opened) {
    if (t < since || id === fromTab || !s.tabs.has(id)) continue;
    const tab = await browser.tabs.get(id).catch(() => null);
    if (tab?.openerTabId !== fromTab) continue;
    ids.push(id);
    if (s.groupId != null && tab.groupId !== s.groupId) await browser.tabs.group({ groupId: s.groupId, tabIds: [id] }).catch(() => {});
  }
  return ids.length ? ` [note: the link opened in a new tab (tab ID ${ids.join(', ')}); pass that tab ID to interact with it]` : '';
}

// Wraps a page action: visible cursor, dialog answer for this action, settle, then a report of what changed.
async function act(ctx, tab, { frameId = 0, at = null, to = null, kind, label }, input, run) {
  const frame = frameId ? await browser.webNavigation.getFrame({ tabId: tab.id, frameId }).catch(() => null) : { url: tab.url };
  if (frame && /^https?:/i.test(frame.url) && !CifPolicy.check(frame.url, denyList)) await injectHooks(tab.id, frameId);
  ensureLive(ctx);
  await showCursor(tab.id, at, kind, input.action_summary || label, to);
  await recFrame(ctx.s, tab.id, { action: { kind, label: input.action_summary || label, x: at?.x, y: at?.y, x2: to?.x, y2: to?.y } });
  const accept = input.dialog === 'accept';
  acted.add(tab.id);
  await agent(ctx, tab.id, 'before', [accept, accept ? input.dialog_text ?? null : null], { frameId, files: INPUT });
  const t0 = Date.now();
  actAt.set(tab.id, t0);
  let note, r;
  try {
    note = await run();
    r = await settle(ctx, tab.id, frameId, t0);
  } catch (e) {
    // The dialog answer and the DOM watch belong to this action only.
    await browser.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, func: () => globalThis.__cifAgent?.run('reset', [], [], 0) }).catch(() => {});
    throw e;
  }
  const now = await browser.tabs.get(tab.id).catch(() => null);
  if (now) ctx.url = now.url;
  return { note, report: reportText(r, tab.url, now?.url) + (now ? await attend(now, r?.attention) : '') };
}

// ---------- network log ----------

let netOn = false;
const pendingReq = new Map(); // requestId -> entry
const NET_FILTER = { urls: ['<all_urls>'] };
// Header values kept in clear; every other value is redacted when captured (credentials never sit in memory).
const SAFE_HEADERS = new Set(['accept', 'accept-encoding', 'accept-language', 'accept-ranges', 'access-control-allow-credentials',
  'access-control-allow-headers', 'access-control-allow-methods', 'access-control-allow-origin', 'access-control-expose-headers',
  'access-control-max-age', 'access-control-request-headers', 'access-control-request-method', 'age', 'cache-control', 'connection',
  'content-disposition', 'content-encoding', 'content-language', 'content-length', 'content-range', 'content-type', 'date', 'dnt',
  'etag', 'expires', 'host', 'if-modified-since', 'if-none-match', 'keep-alive', 'last-modified', 'origin', 'pragma', 'priority',
  'range', 'referrer-policy', 'retry-after', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'sec-fetch-dest', 'sec-fetch-mode',
  'sec-fetch-site', 'sec-fetch-user', 'server', 'strict-transport-security', 'te', 'timing-allow-origin', 'transfer-encoding',
  'upgrade-insecure-requests', 'user-agent', 'vary', 'via', 'x-content-type-options', 'x-frame-options', 'x-requested-with',
  'x-xss-protection']);

// URLs in headers lose query and fragment (OAuth codes, tokens); a URL of a denied site is hidden.
const bareUrl = (v) => (deniedHost(String(v ?? '')) ? '[blocked site]' : String(v ?? '').replace(/[?#].*$/s, ''));

function cleanHeaders(hs) {
  return (hs ?? []).slice(0, 60).map(({ name, value }) => {
    const n = String(name).toLowerCase();
    const v = n === 'location' || n === 'referer' || n === 'content-location' ? bareUrl(value)
      : SAFE_HEADERS.has(n) ? String(value ?? '') : '[redacted]';
    return { name: String(name), value: v.slice(0, 300) };
  });
}

// Secret-looking query parameters (OAuth codes, tokens, signatures) keep their name, not their value; the same
// name rules as in tab lists (extension/privacy.js), in their strict form.
function redactUrl(url) {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    for (const k of [...u.searchParams.keys()]) if (CifPrivacy.secretName(k, true)) u.searchParams.set(k, 'REDACTED');
    if (/token|code|key|secret/i.test(u.hash)) u.hash = '#REDACTED';
    return u.href;
  } catch { return url; }
}

// A request is logged only when neither it, nor the document that made it, nor any frame above that
// document is on the deny-list.
function deniedRequest(d) {
  return [d.url, d.documentUrl, d.originUrl, ...(d.frameAncestors ?? []).map((f) => f.url)].some((u) => u && deniedHost(u));
}

function onNetStart(d) {
  if (d.tabId < 0 || !sessionOfTab(d.tabId)[1] || deniedRequest(d)) return;
  // The log of a new site starts with its own document request (reset at commit, so downloads keep the log).
  if (d.type === 'main_frame') navStart.set(d.tabId, Date.now());
  const list = network.get(d.tabId) ?? [];
  const entry = { tabId: d.tabId, url: redactUrl(d.url), method: d.method, type: d.type, status: null, error: null, req: null, res: null, t: Date.now() };
  list.push(entry);
  if (list.length > NET_MAX) list.shift();
  network.set(d.tabId, list);
  pendingReq.set(d.requestId, entry);
}
const onNetHeaders = (d) => { const e = pendingReq.get(d.requestId); if (e) e.req = cleanHeaders(d.requestHeaders); };
const onNetResponse = (d) => { const e = pendingReq.get(d.requestId); if (e) { e.res = cleanHeaders(d.responseHeaders); e.status = d.statusCode; } };
// The same requestId continues after a redirect: a hop to a denied site ends the entry there.
const onNetRedirect = (d) => {
  const e = pendingReq.get(d.requestId);
  if (e && deniedHost(d.redirectUrl)) { e.error = 'redirected to a blocked site'; e.res = null; pendingReq.delete(d.requestId); }
};
const onNetDone = (d) => { const e = pendingReq.get(d.requestId); if (e) { e.status = d.statusCode; pendingReq.delete(d.requestId); } };
const onNetError = (d) => { const e = pendingReq.get(d.requestId); if (e) { e.error = d.error; pendingReq.delete(d.requestId); } };

// Requests of a tab still in flight that started around or after `since` (older long polls are ignored).
function pendingFor(tabId, since) {
  let n = 0;
  for (const e of pendingReq.values()) if (e.tabId === tabId && e.t >= since - 500) n++;
  return n;
}

// webRequest listeners exist only while a session is active: idle Firefox pays nothing.
function syncNetwork() {
  const want = sessions.size > 0;
  if (want === netOn) return;
  netOn = want;
  const wr = browser.webRequest;
  if (want) {
    wr.onBeforeRequest.addListener(onNetStart, NET_FILTER);
    wr.onBeforeRequest.addListener(onTopRequest, { urls: ['<all_urls>'], types: ['main_frame'] }, ['blocking']);
    wr.onBeforeRedirect.addListener(dropOnEnd, { urls: ['<all_urls>'], types: ['main_frame'] });
    wr.onErrorOccurred.addListener(dropOnEnd, { urls: ['<all_urls>'], types: ['main_frame'] });
    wr.onHeadersReceived.addListener(onTopHeaders, { urls: ['<all_urls>'], types: ['main_frame'] }, ['blocking', 'responseHeaders']);
    wr.onSendHeaders.addListener(onNetHeaders, NET_FILTER, ['requestHeaders']);
    wr.onHeadersReceived.addListener(onNetResponse, NET_FILTER, ['responseHeaders']);
    wr.onBeforeRedirect.addListener(onNetRedirect, NET_FILTER);
    wr.onCompleted.addListener(onNetDone, NET_FILTER);
    wr.onErrorOccurred.addListener(onNetError, NET_FILTER);
  } else {
    for (const tabId of [...earlyHooks.keys()]) dropEarlyHooks(tabId);
    for (const [ev, fn] of [[wr.onBeforeRequest, onNetStart], [wr.onBeforeRequest, onTopRequest], [wr.onBeforeRedirect, dropOnEnd], [wr.onErrorOccurred, dropOnEnd], [wr.onHeadersReceived, onTopHeaders], [wr.onSendHeaders, onNetHeaders], [wr.onHeadersReceived, onNetResponse],
      [wr.onBeforeRedirect, onNetRedirect], [wr.onCompleted, onNetDone], [wr.onErrorOccurred, onNetError]]) ev.removeListener(fn);
    network.clear();
    pendingReq.clear();
  }
}

const headerLines = (title, hs) => (hs?.length ? `\n   ${title}:\n` + hs.map((h) => `     ${h.name}: ${h.value}`).join('\n') : '');

// ---------- tools ----------

// Handlers return { text, images?, extra?, context?: 'executed' | 'plain' | 'none', nudge? } or a ready
// { content, isError } (browser_batch). runTool adds the tab context and the batching nudge like Chrome.
const TOOLS = {
  async tabs_context_mcp(ctx, input) {
    if (input.createIfEmpty && !(await liveTabs(ctx.s)).length) await createTab(ctx);
    if (!(await allTabs(ctx.s)).length) return { text: 'No MCP tab group exists for this session. Use tabs_context_mcp with createIfEmpty: true to create one.', context: 'none' };
    return { text: await contextJson(ctx.s), context: 'plain', nudge: true };
  },

  async tabs_create_mcp(ctx, { url } = {}) {
    if (url != null && (typeof url !== 'string' || !url.trim() || url === 'back' || url === 'forward')) throw new Error('url must be a web address.');
    if (ctx.s.hadTabs && !(await liveTabs(ctx.s)).length) {
      throw new Error("This session's tab group no longer exists (tabs were closed). Call tabs_context_mcp with createIfEmpty: true to create a new one.");
    }
    if (url != null) requireAllowed(normalizeUrl(url)); // a denied site never gets a tab
    const tab = await createTab(ctx);
    ctx.tabId = tab.id;
    const created = `Created new tab. Tab ID: ${tab.id}`;
    if (url == null) return { text: created, context: 'executed', nudge: true };
    try {
      const nav = await TOOLS.navigate(ctx, { url, tabId: tab.id }, { batched: true });
      ctx.tabId = tab.id;
      return { ...nav, text: `${created}\n${nav.text}` };
    } catch (e) {
      throw new Error(`${e.message} (The tab was created: Tab ID ${tab.id}.)`);
    }
  },

  async tabs_close_mcp(ctx, { tabId }) {
    if (tabId == null) throw new Error('Missing required parameter tabId (integer)');
    await requireTab(ctx, tabId);
    ensureLive(ctx);
    if (ctx.s.shared.has(tabId)) {
      unshare(ctx.s, tabId);
      ctx.tabId = null;
      return { text: `Tab ${tabId} is the user's own tab, so it stays open. It is no longer shared, and you can no longer use it.`, context: 'plain' };
    }
    await browser.tabs.remove(tabId);
    ctx.s.tabs.delete(tabId);
    ctx.tabId = null; // gone: no indicator to show
    const left = (await liveTabs(ctx.s)).length;
    return { text: `Closed tab ${tabId}. ${left ? `${left} tab(s) remain.` : 'Group is now empty (auto-removed).'}`, context: 'plain' };
  },

  // The user answers in the extension's own UI (popup or toolbar menu): see share.js.
  async request_user_tab(ctx, { hint } = {}, { batched = false } = {}) {
    if (batched) throw new Error('request_user_tab cannot run inside browser_batch.');
    if (hint != null && typeof hint !== 'string') throw new Error('hint must be a string.');
    // The hint is the model's text, shown to the user in the answer UI: one short line of plain characters.
    const r = await share.request(ctx.sid, hint?.replace(/\p{C}/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) || undefined, ctx.key);
    if (r.tab) ctx.granted = r.tab.id; // runOne ends the share again when this call fails from here on
    if (r.offered) notify(ctx.s.project ? `Shared this tab with Claude · ${ctx.s.project}` : 'Shared this tab with Claude'); // no question was asked: say where it went
    ensureLive(ctx);
    if (!r.tab) return { text: r.text, context: 'none' };
    ctx.tabId = r.tab.id;
    ctx.url = r.tab.url;
    return { content: [
      textBlock(JSON.stringify({ sharedTabId: r.tab.id, availableTabs: await tabEntries(ctx.s) })),
      textBlock("The user shared the tab named by sharedTabId. Don't close it or navigate away from it unless they ask."),
    ] };
  },

  async navigate(ctx, { url, tabId, force }, { batched = false } = {}) {
    if (typeof url !== 'string' || !url.trim()) throw new Error('url must be a non-empty string: a URL, "back" or "forward".');
    const history = url === 'back' || url === 'forward';
    const target = history ? null : normalizeUrl(url);
    let extra;
    if (/^data:/i.test(target ?? '')) throw new Error('Firefox does not let extensions open data: URLs in a tab. Navigate to an http(s) page and build the content with javascript_tool instead.');
    if (target) { ctx.url = target; requireAllowed(target); }
    if (tabId == null) {
      if (history) throw new Error('tabId is required for url "back"/"forward".');
      if (batched) throw new Error('tabId is required for navigate inside browser_batch.');
      if (!(await liveTabs(ctx.s)).length) await createTab(ctx);
      extra = `\nTab context (from front-loaded tabs_context_mcp):\n${await contextJson(ctx.s)}\n${CLEANUP}`;
      tabId = (await liveTabs(ctx.s))[0].id;
    }
    const current = await requireTab(ctx, tabId);
    const own = !ctx.s.tabs.has(tabId); // a tab the user shared: never sent to about:blank, even when sharing ended meanwhile
    if (target) ctx.url = target;
    ensureLive(ctx);
    let discarded = '';
    if (/^https?:/i.test(current.url) && !CifPolicy.check(current.url, denyList) && await asksToStay(tabId, force === true)) {
      if (force !== true) {
        throw new Error(`Navigation was blocked by a "Leave site?" dialog — the page at ${CifPrivacy.redactUrl(current.url)} has unsaved changes. The page is still open and its own leave handlers have run. Either address the unsaved state first, or retry with force: true to discard it and navigate anyway.`);
      }
      discarded = ' (discarded a "Leave site?" dialog — the page had unsaved changes that are now lost)';
    }
    const loaded = waitForLoad(tabId, { skipBlank: target != null && target !== 'about:blank' });
    navigating.add(tabId);
    actAt.set(tabId, Date.now());
    const seq = (navSeq.get(tabId) ?? 0) + 1;
    navSeq.set(tabId, seq);
    // Firefox clears `attention` only when the tab is selected: one already set cannot tell a new dialog.
    const armed = (await browser.tabs.get(tabId).catch(() => null))?.attention !== true;
    let load, dialogs = [];
    const watch = { over: false };
    try {
      if (url === 'back') await browser.tabs.goBack(tabId);
      else if (url === 'forward') await browser.tabs.goForward(tabId);
      else await browser.tabs.update(tabId, { url: target });
      load = await Promise.race([loaded, stalledLoad(tabId, watch, armed)]);
    } finally {
      watch.over = true;
      navigating.delete(tabId);
      // A page held by a dialog never answers: do not wait for it.
      // The hooks of the page that holds the dialog, and only while no newer navigation of this tab has started.
      if (load?.stalled) {
        const doc = await docIdOf(tabId, 0);
        if (doc && navSeq.get(tabId) === seq) closeHooks(tabId, doc).catch(() => {});
      } else if (load?.ok) dialogs = await closeHooks(tabId);
      // A load that timed out may be held by a dialog Firefox does not flag (an active tab, a tab alone in its window): answer within a moment, so the load error still arrives before the tool's own limit.
      else dialogs = await Promise.race([closeHooks(tabId), sleep(3000).then(() => [])]).catch(() => []);
    }
    const tab = await browser.tabs.get(tabId);
    ctx.url = tab.url;
    const blocked = load.blocked || deniedWeb(tab.url);
    if (blocked) {
      // A redirect (or history entry) landed on a denied site: leave it right away. The user's own shared tab stays where it is.
      if (!own) await browser.tabs.update(tabId, { url: 'about:blank' }).catch(() => {});
      else if (ctx.s.shared.has(tabId)) unshare(ctx.s, tabId);
      throw new Error(`Blocked: the page went to a blocked site. ${blocked}`);
    }
    const verb = url === 'back' ? 'Navigated back to' : url === 'forward' ? 'Navigated forward to' : 'Navigated to';
    const shownUrl = CifPrivacy.redactUrl(tab.url);
    let text = (load.ok ? `${verb} ${shownUrl}${discarded}` : load.stalled ? STALLED : `Navigation did not complete (${load.error}). Current page: ${shownUrl}`) + reportText({ dialogs });
    if (load.stalled) flashTab(tab);
    let host = '';
    try { host = new URL(tab.url).hostname; } catch {}
    if (!load.stalled) await recFrame(ctx.s, tabId, { action: { kind: 'navigate', label: `Open ${host || tab.url}` } });
    if (load.ok && isWeb(tab.url)) text += await attend(tab, await agent(ctx, tabId, 'attention').catch(() => null));
    return { text, context: 'executed', nudge: true, extra: extra ? [extra] : [] };
  },

  async computer(ctx, input) {
    const tab = await requireTab(ctx, input.tabId);
    const { action } = input;
    const base = { context: 'executed', nudge: true };
    if (action === 'wait') {
      const d = Math.min(Math.max(Number(input.duration ?? 1), 0), 10);
      await sleep(d * 1000);
      return { ...base, text: `Waited for ${d} second${d === 1 ? '' : 's'}` };
    }
    requireWeb(tab.url);
    switch (action) {
      case 'screenshot': {
        const scale = clampScale(input.scale);
        const shot = await screenshot(ctx, tab, scale);
        const view = { scale: ctx.s.frame.get(tab.id) * scale };
        const copied = input.copy_to_clipboard ? await copyToClipboard(ctx, tab, view) : '';
        const saved = input.save_to_disk ? [await capture(ctx, tab.id, { ...view, format: 'png' })] : [];
        return { text: shot.text + copied, images: [shot.data], saved, context: 'executed' };
      }
      case 'zoom': {
        const r = await zoom(ctx, tab, input.region, clampScale(input.scale));
        if (input.copy_to_clipboard) r.text += await copyToClipboard(ctx, tab, r.capture);
        if (input.save_to_disk) r.saved = [await capture(ctx, tab.id, { ...r.capture, format: 'png' })];
        return r;
      }
      case 'left_click': case 'right_click': case 'double_click': case 'triple_click': {
        const p = await pointOf(ctx, tab, input.ref, input.coordinate, 'coordinate', { mouse: true });
        const count = { double_click: 2, triple_click: 3 }[action] ?? 1;
        const verb = { left_click: 'Clicked', right_click: 'Right-clicked', double_click: 'Double-clicked', triple_click: 'Triple-clicked' }[action];
        const t0 = Date.now();
        const { note, report } = await act(ctx, tab, { frameId: p.frameId, at: p.top, kind: 'click', label: verb.replace('ed', '') }, input, async () => {
          const at = input.ref ? await recheckRef(ctx, tab, input.ref, p) : p;
          return agent(ctx, tab.id, 'click', [at.x, at.y, action === 'right_click' ? 'right' : 'left', count, input.modifiers ?? ''], { frameId: p.frameId, files: INPUT });
        });
        return { ...base, text: withNote(`${verb} ${p.label}`, note) + await openedTabs(ctx.s, tab.id, t0) + report };
      }
      case 'hover': {
        const p = await pointOf(ctx, tab, input.ref, input.coordinate, 'coordinate', { mouse: true });
        const { report } = await act(ctx, tab, { frameId: p.frameId, at: p.top, kind: 'hover', label: 'Hover' }, input, async () => {
          const at = input.ref ? await recheckRef(ctx, tab, input.ref, p) : p;
          return agent(ctx, tab.id, 'hover', [at.x, at.y], { frameId: p.frameId, files: INPUT });
        });
        return { ...base, text: `Hovered ${p.hoverLabel}` + report };
      }
      case 'type': {
        if (typeof input.text !== 'string') throw new Error('text is required for the type action.');
        const frameId = await focusedFrame(ctx, tab.id);
        const { report } = await act(ctx, tab, { frameId, kind: 'type', label: 'Typing…' }, input,
          () => agent(ctx, tab.id, 'type', [input.text], { frameId, files: INPUT }));
        return { ...base, text: `Typed "${input.text}"` + report };
      }
      case 'key': {
        // Texts and checks follow Chrome 1.0.106 (extension/keys.js).
        if (typeof input.text !== 'string' || !input.text) throw new Error('Text parameter must be a non-empty string for key action');
        const repeat = input.repeat ?? 1;
        if (!Number.isInteger(repeat) || repeat < 1) throw new Error('Repeat parameter must be a positive integer');
        if (repeat > 100) throw new Error('Repeat parameter cannot exceed 100');
        const keys = input.text.trim().split(/\s+/).filter(Boolean);
        if (!keys.length) throw new Error('Text parameter must be a non-empty string for key action');
        for (const k of keys) if (CifKeys.pageZoom(k)) throw new Error(CifKeys.zoomError(k));
        let tokens;
        try { tokens = CifKeys.parseKeys(keys); } catch (e) { throw new Error(`Error pressing key: no keys were pressed: ${e.message}`); }
        const spec = keys.join(' ');
        const frameId = await focusedFrame(ctx, tab.id);
        const { note, report } = await act(ctx, tab, { frameId, kind: 'key', label: `Key: ${spec}` }, input,
          () => agent(ctx, tab.id, 'key', [tokens, repeat], { frameId, files: INPUT }));
        const text = `Pressed ${keys.length} key${keys.length === 1 ? '' : 's'}: ${spec}${repeat > 1 ? ` (repeated ${repeat} times)` : ''}`;
        return { ...base, text: withNote(text, note) + report };
      }
      case 'scroll': {
        const dir = input.scroll_direction;
        if (!['up', 'down', 'left', 'right'].includes(dir)) throw new Error('scroll_direction must be up, down, left or right.');
        const amount = Math.min(Math.max(Math.trunc(Number(input.scroll_amount ?? 3)) || 3, 1), 10);
        const p = await pointOf(ctx, tab, input.ref, input.coordinate);
        await showCursor(tab.id, p.top, 'scroll', input.action_summary || `Scroll ${dir}`);
        const note = await agent(ctx, tab.id, 'scroll', [p.x, p.y, dir, amount], { frameId: p.frameId, files: INPUT });
        await sleep(150); // let scroll handlers and lazy content settle before the picture
        const shot = await screenshot(ctx, tab, 1);
        const last = ctx.s.rec?.frames?.at(-1);
        if (last && !last.action) last.action = { kind: 'scroll', label: input.action_summary || `Scroll ${dir}` };
        return { ...base, text: withNote(`Scrolled ${dir} by ${amount} ticks ${p.label}`, note), images: [shot.data] };
      }
      case 'scroll_to': {
        if (!input.ref) throw new Error('ref is required for the scroll_to action.');
        await agent(ctx, tab.id, 'scrollTo', [input.ref], { frameId: refFrame(input.ref), files: INPUT });
        return { ...base, text: `Scrolled to element with reference: ${input.ref}` };
      }
      case 'left_click_drag': {
        if (!Array.isArray(input.start_coordinate) || !Array.isArray(input.coordinate)) throw new Error('left_click_drag requires start_coordinate and coordinate.');
        const f = await frameScale(ctx, tab);
        const [a, b] = [input.start_coordinate, input.coordinate];
        const start = await locate(ctx, tab.id, a[0] / f, a[1] / f);
        // The end point is expressed in the start frame's coordinates (drags stay inside one document).
        const dx = (b[0] - a[0]) / f, dy = (b[1] - a[1]) / f;
        const { report } = await act(ctx, tab, { frameId: start.frameId, at: { x: a[0] / f, y: a[1] / f }, to: { x: b[0] / f, y: b[1] / f }, kind: 'drag', label: 'Drag' }, input,
          () => agent(ctx, tab.id, 'drag', [start.x, start.y, start.x + dx, start.y + dy], { frameId: start.frameId, files: INPUT }));
        return { ...base, text: `Dragged from (${a[0]}, ${a[1]}) to (${b[0]}, ${b[1]})` + report };
      }
      default:
        throw new Error(`Unknown computer action "${action}".`);
    }
  },

  async read_page(ctx, { tabId, filter = 'all', depth = 15, ref_id, max_chars = 50000, grep, ignore_selectors }) {
    const tab = await requireTab(ctx, tabId);
    requireWeb(tab.url);
    let re = null;
    if (grep) { try { re = new RegExp(grep, 'i'); } catch (e) { throw new Error(`Invalid grep regex: ${e.message}`); } }
    const opts = { filter, depth: Math.max(1, Number(depth) || 15), refId: ref_id, ignore: Array.isArray(ignore_selectors) ? ignore_selectors.map(String) : [] };
    let lines = await snapshotFrame(ctx, tab.id, ref_id ? refFrame(ref_id) : 0, opts, 0);
    if (re) lines = grepTree(lines, re);
    const vp = await viewport(ctx, tab);
    let out = lines.join('\n');
    const limit = Math.max(1000, Number(max_chars) || 50000);
    if (out.length > limit) {
      const full = out.length;
      const cut = out.lastIndexOf('\n', limit);
      out = out.slice(0, cut > 0 ? cut : limit);
      out += `\n\n[Truncated: the full tree is ${full} characters. Pass a larger max_chars, or use depth, ref_id or grep to focus on part of the page.]`;
    }
    return { text: `${out}\n\nViewport: ${vp.w}x${vp.h}`, context: 'executed' };
  },

  async find(ctx, { tabId, query }) {
    const tab = await requireTab(ctx, tabId);
    requireWeb(tab.url);
    if (typeof query !== 'string' || !query.trim()) throw new Error('query must be a non-empty string.');
    const frames = ((await browser.webNavigation.getAllFrames({ tabId: tab.id })) ?? [])
      .filter((f) => f.frameId === 0 || (/^https?:/i.test(f.url) && !CifPolicy.check(f.url, denyList)))
      .slice(0, 12);
    const matches = [];
    for (const f of frames) {
      try { matches.push(...(await agent(ctx, tab.id, 'find', [query], { frameId: f.frameId, files: A11Y }) ?? [])); }
      catch (e) { if (f.frameId === 0 || /^Cancelled/.test(e.message)) throw e; }
    }
    matches.sort((a, b) => b.score - a.score);
    if (!matches.length) throw new Error(`No elements matching "${query}" were found on the page. Try read_page with filter "interactive", or describe the element differently (visible text, role, label).`);
    const shown = matches.slice(0, 20);
    const head = matches.length > 20 ? 'Found 20 matching elements (showing first 20, use a more specific query to narrow results)'
      : `Found ${shown.length} matching element${shown.length === 1 ? '' : 's'}`;
    return { text: `${head}\n\n${shown.map((m) => m.line).join('\n')}`, context: 'executed' };
  },

  async form_input(ctx, { tabId, ref, value }) {
    const tab = await requireTab(ctx, tabId);
    requireWeb(tab.url);
    if (!ref) throw new Error('ref parameter is required');
    if (value === undefined || value === null) throw new Error('Value parameter is required');
    const p = await pointOf(ctx, tab, ref);
    const { note, report } = await act(ctx, tab, { frameId: p.frameId, at: p.top, kind: 'click', label: 'Fill in' }, {}, async () => {
      let timer;
      const noAnswer = new Promise((_, no) => { timer = setTimeout(() => no(new Error(FORM_NO_ANSWER)), FORM_MS); });
      try {
        return await Promise.race([agent(ctx, tab.id, 'formInput', [ref, value], { frameId: p.frameId, files: INPUT, guard: FORM_CLOSED }), noAnswer]);
      } finally { clearTimeout(timer); }
    });
    if (note === undefined) throw new Error(FORM_CLOSED); // the page was replaced before it answered
    return { text: note + report, context: 'executed' };
  },

  async get_page_text(ctx, { tabId, max_chars }) {
    const tab = await requireTab(ctx, tabId);
    requireWeb(tab.url);
    const { title, url, source, fellBack, text: body } = await agent(ctx, tabId, 'pageText');
    // Chrome: under 10 characters, after the fall back to <body>, is no text.
    if (body.length < 10) throw new Error('No text content found. Page may contain only images, videos, or canvas-based content.');
    // Chrome passes max_chars on as is (0 or a negative number then cuts everything); here anything but a positive number means the default.
    const limit = Number.isFinite(max_chars) && max_chars >= 1 ? Math.floor(max_chars) : 50000;
    let text = body;
    if (body.length > limit) {
      const cut = body.lastIndexOf('\n', limit);
      text = `${body.slice(0, cut > limit * 0.8 ? cut : Math.max(0, limit))}\n\n[output truncated at ${limit} of ${body.length} characters. Pass a larger max_chars (default 50000) to see more, or use read_page with a ref_id to focus on a smaller section.]`;
    }
    const fell = fellBack ? " (the page's main content element had almost no text, so this is all of <body>. If what you expect is missing, the page may still be loading, or show it in a frame, canvas or video.)" : '';
    return { text: `Title: ${title}\nURL: ${CifPrivacy.redactUrl(url)}\nSource element: ${source}${fell}\n---\n${text}`, context: 'executed' };
  },

  async javascript_tool(ctx, { tabId, text: code }) {
    const tab = await requireTab(ctx, tabId);
    requireWeb(tab.url);
    if (typeof code !== 'string') throw new Error('text (the JavaScript code) is required.');
    return { text: await agent(ctx, tabId, 'evaluate', [code], { guard: PAGE_CHANGED }), context: 'executed' };
  },

  async read_console_messages(ctx, { tabId, pattern, onlyErrors = false, limit = 100, clear = false }) {
    const tab = await requireTab(ctx, tabId);
    requireWeb(tab.url);
    let re = null;
    if (pattern) { try { re = new RegExp(pattern, 'i'); } catch (e) { throw new Error(`Invalid pattern regex: ${e.message}`); } }
    consoleTabs.add(tabId);
    let list = await agent(ctx, tabId, 'console', [Boolean(clear)]);
    if (list == null) { ensureLive(ctx); await injectHooks(tabId, 0, { console: true }); list = []; }
    list = list.filter((m) => (!onlyErrors || m.level === 'error' || m.level === 'exception') && (!re || re.test(m.text) || re.test(m.source ?? '')));
    list = list.slice(-Math.max(1, Number(limit) || 100));
    if (!list.length) {
      return { text: 'No console messages found for this tab.\n\nNote: Console tracking starts when this tool is first called. If the page loaded before calling this tool, you may need to refresh the page to capture console messages from page load.', context: 'executed' };
    }
    const level = (l) => (l === 'exception' ? 'ERROR' : l === 'warn' ? 'WARNING' : l.toUpperCase());
    const time = (t) => new Date(t).toTimeString().slice(0, 8);
    const body = list.map((m, i) => `[${i + 1}] [${time(m.t)}] [${level(m.level)}]${m.source ? ` (${m.source})` : ''}\n${m.text}`).join('\n\n');
    return { text: `Found ${list.length} console message${list.length === 1 ? '' : 's'}:\n\n${body}`, context: 'executed' };
  },

  async read_network_requests(ctx, { tabId, urlPattern, limit = 100, clear = false, include_headers = false }) {
    await requireTab(ctx, tabId);
    let list = network.get(tabId) ?? [];
    if (urlPattern) list = list.filter((r) => r.url.includes(urlPattern));
    list = list.slice(-Math.max(1, Number(limit) || 100));
    if (clear) network.set(tabId, []);
    const note = '\n\nNote: Network tracking starts when Claude starts working in the tab. If the page loaded before that, you may need to refresh the page or perform actions that trigger network requests.';
    if (!list.length) {
      return { text: (urlPattern ? `No requests matching "${urlPattern}" found for this tab.` : 'No network requests found for this tab.') + note, context: 'executed' };
    }
    const body = list.map((r, i) => `${i + 1}. url: ${r.url}\n   method: ${r.method}\n   `
      + (r.error ? `error: ${r.error}` : `statusCode: ${r.status ?? 'pending'}`)
      + (include_headers ? headerLines('requestHeaders', r.req) + headerLines('responseHeaders', r.res) : '')).join('\n\n');
    return { text: `Found ${list.length} network request${list.length === 1 ? '' : 's'}${urlPattern ? ` (filtered by URL pattern: "${urlPattern}")` : ''}:\n\n${body}`, context: 'executed' };
  },

  async resize_window(ctx, { tabId, width, height }) {
    const tab = await requireTab(ctx, tabId);
    const w = Math.round(Number(width)), h = Math.round(Number(height));
    if (!(w >= 200 && h >= 200 && w <= 10000 && h <= 10000)) throw new Error('width and height must be between 200 and 10000 pixels.');
    if (ctx.s.shared.has(tabId)) throw new Error("This is the user's own tab, and resizing would resize their window. Use a new tab (tabs_create_mcp).");
    ensureLive(ctx);
    // The user's own window keeps its size: the tab first moves to a window of its own, behind theirs. New
    // tabs keep opening in the user's window.
    let moved = '';
    if ((await browser.tabs.query({ windowId: tab.windowId })).some((t) => !ctx.s.tabs.has(t.id))) {
      if (tab.active) throw new Error("The user is looking at this tab in their own window, and resizing would resize that window. Ask the user to switch to another tab first, or use a new tab (tabs_create_mcp).");
      ctx.s.opened.set(tab.id, Date.now()); // Firefox selects and focuses it: not the user looking at it
      const win = await openWindow({ tabId: tab.id });
      tab.windowId = win.id;
      await newGroup(win.id, tab.id, ctx.s.project).catch(() => {});
      moved = ". The tab was moved to a window of its own, so the user's window keeps its size";
    }
    await browser.windows.update(tab.windowId, { width: w, height: h, state: 'normal' });
    ctx.s.frame.delete(tab.id);
    return { text: `Successfully resized window containing tab ${tab.id} to ${w}x${h} pixels${moved}`, context: 'none', nudge: true };
  },

  gif_creator: (ctx, input) => gifCreator(ctx, input),

  async file_upload(ctx, { tabId, ref }, { host = {} } = {}) {
    const tab = await requireTab(ctx, tabId);
    requireWeb(tab.url);
    const files = takeFiles(ctx.sid, host.files);
    if (!files.length) throw new Error('paths must list at least one file.');
    if (!ref) throw new Error('ref is required: the file input from read_page or find.');
    const frameId = refFrame(ref);
    await agent(ctx, tab.id, 'setFiles', [ref, files.map(({ name, type, b64 }) => ({ name, type, b64 }))], { frameId, files: INPUT });
    const total = files.reduce((n, f) => n + f.size, 0);
    return { text: `Uploaded ${files.length} file(s) to file input: ${files.map((f) => f.name).join(', ')} (${Math.round(total / 1024)} KB total)`, context: 'executed', nudge: true };
  },

  async upload_image(ctx, { tabId, imageId, ref, coordinate, filename }) {
    const tab = await requireTab(ctx, tabId);
    requireWeb(tab.url);
    if (!!ref === Array.isArray(coordinate)) throw new Error('Provide either ref or coordinate, not both.');
    const shot = ctx.s.shots.get(imageId);
    if (!shot) throw new Error(`Screenshot "${imageId}" not found or expired. Take a new screenshot right before uploading.`);
    // Screenshots are JPEG for the model; the upload is a PNG like Chrome's default "image.png".
    const bmp = await createImageBitmap(await (await fetch(`data:image/jpeg;base64,${shot.data}`)).blob());
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    canvas.getContext('2d').drawImage(bmp, 0, 0);
    const b64 = canvas.toDataURL('image/png').split(',')[1];
    let name = String(filename || 'image.png').split(/[\\/]/).pop().replace(/[^\w.\- ]+/g, '_').slice(0, 100) || 'image.png';
    if (!/\.png$/i.test(name)) name += '.png';
    const file = [{ name, type: 'image/png', b64 }];
    const size = `${Math.round((b64.length * 3) / 4 / 1024)} KB`;
    if (ref) {
      const frameId = refFrame(ref);
      const isInput = await agent(ctx, tab.id, 'setFiles', [ref, file], { frameId, files: INPUT }).then(() => true, (e) => {
        if (/is not a file input/.test(e.message)) return false;
        throw e;
      });
      if (isInput) return { text: `Uploaded image ${name} (${size}) to file input ${ref}`, context: 'executed' };
      const p = await pointOf(ctx, tab, ref);
      await dropFiles(ctx, tab, p, file);
      return { text: `Dropped image ${name} (${size}) on element ${ref}`, context: 'executed' };
    }
    const p = await pointOf(ctx, tab, null, coordinate);
    await dropFiles(ctx, tab, p, file);
    return { text: `Dropped image ${name} (${size}) ${p.label}`, context: 'executed' };
  },

  async list_downloads(ctx, { limit = 10 }) {
    const n = Math.min(Math.max(Math.trunc(Number(limit)) || 10, 1), 50);
    const mine = [...downloads].filter(([, sid]) => sid === ctx.sid).map(([id]) => id).slice(-n).reverse();
    const items = [];
    for (const id of mine) { const [d] = await browser.downloads.search({ id }); if (d) items.push(d); }
    if (!items.length) return { text: 'No downloads from this session yet.', context: 'none' };
    const body = items.map((d, i) => `${i + 1}. ${shortPath(d.filename)}\n   state: ${d.state}${d.error ? ` (${d.error})` : ''}\n   size: ${d.totalBytes >= 0 ? d.totalBytes : d.bytesReceived} bytes\n   from: ${bareUrl(d.url)}`).join('\n\n');
    return { text: `Found ${items.length} download${items.length === 1 ? '' : 's'}:\n\n${body}`, context: 'none' };
  },

  async browser_batch(ctx, { actions }, { host = {} } = {}) {
    if (!Array.isArray(actions) || !actions.length) throw new Error('actions must be a non-empty array of {name, input}.');
    const content = [];
    let failed = false;
    let last = null;
    let imageBytes = 0;
    for (const [i, item] of actions.entries()) {
      const name = item?.name;
      const input = item?.input ?? {};
      const label = name === 'computer' ? `computer:${input.action}` : name;
      try {
        if (name === 'browser_batch') throw new Error('browser_batch cannot be nested.');
        const r = await runOne(ctx, name, input, { batched: true, host: { files: host.items?.[i]?.files } });
        if (ctx.tabId != null) last = ctx.tabId;
        pushText(content, `[${label}] ${r.text}`);
        for (const data of r.images ?? []) {
          imageBytes += data.length;
          content.push(imageBytes <= IMAGE_BUDGET ? imageBlock(data)
            : textBlock('[Image left out: this batch already returns too many images. Take this screenshot in a separate call.]'));
        }
        for (const data of r.saved ?? []) {
          imageBytes += data.length;
          content.push(imageBytes <= IMAGE_BUDGET ? savedBlock(data)
            : textBlock('[Saved copy left out: this batch already returns too many images. Take this screenshot with save_to_disk in a separate call.]'));
        }
        for (const t of r.extra ?? []) pushText(content, t);
      } catch (e) {
        pushText(content, `[${label}] Error: ${e.message}`);
        failed = true;
        break;
      }
    }
    content.push(textBlock(await tabContext(ctx.s, last)));
    return { content, isError: failed };
  },
};

// Clients show adjacent text blocks run together: a batch item's text joins the text before it on a new line.
function pushText(content, text) {
  const prev = content.at(-1);
  if (prev?.type === 'text') prev.text += `\n${text}`;
  else content.push(textBlock(text));
}

// Filters tree lines by regex, keeping the ancestors of each match (by leading-space depth).
function grepTree(lines, re) {
  const keep = new Set();
  const depthOf = (l) => l.length - l.trimStart().length;
  lines.forEach((l, i) => {
    if (!re.test(l)) return;
    keep.add(i);
    let d = depthOf(l);
    for (let j = i - 1; j >= 0 && d > 0; j--) if (depthOf(lines[j]) < d) { keep.add(j); d = depthOf(lines[j]); }
  });
  return lines.filter((_, i) => keep.has(i));
}

// One frame's tree, with child frames spliced in place; denied frames show as a placeholder.
async function snapshotFrame(ctx, tabId, frameId, opts, indent) {
  let snap;
  try { snap = await agent(ctx, tabId, 'snapshot', [opts], { frameId, files: A11Y }); }
  catch (e) {
    if (frameId === 0 || /^Cancelled/.test(e.message)) throw e;
    return /^Blocked:/.test(e.message) ? [`${' '.repeat(indent)}iframe [content hidden: ${e.message.slice(9)}]`] : [];
  }
  const out = [];
  for (const line of snap.lines) {
    const m = /^\u0000frame:(\d+):(\d+)$/.exec(line);
    if (!m) { out.push(' '.repeat(indent) + line); continue; }
    const level = Number(m[2]);
    out.push(...await snapshotFrame(ctx, tabId, Number(m[1]), { ...opts, refId: undefined, depth: opts.depth - level }, indent + level));
  }
  return out;
}

// Runs one tool with audit logging and the page indicator (shared by single calls and browser_batch).
async function runOne(ctx, name, input, opts) {
  const handler = Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
  if (!handler) throw new Error(`Unknown tool: ${name}`);
  ctx.tabId = null;
  ctx.url = '';
  let outcome = 'ok';
  // Tabs a page opens while a tool acts on it are Claude's.
  const on = ACTING_TOOLS.has(name) && typeof input?.tabId === 'number' ? input.tabId : null;
  if (on != null) acting.set(on, (acting.get(on) ?? 0) + 1);
  try {
    const result = await handler(ctx, input, opts);
    ensureLive(ctx);
    if (ctx.tabId != null && (ctx.s.tabs.has(ctx.tabId) || ctx.s.shared.has(ctx.tabId))) showIndicator(ctx.tabId);
    return result;
  } catch (e) {
    outcome = /^Blocked:/.test(e.message) ? 'blocked' : 'error';
    if (ctx.granted != null && ctx.s.shared.has(ctx.granted)) unshare(ctx.s, ctx.granted); // the model never learned of the share
    throw e;
  } finally {
    if (on != null) { if (acting.get(on) > 1) acting.set(on, acting.get(on) - 1); else acting.delete(on); }
    if (name !== 'browser_batch') logAction(ctx, name, input, outcome);
  }
}

// `host` carries what only the MCP host may supply (file bytes), outside the model's input.
async function runTool(ctx, name, input, host = {}) {
  const { sid } = ctx;
  if (cancelled.has(ctx.key)) throw new Error('Cancelled: the call timed out while waiting for the previous one.');
  if (hold) throw new Error(HOLD_ERRORS[hold]);
  ctx.s = session(sid);
  ctx.s.project ??= CifLabels.projectName(host.project);
  // Waiting for the user is not work on a page: request_user_tab must not make the session's pages count as busy.
  const works = name !== 'request_user_tab';
  if (works) ctx.s.busy = (ctx.s.busy ?? 0) + 1;
  let r;
  try { r = await runOne(ctx, name, input, { host }); }
  finally {
    if (works) ctx.s.busy--;
    ctx.s.lastEnd = Date.now();
    // Files of a call that failed (or of batch items after a failing one) are never taken: drop them.
    dropStash(sid, [host.files, ...Object.values(host.items ?? {}).map((i) => i?.files)]);
  }
  const late = ctx.s.pending?.splice(0).map(textBlock) ?? [];
  if (r.content) return { ...r, content: [...r.content, ...late] };
  const content = [textBlock(r.text)];
  if (r.context !== 'none') content.push(textBlock(await tabContext(ctx.s, r.context === 'executed' ? ctx.tabId : null)));
  for (const data of r.images ?? []) content.push(imageBlock(data));
  for (const data of r.saved ?? []) content.push(savedBlock(data));
  if (r.nudge) content.push(textBlock(NUDGE));
  for (const t of r.extra ?? []) content.push(textBlock(t));
  content.push(...late);
  return { content };
}

init();
