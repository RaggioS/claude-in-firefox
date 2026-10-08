'use strict';
// Background page: native host link, per-session tab groups, tool handlers.
// A session is one Claude Code conversation (one MCP connection, identified by sid).
// Result texts follow Claude in Chrome exactly (docs/chrome-parity.md), so switching browsers changes nothing.

const HOST = 'claude_in_firefox';
const IDLE_MS = 15 * 60 * 1000;
const TOOL_TIMEOUT_MS = 40000;
const MAX_EDGE = 1568; // longest screenshot edge sent to the model
const MAX_TEXT = 100000;
const SHOT_TTL_MS = 5 * 60 * 1000;
const NET_MAX = 1000;
const INTERNAL = "Can't interact with browser-internal or unparseable URLs. Navigate to a web page first.";
const NUDGE = '<system-reminder>You used a single tool call this turn. Prefer browser_batch to execute multiple actions in one call — it is significantly faster. Batch your next sequence of clicks, types, navigations, and screenshots together.</system-reminder>';
const CLEANUP = 'Tabs in this group were opened for this task and are yours to clean up: close each with tabs_close_mcp once you no longer need it and before finishing, unless the user asked to see it or wants it kept open.';
const A11Y = ['content/a11y.js'];
const INPUT = ['content/a11y.js', 'content/input.js'];

let port = null;
let backoff = 500;
let profile = null;
let denyList = [];
const sessions = new Map(); // sid -> { tabs: Set<number>, groupId, windowId, lastActive, frame: Map<tabId, scale>, shots: Map }
const stopped = new Set(); // sids the user stopped from the page indicator
const cancelled = new Map(); // `${sid}:${id}` -> time; timed-out or cancelled calls must not act any more
const queues = new Map(); // sid -> tail promise; one tool call at a time per session
const network = new Map(); // tabId -> request entries, newest last
const topHost = new Map(); // tabId -> host of the top document (network log resets when it changes)
const audit = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const textBlock = (t) => ({ type: 'text', text: t });
const imageBlock = (data) => ({ type: 'image', mimeType: 'image/jpeg', data });

// ---------- native host link ----------

async function init() {
  const s = await browser.storage.local.get(['profileId', 'label', 'denyList', 'audit']);
  profile = { profileId: s.profileId || crypto.randomUUID(), label: s.label || 'Firefox' };
  denyList = s.denyList ?? CifPolicy.STARTER_DENY_LIST;
  audit.push(...(s.audit ?? []));
  await browser.storage.local.set({ ...profile, denyList });
  browser.storage.onChanged.addListener((c) => {
    if (c.denyList) denyList = c.denyList.newValue ?? [];
    if (c.label) profile.label = c.label.newValue || 'Firefox';
  });
  connect();
}

// The first connectNative after Firefox starts can fail; retry with backoff (also covers host restarts).
function connect() {
  port = browser.runtime.connectNative(HOST);
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    port = null;
    for (const sid of [...sessions.keys()]) endSession(sid);
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 10000);
  });
  port.postMessage({ type: 'hello', ...profile });
}

function onHostMessage(msg) {
  if (msg.type === 'ready') backoff = 500;
  else if (msg.type === 'session_end') endSession(msg.sid);
  else if (msg.type === 'request') handleRequest(msg);
}

const timeoutError = (name) => new Error(`The "${name}" tool did not respond in time. The page may be loading or unresponsive, or Firefox may be waiting for the user (an alert, confirm or prompt dialog). Try a lighter operation (e.g., "get_page_text" instead of a screenshot) once. If that also gets no response, ask the user to check that Firefox is open and that nothing in it is waiting for them.`);

