'use strict';
// Background page: native host link, per-session tab groups, tool handlers.
// A session is one Claude Code conversation (one MCP connection, identified by sid).

const HOST = 'claude_in_firefox';
const IDLE_MS = 15 * 60 * 1000;
const TOOL_TIMEOUT_MS = 40000;
const MAX_EDGE = 1568; // longest screenshot edge sent to the model
const MAX_TEXT = 90000;

let port = null;
let backoff = 500;
let profile = null;
let denyList = [];
const sessions = new Map(); // sid -> { tabs: Set<number>, groupId, windowId, lastActive, frame: Map<tabId, scale> }
const stopped = new Set(); // sids the user stopped from the page indicator
const cancelled = new Map(); // `${sid}:${id}` -> time; timed-out or cancelled calls must not act any more
const queues = new Map(); // sid -> tail promise; one tool call at a time per session
const audit = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (t) => ({ content: [{ type: 'text', text: t }] });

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

async function handleRequest({ sid, id, method, params }) {
  if (method === 'cancel') { cancelled.set(`${sid}:${params?.id}`, Date.now()); return; }
  const ctx = { sid, key: `${sid}:${id}`, s: null, tabId: null, url: '' };
  const deadline = Date.now() + TOOL_TIMEOUT_MS;
  let result, error;
  try {
    if (method !== 'tool') throw new Error(`Unknown method ${method}`);
    // The race settles the queue slot at the deadline even if the page hangs (alert), so later calls
    // still run; the hung call is marked cancelled and ensureLive stops its remaining side effects.
    result = await serial(sid, () => Promise.race([
      runTool(ctx, params.name, params.input ?? {}),
      sleep(Math.max(0, deadline - Date.now())).then(() => {
        cancelled.set(ctx.key, Date.now());
        throw new Error('Firefox did not answer in time. The page may be blocked by a dialog (alert/confirm) or still loading.');
      }),
    ]));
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

// Called before every side effect: the session may have ended, been stopped, or this call timed out.
function ensureLive(ctx) {
  if (sessions.get(ctx.sid) !== ctx.s || stopped.has(ctx.sid) || cancelled.has(ctx.key)) {
    throw new Error('Cancelled: the session ended, the user pressed Stop, or the call timed out.');
  }
}

// ---------- sessions ----------

function session(sid) {
  let s = sessions.get(sid);
  if (!s) {
    s = { tabs: new Set(), groupId: null, windowId: null, lastActive: Date.now(), frame: new Map() };
    sessions.set(sid, s);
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
  for (const tabId of tabIds) removeIndicator(tabId);
  if (tabIds.length) browser.tabs.ungroup(tabIds).catch(() => {});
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
  for (const [sid, s] of sessions) if (now - s.lastActive > IDLE_MS) endSession(sid);
  for (const [key, t] of cancelled) if (now - t > 5 * 60000) cancelled.delete(key);
}, 60000);

browser.tabs.onRemoved.addListener((tabId) => {
  for (const s of sessions.values()) { s.tabs.delete(tabId); s.frame.delete(tabId); }
});

// Tabs opened from a session tab (target=_blank, window.open) belong to that session too.
browser.tabs.onCreated.addListener((tab) => {
  const [, s] = sessionOfTab(tab.openerTabId);
  if (!s) return;
  s.tabs.add(tab.id);
  if (s.groupId != null) browser.tabs.group({ groupId: s.groupId, tabIds: [tab.id] }).catch(() => {});
});

// New document in a session tab: put the indicator back.
browser.webNavigation.onCompleted.addListener(({ tabId, frameId, url }) => {
  if (frameId === 0 && sessionOfTab(tabId)[1] && !CifPolicy.check(url, denyList)) showIndicator(tabId);
});

browser.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== 'stop' || !sender.tab) return;
  const [sid] = sessionOfTab(sender.tab.id);
  if (sid) stopSession(sid);
});