async function handleRequest({ sid, id, method, params }) {
  if (method === 'cancel') { cancelled.set(`${sid}:${params?.id}`, Date.now()); return; }
  const ctx = { sid, key: `${sid}:${id}`, s: null, tabId: null, url: '' };
  const name = params?.name;
  const items = name === 'browser_batch' && Array.isArray(params.input?.actions) ? params.input.actions.length : 1;
  const deadline = Date.now() + TOOL_TIMEOUT_MS * Math.min(Math.max(items, 1), 15);
  let result, error;
  try {
    if (method !== 'tool') throw new Error(`Unknown method ${method}`);
    // The race settles the queue slot at the deadline even if the page hangs (alert), so later calls
    // still run; the hung call is marked cancelled and ensureLive stops its remaining side effects.
    result = await serial(sid, () => {
      if (Date.now() >= deadline) { cancelled.set(ctx.key, Date.now()); throw timeoutError(name); }
      return Promise.race([
        runTool(ctx, name, params.input ?? {}),
        sleep(deadline - Date.now()).then(() => { cancelled.set(ctx.key, Date.now()); throw timeoutError(name); }),
      ]);
    });
  } catch (e) {
    error = e.message || String(e);
  }
  port?.postMessage({ type: 'response', sid, id, result, error });
}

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
  if (sessions.get(ctx.sid) !== ctx.s || stopped.has(ctx.sid) || cancelled.has(ctx.key)) {
    throw new Error('Cancelled: the session ended, the user pressed Stop, or the call timed out.');
  }
}

// ---------- sessions ----------

function session(sid) {
  let s = sessions.get(sid);
  if (!s) {
    s = { tabs: new Set(), groupId: null, windowId: null, lastActive: Date.now(), frame: new Map(), shots: new Map() };
    sessions.set(sid, s);
    syncNetwork();
  }
  s.lastActive = Date.now();
  updateBadge();
  return s;
}

function endSession(sid) {
  const s = sessions.get(sid);
  if (!s) return;
  sessions.delete(sid);
  const tabIds = [...s.tabs];
  for (const tabId of tabIds) { removeIndicator(tabId); network.delete(tabId); }
  if (tabIds.length) browser.tabs.ungroup(tabIds).catch(() => {});
  syncNetwork();
  updateBadge();
}

function stopSession(sid) {
  stopped.add(sid);
  endSession(sid);
}

function sessionOfTab(tabId) {
  for (const [sid, s] of sessions) if (s.tabs.has(tabId)) return [sid, s];
  return [];
}

function updateBadge() {
  const n = sessions.size;
  browser.browserAction.setBadgeText({ text: n ? String(n) : '' });
  browser.browserAction.setBadgeBackgroundColor({ color: '#d97757' });
  browser.browserAction.setTitle({ title: n ? `Claude in Firefox — ${n} active session${n > 1 ? 's' : ''}` : 'Claude in Firefox — idle' });
}

setInterval(() => {
  const now = Date.now();
  for (const [sid, s] of sessions) {
    if (now - s.lastActive > IDLE_MS) endSession(sid);
    for (const [id, shot] of s.shots) if (now - shot.t > SHOT_TTL_MS) s.shots.delete(id);
  }
  for (const [key, t] of cancelled) if (now - t > 5 * 60000) cancelled.delete(key);
}, 60000);

browser.tabs.onRemoved.addListener((tabId) => {
  for (const s of sessions.values()) { s.tabs.delete(tabId); s.frame.delete(tabId); }
  network.delete(tabId);
  topHost.delete(tabId);
});

// Tabs opened from a session tab (target=_blank, window.open) belong to that session too.
browser.tabs.onCreated.addListener((tab) => {
  const [, s] = sessionOfTab(tab.openerTabId);
  if (!s) return;
  s.tabs.add(tab.id);
  if (s.groupId != null) browser.tabs.group({ groupId: s.groupId, tabIds: [tab.id] }).catch(() => {});
});

const isWeb = (url) => /^(https?|data):/i.test(url ?? '');
const deniedWeb = (url) => /^https?:/i.test(url ?? '') && CifPolicy.check(url, denyList);

// Every commit in a session tab: leave denied sites at once (also late JS/meta redirects), reset the
// network log on a new site, and install the console hook as early as the document allows.
browser.webNavigation.onCommitted.addListener(({ tabId, frameId, url }) => {
  if (!sessionOfTab(tabId)[1]) return;
  if (frameId === 0 && deniedWeb(url)) { browser.tabs.update(tabId, { url: 'about:blank' }).catch(() => {}); return; }
  if (frameId === 0) {
    let host = '';
    try { host = new URL(url).host; } catch {}
    if (topHost.get(tabId) !== host) network.set(tabId, []);
    topHost.set(tabId, host);
  }
  if (/^https?:/i.test(url) && !CifPolicy.check(url, denyList)) injectConsole(tabId, frameId);
});

// New document in a session tab: put the indicator back.
browser.webNavigation.onCompleted.addListener(({ tabId, frameId, url }) => {
  if (frameId === 0 && sessionOfTab(tabId)[1] && isWeb(url) && !CifPolicy.check(url, denyList)) showIndicator(tabId);
});

browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== 'stop' || !sender.tab) return;
  const [sid] = sessionOfTab(sender.tab.id);
  if (sid) stopSession(sid);
});

function injectConsole(tabId, frameId) {
  return browser.scripting.executeScript({
    target: { tabId, frameIds: [frameId] }, files: ['content/console-main.js'], world: 'MAIN', injectImmediately: true,
  }).catch(() => {});
}

async function addToGroup(s, tabId) {
  s.tabs.add(tabId);
  const newGroup = async () => {
    const g = await browser.tabs.group({ tabIds: [tabId], createProperties: { windowId: s.windowId } });
    await browser.tabGroups.update(g, { title: 'Claude', color: 'orange' });
    return g;
  };
  // The group disappears when its last tab closes: start a new one.
  s.groupId = s.groupId == null ? await newGroup() : await browser.tabs.group({ groupId: s.groupId, tabIds: [tabId] }).catch(newGroup);
}

// A dedicated, unfocused window keeps the user's own tabs and focus untouched.
async function createTab(ctx) {
  const { s } = ctx;
  const win = s.windowId != null && await browser.windows.get(s.windowId).catch(() => null);
  let tab;
  ensureLive(ctx);
  if (win) {
    tab = await browser.tabs.create({ windowId: s.windowId, url: 'about:blank', active: true });
  } else {
    const w = await browser.windows.create({ url: 'about:blank', focused: false });
    s.windowId = w.id;
    s.groupId = null;
    tab = w.tabs[0];
  }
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

function titleOf(t) {
  if (t.title && t.title !== t.url) return t.title;
  try { return new URL(t.url).hostname || t.title || ''; } catch { return t.title || ''; }
}

async function tabContext(s, executedOn) {
  const tabs = await liveTabs(s);
  return '\n\nTab Context:\n' + (executedOn != null ? `- Executed on tabId: ${executedOn}\n` : '') + '- Available tabs:\n'
    + tabs.map((t) => `  • tabId ${t.id}: "${titleOf(t)}" ("${t.url}")`).join('\n');
}

async function contextJson(s) {
  const tabs = await liveTabs(s);
  return JSON.stringify({ availableTabs: tabs.map((t) => ({ tabId: t.id, title: titleOf(t), url: t.url })), tabGroupId: s.groupId ?? -1 });
}

// Resolves a session tab and records it on ctx (audit log + indicator use only resolved session tabs).
async function requireTab(ctx, tabId) {
  const { s } = ctx;
  if (typeof tabId !== 'number' || !s.tabs.has(tabId)) {
    throw new Error(`Tab ${tabId} is not in Claude's tab group for this session. Tools can only target tabs inside the group. Call tabs_context_mcp to list valid tabs (or create the group with createIfEmpty: true), or tabs_create_mcp to add a tab.`);
  }
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab) { s.tabs.delete(tabId); throw new Error(`Tab ${tabId} no longer exists. Call tabs_context_mcp to list valid tabs.`); }
  ctx.tabId = tabId;
  ctx.url = tab.url;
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

// Runs an op of content/agent.js (plus the given modules) in one frame. The agent re-checks the deny-list
// against the frame's own location, so a redirect between check and injection cannot slip through.
async function agent(ctx, tabId, op, args = [], { frameId = 0, files = [] } = {}) {
  const target = { tabId, frameIds: [frameId] };
  ensureLive(ctx);
  await browser.scripting.executeScript({ target, files: ['policy.js', ...files, 'content/agent.js'] });
  ensureLive(ctx); // a page dialog can hold the injection past the deadline
  const [r] = await browser.scripting.executeScript({
    target,
    func: (op, args, denyList, frameId) => globalThis.__cifAgent.run(op, args, denyList, frameId),
    args: [op, args, denyList, frameId],
  });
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
    const onErr = (d) => { if (mine(d) && !/2152398850|NS_BINDING_ABORTED/.test(d.error)) done({ ok: false, error: `${d.error} (${d.url})` }); };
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

// Viewport in CSS px. Pages the agent cannot enter (data:) fall back to the tab size; a deny-list hit,
// a cancel or any other failure propagates.
async function viewport(ctx, tab) {
  if (/^data:/i.test(tab.url)) return { w: tab.width, h: tab.height, dpr: 1, sx: 0, sy: 0 };
  return agent(ctx, tab.id, 'viewport');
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
async function requireCapturable(ctx, tabId) {
  const tab = await browser.tabs.get(tabId);
  requireWeb(tab.url);
  const frames = (await browser.webNavigation.getAllFrames({ tabId })) ?? [];
  const denied = frames.filter((f) => f.frameId !== 0 && !/^(about:(blank|srcdoc)|data:)/i.test(f.url) && CifPolicy.check(f.url, denyList));
  if (!denied.length) return;
  const parent = new Map(frames.map((f) => [f.frameId, f.parentFrameId]));
  const topLevel = (id) => { while ((parent.get(id) ?? 0) > 0) id = parent.get(id); return id; };
  let visible = null;
  if (!/^data:/i.test(tab.url)) visible = await agent(ctx, tabId, 'visibleFrames');
  const hit = denied.find((f) => !visible || visible.includes(topLevel(f.frameId)));
  if (hit) throw new Error(`Blocked: a visible frame of this page shows a blocked site (${CifPolicy.check(hit.url, denyList)}). Scroll it out of view, or ask the user to do this step.`);
}

async function capture(ctx, tabId, options) {
  await requireCapturable(ctx, tabId);
  const dataUrl = await browser.tabs.captureTab(tabId, options);
  await requireCapturable(ctx, tabId);
  return dataUrl.slice(dataUrl.indexOf(',') + 1);
}

const clampScale = (v) => Math.min(1, Math.max(0.1, Number(v) || 1));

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
  const id = shotId();
  ctx.s.shots.set(id, { data, t: Date.now(), tabId: tab.id });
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
    images: [data], context: 'executed',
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
async function pointOf(ctx, tab, ref, coordinate, what = 'coordinate') {
  if (ref) {
    const frameId = refFrame(ref);
    const c = await agent(ctx, tab.id, 'center', [ref], { frameId, files: INPUT });
    if (!c) throw new Error(`No element found with reference: "${ref}". The element may have been removed from the page.`);
    return { frameId, x: c.x, y: c.y, label: `on element ${ref}`, hoverLabel: `over element ${ref}` };
  }
  if (!Array.isArray(coordinate) || coordinate.length !== 2) throw new Error(`${what} [x, y] or ref is required for this action.`);
  const f = await frameScale(ctx, tab);
  const p = await locate(ctx, tab.id, coordinate[0] / f, coordinate[1] / f);
  const at = `at (${coordinate[0]}, ${coordinate[1]})`;
  return { ...p, label: at, hoverLabel: at };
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
const PAGE_ZOOM = /^(cmd|ctrl|meta|command|control)\+(=|-|\+|0|plus|minus|equal)$/i;

// ---------- network log ----------

let netOn = false;
const pendingReq = new Map(); // requestId -> entry
const NET_FILTER = { urls: ['<all_urls>'] };
const SECRET_HEADER = /authorization|cookie|token|secret|api[-_]?key|session|csrf|xsrf|password/i;

function onNetStart(d) {
  if (d.tabId < 0 || !sessionOfTab(d.tabId)[1] || deniedWeb(d.url)) return;
  const list = network.get(d.tabId) ?? [];
  const entry = { url: d.url, method: d.method, type: d.type, status: null, error: null, req: null, res: null, t: Date.now() };
  list.push(entry);
  if (list.length > NET_MAX) list.shift();
  network.set(d.tabId, list);
  pendingReq.set(d.requestId, entry);
}
const onNetHeaders = (d) => { const e = pendingReq.get(d.requestId); if (e) e.req = d.requestHeaders; };
const onNetResponse = (d) => { const e = pendingReq.get(d.requestId); if (e) { e.res = d.responseHeaders; e.status = d.statusCode; } };
const onNetDone = (d) => { const e = pendingReq.get(d.requestId); if (e) { e.status = d.statusCode; pendingReq.delete(d.requestId); } };
const onNetError = (d) => { const e = pendingReq.get(d.requestId); if (e) { e.error = d.error; pendingReq.delete(d.requestId); } };

// webRequest listeners exist only while a session is active: idle Firefox pays nothing.
function syncNetwork() {
  const want = sessions.size > 0;
  if (want === netOn) return;
  netOn = want;
  const wr = browser.webRequest;
  if (want) {
    wr.onBeforeRequest.addListener(onNetStart, NET_FILTER);
    wr.onSendHeaders.addListener(onNetHeaders, NET_FILTER, ['requestHeaders']);
    wr.onHeadersReceived.addListener(onNetResponse, NET_FILTER, ['responseHeaders']);
    wr.onCompleted.addListener(onNetDone, NET_FILTER);
    wr.onErrorOccurred.addListener(onNetError, NET_FILTER);
  } else {
    for (const [ev, fn] of [[wr.onBeforeRequest, onNetStart], [wr.onSendHeaders, onNetHeaders], [wr.onHeadersReceived, onNetResponse],
      [wr.onCompleted, onNetDone], [wr.onErrorOccurred, onNetError]]) ev.removeListener(fn);
    network.clear();
    pendingReq.clear();
  }
}

const headerLines = (title, hs) => (hs?.length
  ? `\n   ${title}:\n` + hs.map((h) => `     ${h.name}: ${SECRET_HEADER.test(h.name) ? '[redacted]' : String(h.value ?? '').slice(0, 300)}`).join('\n')
  : '');

// ---------- tools ----------

// Handlers return { text, images?, extra?, context?: 'executed' | 'plain' | 'none', nudge? } or a ready
// { content, isError } (browser_batch). runTool adds the tab context and the batching nudge like Chrome.
const TOOLS = {
  async tabs_context_mcp(ctx, input) {
    if (input.createIfEmpty && !(await liveTabs(ctx.s)).length) await createTab(ctx);
    if (!(await liveTabs(ctx.s)).length) return { text: 'No MCP tab group exists for this session. Use tabs_context_mcp with createIfEmpty: true to create one.', context: 'none' };
    return { text: await contextJson(ctx.s), context: 'plain', nudge: true };
  },

  async tabs_create_mcp(ctx) {
    const tab = await createTab(ctx);
    ctx.tabId = tab.id;
    return { text: `Created new tab. Tab ID: ${tab.id}`, context: 'executed', nudge: true };
  },

  async tabs_close_mcp(ctx, { tabId }) {
    if (tabId == null) throw new Error('Missing required parameter tabId (integer)');
    await requireTab(ctx, tabId);
    ensureLive(ctx);
    await browser.tabs.remove(tabId);
    ctx.s.tabs.delete(tabId);
    ctx.tabId = null; // gone: no indicator to show
    const left = (await liveTabs(ctx.s)).length;
    return { text: `Closed tab ${tabId}. ${left ? `${left} tab(s) remain.` : 'Group is now empty (auto-removed).'}`, context: 'plain' };
  },

  async navigate(ctx, { url, tabId }, { batched = false } = {}) {
    if (typeof url !== 'string' || !url.trim()) throw new Error('url must be a non-empty string: a URL, "back" or "forward".');
    const history = url === 'back' || url === 'forward';
    const target = history ? null : normalizeUrl(url);
    let extra;
    if (target) { ctx.url = target; requireAllowed(target); }
    if (tabId == null) {
      if (history) throw new Error('tabId is required for url "back"/"forward".');
      if (batched) throw new Error('tabId is required for navigate inside browser_batch.');
      if (!(await liveTabs(ctx.s)).length) await createTab(ctx);
      extra = `\nTab context (from front-loaded tabs_context_mcp):\n${await contextJson(ctx.s)}\n${CLEANUP}`;
      tabId = (await liveTabs(ctx.s))[0].id;
    }
    await requireTab(ctx, tabId);
    if (target) ctx.url = target;
    ensureLive(ctx);
    const loaded = waitForLoad(tabId, { skipBlank: target != null && target !== 'about:blank' });
    if (url === 'back') await browser.tabs.goBack(tabId);
    else if (url === 'forward') await browser.tabs.goForward(tabId);
    else await browser.tabs.update(tabId, { url: target });
    const load = await loaded;
    const tab = await browser.tabs.get(tabId);
    ctx.url = tab.url;
    const blocked = load.blocked || deniedWeb(tab.url);
    if (blocked) {
      // A redirect (or history entry) landed on a denied site: leave it right away.
      await browser.tabs.update(tabId, { url: 'about:blank' }).catch(() => {});
      throw new Error(`Blocked: the page went to a blocked site. ${blocked}`);
    }
    const verb = url === 'back' ? 'Navigated back to' : url === 'forward' ? 'Navigated forward to' : 'Navigated to';
    const text = load.ok ? `${verb} ${tab.url}` : `Navigation did not complete (${load.error}). Current page: ${tab.url}`;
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
        const shot = await screenshot(ctx, tab, clampScale(input.scale));
        return { text: shot.text, images: [shot.data], context: 'executed' };
      }
      case 'zoom': return zoom(ctx, tab, input.region, clampScale(input.scale));
      case 'left_click': case 'right_click': case 'double_click': case 'triple_click': {
        const p = await pointOf(ctx, tab, input.ref, input.coordinate);
        const count = { double_click: 2, triple_click: 3 }[action] ?? 1;
        const note = await agent(ctx, tab.id, 'click', [p.x, p.y, action === 'right_click' ? 'right' : 'left', count, input.modifiers ?? ''], { frameId: p.frameId, files: INPUT });
        const verb = { left_click: 'Clicked', right_click: 'Right-clicked', double_click: 'Double-clicked', triple_click: 'Triple-clicked' }[action];
        return { ...base, text: withNote(`${verb} ${p.label}`, note) };
      }
      case 'hover': {
        const p = await pointOf(ctx, tab, input.ref, input.coordinate);
        await agent(ctx, tab.id, 'hover', [p.x, p.y], { frameId: p.frameId, files: INPUT });
        return { ...base, text: `Hovered ${p.hoverLabel}` };
      }
      case 'type': {
        if (typeof input.text !== 'string') throw new Error('text is required for the type action.');
        const frameId = await focusedFrame(ctx, tab.id);
        await agent(ctx, tab.id, 'type', [input.text], { frameId, files: INPUT });
        return { ...base, text: `Typed "${input.text}"` };
      }
      case 'key': {
        const spec = String(input.text ?? '').trim();
        if (!spec) throw new Error('text is required for the key action (e.g. "Enter" or "cmd+a").');
        const keys = spec.split(/\s+/);
        if (keys.some((k) => PAGE_ZOOM.test(k))) throw new Error('Page zoom shortcuts (e.g. "cmd+=", "ctrl+-", "cmd+0") are not supported. Use the zoom action to magnify a region of the page instead.');
        const repeat = Math.min(Math.max(Math.trunc(Number(input.repeat ?? 1)) || 1, 1), 100);
        const frameId = await focusedFrame(ctx, tab.id);
        const note = await agent(ctx, tab.id, 'key', [spec, repeat], { frameId, files: INPUT });
        const text = `Pressed ${keys.length} key${keys.length === 1 ? '' : 's'}: ${spec}${repeat > 1 ? ` (repeated ${repeat} times)` : ''}`;
        return { ...base, text: withNote(text, note) };
      }
      case 'scroll': {
        const dir = input.scroll_direction;
        if (!['up', 'down', 'left', 'right'].includes(dir)) throw new Error('scroll_direction must be up, down, left or right.');
        const amount = Math.min(Math.max(Math.trunc(Number(input.scroll_amount ?? 3)) || 3, 1), 10);
        const p = await pointOf(ctx, tab, input.ref, input.coordinate);
        const note = await agent(ctx, tab.id, 'scroll', [p.x, p.y, dir, amount], { frameId: p.frameId, files: INPUT });
        await sleep(150); // let scroll handlers and lazy content settle before the picture
        const shot = await screenshot(ctx, tab, 1);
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
        const start = await locate(ctx, tab.id, input.start_coordinate[0] / f, input.start_coordinate[1] / f);
        // The end point is expressed in the start frame's coordinates (drags stay inside one document).
        const dx = (input.coordinate[0] - input.start_coordinate[0]) / f, dy = (input.coordinate[1] - input.start_coordinate[1]) / f;
        await agent(ctx, tab.id, 'drag', [start.x, start.y, start.x + dx, start.y + dy], { frameId: start.frameId, files: INPUT });
        const [a, b] = [input.start_coordinate, input.coordinate];
        return { ...base, text: `Dragged from (${a[0]}, ${a[1]}) to (${b[0]}, ${b[1]})` };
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
    if (!ref) throw new Error('ref is required.');
    const text = await agent(ctx, tab.id, 'formInput', [ref, value], { frameId: refFrame(ref), files: INPUT });
    return { text, context: 'executed' };
  },

  async get_page_text(ctx, { tabId }) {
    const tab = await requireTab(ctx, tabId);
    requireWeb(tab.url);
    const { title, url, source, text: body } = await agent(ctx, tabId, 'pageText');
    const clipped = body.length > MAX_TEXT ? body.slice(0, MAX_TEXT) + `\n\n[Truncated: ${body.length} characters in total]` : body;
    return { text: `Title: ${title}\nURL: ${url}\nSource element: ${source}\n---\n${clipped}`, context: 'executed' };
  },

  async javascript_tool(ctx, { tabId, text: code }) {
    const tab = await requireTab(ctx, tabId);
    requireWeb(tab.url);
    if (typeof code !== 'string') throw new Error('text (the JavaScript code) is required.');
    return { text: await agent(ctx, tabId, 'evaluate', [code]), context: 'executed' };
  },

  async read_console_messages(ctx, { tabId, pattern, onlyErrors = false, limit = 100, clear = false }) {
    const tab = await requireTab(ctx, tabId);
    requireWeb(tab.url);
    let re = null;
    if (pattern) { try { re = new RegExp(pattern, 'i'); } catch (e) { throw new Error(`Invalid pattern regex: ${e.message}`); } }
    let list = await agent(ctx, tabId, 'console', [Boolean(clear)]);
    if (list == null) { await injectConsole(tabId, 0); list = []; }
    list = list.filter((m) => (!onlyErrors || m.level === 'error' || m.level === 'exception') && (!re || re.test(m.text) || re.test(m.source ?? '')));
    list = list.slice(-Math.max(1, Number(limit) || 100));
    if (!list.length) {
      return { text: 'No console messages found for this tab.\n\nNote: Console tracking starts when Claude starts working in the tab (or on the first call of this tool). If the page loaded before that, you may need to refresh the page to capture console messages from page load.', context: 'executed' };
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
    ensureLive(ctx);
    await browser.windows.update(tab.windowId, { width: w, height: h, state: 'normal' });
    ctx.s.frame.delete(tab.id);
    return { text: `Successfully resized window containing tab ${tab.id} to ${w}x${h} pixels`, context: 'none', nudge: true };
  },

  async browser_batch(ctx, { actions }) {
    if (!Array.isArray(actions) || !actions.length) throw new Error('actions must be a non-empty array of {name, input}.');
    const content = [];
    let failed = false;
    let last = null;
    for (const item of actions) {
      const name = item?.name;
      const input = item?.input ?? {};
      const label = name === 'computer' ? `computer:${input.action}` : name;
      try {
        if (name === 'browser_batch') throw new Error('browser_batch cannot be nested.');
        const r = await runOne(ctx, name, input, { batched: true });
        if (ctx.tabId != null) last = ctx.tabId;
        content.push(textBlock(`[${label}] ${r.text}`), ...(r.images ?? []).map(imageBlock), ...(r.extra ?? []).map(textBlock));
      } catch (e) {
        content.push(textBlock(`[${label}] Error: ${e.message}`));
        failed = true;
        break;
      }
    }
    content.push(textBlock(await tabContext(ctx.s, last)));
    return { content, isError: failed };
  },
};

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
  const handler = TOOLS[name];
  if (!handler) throw new Error(`Unknown tool: ${name}`);
  ctx.tabId = null;
  ctx.url = '';
  let outcome = 'ok';
  try {
    const result = await handler(ctx, input, opts);
    ensureLive(ctx);
    if (ctx.tabId != null && ctx.s.tabs.has(ctx.tabId)) showIndicator(ctx.tabId);
    return result;
  } catch (e) {
    outcome = /^Blocked:/.test(e.message) ? 'blocked' : 'error';
    throw e;
  } finally {
    if (name !== 'browser_batch') logAction(ctx, name, input, outcome);
  }
}

async function runTool(ctx, name, input) {
  const { sid } = ctx;
  if (cancelled.has(ctx.key)) throw new Error('Cancelled: the call timed out while waiting for the previous one.');
  if (stopped.has(sid)) {
    if (name !== 'tabs_context_mcp') throw new Error('The user pressed Stop in Firefox. Do not continue in the browser unless the user asks you to.');
    stopped.delete(sid);
  }
  ctx.s = session(sid);
  const r = await runOne(ctx, name, input);
  if (r.content) return r;
  const content = [textBlock(r.text)];
  if (r.context !== 'none') content.push(textBlock(await tabContext(ctx.s, r.context === 'executed' ? ctx.tabId : null)));
  for (const data of r.images ?? []) content.push(imageBlock(data));
  if (r.nudge) content.push(textBlock(NUDGE));
  for (const t of r.extra ?? []) content.push(textBlock(t));
  return { content };
}

init();