async function addToGroup(s, tabId) {
  s.tabs.add(tabId);
  if (s.groupId == null) {
    s.groupId = await browser.tabs.group({ tabIds: [tabId], createProperties: { windowId: s.windowId } });
    await browser.tabGroups.update(s.groupId, { title: 'Claude', color: 'orange' });
  } else {
    s.groupId = await browser.tabs.group({ groupId: s.groupId, tabIds: [tabId] }).catch(async () => {
      // The group disappears when its last tab closes: start a new one.
      const g = await browser.tabs.group({ tabIds: [tabId], createProperties: { windowId: s.windowId } });
      await browser.tabGroups.update(g, { title: 'Claude', color: 'orange' });
      return g;
    });
  }
}

// A dedicated, unfocused window keeps the user's own tabs and focus untouched.
async function createTab(ctx) {
  const { s } = ctx;
  ensureLive(ctx);
  let tab;
  const win = s.windowId != null && await browser.windows.get(s.windowId).catch(() => null);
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

async function contextText(s) {
  const tabs = await liveTabs(s);
  if (!tabs.length) return 'No MCP tab group exists for this session. Use tabs_context_mcp with createIfEmpty: true to create one.';
  return 'Tab Context:\n- Available tabs:\n' + tabs.map((t) => `  • tabId ${t.id}: "${t.title || ''}" (${t.url})`).join('\n');
}

// Resolves a session tab and records it on ctx (audit log + indicator use only resolved session tabs).
async function requireTab(ctx, tabId) {
  const { s } = ctx;
  if (typeof tabId !== 'number' || !s.tabs.has(tabId)) {
    throw new Error(`Tab ${tabId} is not in this session's group. Use tabs_context_mcp to get valid tab IDs.`);
  }
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab) { s.tabs.delete(tabId); throw new Error(`Tab ${tabId} no longer exists. Use tabs_context_mcp to get valid tab IDs.`); }
  ctx.tabId = tabId;
  ctx.url = tab.url;
  return tab;
}

function requireAllowed(url) {
  const why = CifPolicy.check(url, denyList);
  if (why) throw new Error(`Blocked: ${why}`);
}

// ---------- page-side helpers ----------

// Runs an op of content/agent.js in the tab's top frame. The agent re-checks the deny-list
// against the frame's own location, so a redirect between check and injection cannot slip through.
async function agent(ctx, tabId, op, args = [], extraFiles = []) {
  ensureLive(ctx);
  const target = { tabId, frameIds: [0] };
  await browser.scripting.executeScript({ target, files: ['policy.js', ...extraFiles, 'content/agent.js'] });
  const [r] = await browser.scripting.executeScript({
    target,
    func: (op, args, denyList) => globalThis.__cifAgent.run(op, args, denyList),
    args: [op, args, denyList],
  });
  if (r?.error) throw new Error(String(r.error));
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
// URL, about:blank events are ignored.
function waitForLoad(tabId, { skipBlank = false, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    let committed = false;
    const done = (ok) => {
      browser.webNavigation.onCommitted.removeListener(onCommit);
      browser.webNavigation.onCompleted.removeListener(onDone);
      browser.webNavigation.onErrorOccurred.removeListener(onErr);
      clearTimeout(timer);
      resolve(ok);
    };
    const mine = (d) => d.tabId === tabId && d.frameId === 0 && !(skipBlank && d.url === 'about:blank');
    const onCommit = (d) => { if (mine(d)) committed = true; };
    const onDone = (d) => { if (mine(d) && committed) done({ ok: true }); };
    // NS_BINDING_ABORTED (0x804B0002) also fires when Firefox moves a load to another process; the load goes on.
    const onErr = (d) => { if (mine(d) && !/2152398850|NS_BINDING_ABORTED/.test(d.error)) done({ ok: false, error: `${d.error} (${d.url})` }); };
    const timer = setTimeout(() => done({ ok: false, error: 'still loading after 30 s' }), timeoutMs);
    browser.webNavigation.onCommitted.addListener(onCommit);
    browser.webNavigation.onCompleted.addListener(onDone);
    browser.webNavigation.onErrorOccurred.addListener(onErr);
  });
}

// 'example.com:8080/x' must not be read as scheme 'example.com:'; only known schemes pass through.
function normalizeUrl(url) {
  const u = String(url).trim();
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

// ---------- tools ----------

const TOOLS = {
  async tabs_context_mcp(ctx, input) {
    if (input.createIfEmpty && !(await liveTabs(ctx.s)).length) await createTab(ctx);
    return text(await contextText(ctx.s));
  },

  async tabs_create_mcp(ctx) {
    const tab = await createTab(ctx);
    return text(`Created new tab. Tab ID: ${tab.id}\n\n${await contextText(ctx.s)}`);
  },

  async tabs_close_mcp(ctx, { tabId }) {
    await requireTab(ctx, tabId);
    ensureLive(ctx);
    await browser.tabs.remove(tabId);
    ctx.s.tabs.delete(tabId);
    ctx.tabId = null; // gone: no indicator to show
    return text(`Closed tab ${tabId}.\n\n${await contextText(ctx.s)}`);
  },

  async navigate(ctx, { url, tabId }) {
    const { s } = ctx;
    let prefix = '';
    if (tabId == null) {
      if (url === 'back' || url === 'forward') throw new Error('tabId is required for url "back"/"forward".');
      if (!(await liveTabs(s)).length) await createTab(ctx);
      tabId = (await liveTabs(s))[0].id;
      prefix = `${await contextText(s)}\n\n`;
    }
    await requireTab(ctx, tabId);
    const history = url === 'back' || url === 'forward';
    const target = history ? null : normalizeUrl(url);
    if (target) requireAllowed(target);
    ensureLive(ctx);
    const loaded = waitForLoad(tabId, { skipBlank: target != null && target !== 'about:blank' });
    if (url === 'back') await browser.tabs.goBack(tabId);
    else if (url === 'forward') await browser.tabs.goForward(tabId);
    else await browser.tabs.update(tabId, { url: target });
    const load = await loaded;
    const tab = await browser.tabs.get(tabId);
    ctx.url = tab.url;
    const blocked = CifPolicy.check(tab.url, denyList);
    if (blocked) {
      // A redirect (or history entry) landed on a denied site: leave it right away.
      await browser.tabs.update(tabId, { url: 'about:blank' }).catch(() => {});
      throw new Error(`Blocked: the page went to a blocked site. ${blocked}`);
    }
    const status = load.ok ? 'Navigated' : `Navigation did not complete (${load.error}). Current page`;
    return text(`${prefix}${status} to ${tab.url}\nTitle: ${tab.title || ''}`);
  },

  async computer(ctx, input) {
    const tab = await requireTab(ctx, input.tabId);
    const { action } = input;
    if (action === 'wait') {
      await sleep(Math.min(Math.max(input.duration ?? 1, 0), 10) * 1000);
      return text(`Waited ${input.duration ?? 1} seconds.`);
    }
    requireAllowed(tab.url);
    if (action === 'screenshot') return screenshot(ctx, tab, input.scale ?? 1);
    if (action === 'zoom') return zoom(ctx, tab, input.region, input.scale ?? 1);
    throw new Error(`computer action "${action}" is not available yet in this build.`);
  },

  async get_page_text(ctx, { tabId }) {
    const tab = await requireTab(ctx, tabId);
    requireAllowed(tab.url);
    const { title, url, text: body } = await agent(ctx, tabId, 'pageText', [], ['vendor/Readability.js']);
    const clipped = body.length > MAX_TEXT ? body.slice(0, MAX_TEXT) + `\n\n[Truncated: ${body.length} characters in total]` : body;
    return text(`Title: ${title}\nURL: ${url}\n\n${clipped}`);
  },

  async javascript_tool(ctx, { tabId, text: code }) {
    const tab = await requireTab(ctx, tabId);
    requireAllowed(tab.url);
    const { value } = await agent(ctx, tabId, 'evaluate', [code]);
    return text(value);
  },
};

// Coordinate frame = the scale-1 screenshot image. frame scale maps frame px to CSS px (css = frame / scale).
// Falls back to the tab size only when the page cannot be scripted; a deny-list hit or a cancel propagates.
async function viewport(ctx, tab) {
  try { return await agent(ctx, tab.id, 'viewport'); }
  catch (e) {
    if (/^(Blocked|Cancelled):/.test(e.message)) throw e;
    return { w: tab.width, h: tab.height, dpr: 1, sx: 0, sy: 0 };
  }
}

// An image shows every frame, so any deny-listed frame (e.g. an embedded login) blocks the capture.
// Checked before and after capturing: a navigation in between must not leak into the image.
// ponytail: whole-tab check, also refuses when the denied frame is scrolled out of view; add a
// per-frame visibility check if this blocks real work.
async function requireCapturable(tabId) {
  const tab = await browser.tabs.get(tabId);
  requireAllowed(tab.url);
  for (const f of (await browser.webNavigation.getAllFrames({ tabId })) ?? []) {
    if (/^https?:/.test(f.url)) requireAllowed(f.url);
  }
}

async function capture(tabId, options) {
  await requireCapturable(tabId);
  const dataUrl = await browser.tabs.captureTab(tabId, options);
  await requireCapturable(tabId);
  return dataUrl.slice(dataUrl.indexOf(',') + 1);
}

async function screenshot(ctx, tab, scale) {
  const vp = await viewport(ctx, tab);
  const frameScale = Math.min(1, MAX_EDGE / Math.max(vp.w, vp.h));
  ctx.s.frame.set(tab.id, frameScale);
  const fw = Math.round(vp.w * frameScale), fh = Math.round(vp.h * frameScale);
  const data = await capture(tab.id, { format: 'jpeg', quality: 80, scale: frameScale * scale });
  const note = scale < 1 ? ` Image scaled to ${Math.round(fw * scale)}x${Math.round(fh * scale)}; coordinates are still in the ${fw}x${fh} frame.` : '';
  return {
    content: [
      { type: 'text', text: `Screenshot of tab ${tab.id} (${tab.url}). Coordinate frame: ${fw}x${fh}.${note}` },
      { type: 'image', mimeType: 'image/jpeg', data },
    ],
  };
}

async function zoom(ctx, tab, region, scale) {
  if (!Array.isArray(region) || region.length !== 4) throw new Error('zoom requires region [x0, y0, x1, y1].');
  const vp = await viewport(ctx, tab);
  const frameScale = ctx.s.frame.get(tab.id) ?? Math.min(1, MAX_EDGE / Math.max(vp.w, vp.h));
  const [x0, y0, x1, y1] = region.map((v) => v / frameScale);
  const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
  // captureTab rects are document-relative, regions are viewport-relative.
  const rect = { x: x0 + vp.sx, y: y0 + vp.sy, width: w, height: h };
  const detail = Math.min(vp.dpr, MAX_EDGE / Math.max(w, h)) * scale;
  const data = await capture(tab.id, { format: 'jpeg', quality: 85, rect, scale: detail });
  return {
    content: [
      { type: 'text', text: `Zoomed region [${region.join(', ')}] of tab ${tab.id}.` },
      { type: 'image', mimeType: 'image/jpeg', data },
    ],
  };
}

async function runTool(ctx, name, input) {
  const { sid } = ctx;
  if (cancelled.has(ctx.key)) throw new Error('Cancelled: the call timed out while waiting for the previous one.');
  if (stopped.has(sid)) {
    if (name !== 'tabs_context_mcp') throw new Error('The user pressed Stop in Firefox. Do not continue in the browser unless the user asks you to.');
    stopped.delete(sid);
  }
  const handler = TOOLS[name];
  if (!handler) throw new Error(`Tool ${name} is not supported by this extension version.`);
  ctx.s = session(sid);
  let outcome = 'ok';
  try {
    const result = await handler(ctx, input);
    ensureLive(ctx);
    if (ctx.tabId != null) showIndicator(ctx.tabId);
    return result;
  } catch (e) {
    outcome = /^Blocked:/.test(e.message) ? 'blocked' : 'error';
    throw e;
  } finally {
    if (ctx.tabId != null) logAction(ctx, name, input, outcome);
  }
}

init();
