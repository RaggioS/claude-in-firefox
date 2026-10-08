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
  let result, error;
  try {
    if (method !== 'tool') throw new Error(`Unknown method ${method}`);
    result = await Promise.race([
      runTool(sid, params.name, params.input ?? {}),
      sleep(TOOL_TIMEOUT_MS).then(() => { throw new Error('Firefox did not answer in time. The page may be blocked by a dialog (alert/confirm) or still loading.'); }),
    ]);
  } catch (e) {
    error = e.message || String(e);
  }
  port?.postMessage({ type: 'response', sid, id, result, error });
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
async function createTab(s) {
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

async function requireTab(s, tabId) {
  if (typeof tabId !== 'number' || !s.tabs.has(tabId)) {
    throw new Error(`Tab ${tabId} is not in this session's group. Use tabs_context_mcp to get valid tab IDs.`);
  }
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab) { s.tabs.delete(tabId); throw new Error(`Tab ${tabId} no longer exists. Use tabs_context_mcp to get valid tab IDs.`); }
  return tab;
}

function requireAllowed(url) {
  const why = CifPolicy.check(url, denyList);
  if (why) throw new Error(`Blocked: ${why}`);
}

// ---------- page-side helpers ----------

// Runs an op of content/agent.js in the tab's top frame. The agent re-checks the deny-list
// against the frame's own location, so a redirect between check and injection cannot slip through.
async function agent(tabId, op, args = [], extraFiles = []) {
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

// A fresh tab's initial about:blank can finish after this listener is attached: when the target is a
// real URL, ignore about:blank events so they are not mistaken for the end of the navigation.
function waitForLoad(tabId, { skipBlank = false, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    const done = (ok) => {
      browser.webNavigation.onCompleted.removeListener(onDone);
      browser.webNavigation.onErrorOccurred.removeListener(onErr);
      clearTimeout(timer);
      resolve(ok);
    };
    const mine = (d) => d.tabId === tabId && d.frameId === 0 && !(skipBlank && d.url === 'about:blank');
    const onDone = (d) => { if (mine(d)) done({ ok: true }); };
    // NS_BINDING_ABORTED (0x804B0002) also fires when Firefox moves a load to another process; the load goes on.
    const onErr = (d) => { if (mine(d) && !/2152398850|NS_BINDING_ABORTED/.test(d.error)) done({ ok: false, error: `${d.error} (${d.url})` }); };
    const timer = setTimeout(() => done({ ok: false, error: 'still loading after 30 s' }), timeoutMs);
    browser.webNavigation.onCompleted.addListener(onDone);
    browser.webNavigation.onErrorOccurred.addListener(onErr);
  });
}

function normalizeUrl(url) {
  const u = url.trim();
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(u)) return 'http://' + u;
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return u;
  return 'https://' + u;
}

function logAction(sid, name, input, url) {
  let host = '';
  try { host = new URL(url).hostname; } catch {}
  // Never store typed text or code: only the tool, the action and the model's own summary.
  audit.push({ t: Date.now(), sid: sid.slice(0, 8), tool: name, action: input.action ?? '', summary: String(input.action_summary ?? '').slice(0, 200), host });
  if (audit.length > 500) audit.splice(0, audit.length - 500);
  browser.storage.local.set({ audit });
}

// ---------- tools ----------

const TOOLS = {
  async tabs_context_mcp(s, input) {
    if (input.createIfEmpty && !(await liveTabs(s)).length) await createTab(s);
    return text(await contextText(s));
  },

  async tabs_create_mcp(s) {
    const tab = await createTab(s);
    return text(`Created new tab. Tab ID: ${tab.id}\n\n${await contextText(s)}`);
  },

  async tabs_close_mcp(s, { tabId }) {
    await requireTab(s, tabId);
    await browser.tabs.remove(tabId);
    s.tabs.delete(tabId);
    return text(`Closed tab ${tabId}.\n\n${await contextText(s)}`);
  },

  async navigate(s, { url, tabId }) {
    let prefix = '';
    if (tabId == null) {
      if (url === 'back' || url === 'forward') throw new Error('tabId is required for url "back"/"forward".');
      if (!(await liveTabs(s)).length) await createTab(s);
      tabId = (await liveTabs(s))[0].id;
      prefix = `${await contextText(s)}\n\n`;
    }
    await requireTab(s, tabId);
    const loaded = waitForLoad(tabId, { skipBlank: url !== 'back' && url !== 'forward' });
    if (url === 'back') await browser.tabs.goBack(tabId);
    else if (url === 'forward') await browser.tabs.goForward(tabId);
    else {
      const target = normalizeUrl(url);
      requireAllowed(target);
      await browser.tabs.update(tabId, { url: target });
    }
    const load = await loaded;
    const tab = await browser.tabs.get(tabId);
    const blocked = CifPolicy.check(tab.url, denyList);
    if (blocked) return text(`${prefix}The page redirected to a blocked site: ${blocked}`);
    const status = load.ok ? 'Navigated' : `Navigation did not complete (${load.error}). Current page`;
    return text(`${prefix}${status} to ${tab.url}\nTitle: ${tab.title || ''}`);
  },

  async computer(s, input) {
    const tab = await requireTab(s, input.tabId);
    const { action } = input;
    if (action === 'wait') {
      await sleep(Math.min(Math.max(input.duration ?? 1, 0), 10) * 1000);
      return text(`Waited ${input.duration ?? 1} seconds.`);
    }
    requireAllowed(tab.url);
    if (action === 'screenshot') return screenshot(s, tab, input.scale ?? 1);
    if (action === 'zoom') return zoom(s, tab, input.region, input.scale ?? 1);
    throw new Error(`computer action "${action}" is not available yet in this build.`);
  },

  async get_page_text(s, { tabId }) {
    const tab = await requireTab(s, tabId);
    requireAllowed(tab.url);
    const { title, url, text: body } = await agent(tabId, 'pageText', [], ['vendor/Readability.js']);
    const clipped = body.length > MAX_TEXT ? body.slice(0, MAX_TEXT) + `\n\n[Truncated: ${body.length} characters in total]` : body;
    return text(`Title: ${title}\nURL: ${url}\n\n${clipped}`);
  },

  async javascript_tool(s, { tabId, text: code }) {
    const tab = await requireTab(s, tabId);
    requireAllowed(tab.url);
    const { value, note } = await agent(tabId, 'evaluate', [code]);
    return text(note ? `${value}\n\n(${note})` : value);
  },
};

// Coordinate frame = the scale-1 screenshot image. frame scale maps frame px to CSS px (css = frame / scale).
async function viewport(tab) {
  try { return await agent(tab.id, 'viewport'); }
  catch { return { w: tab.width, h: tab.height, dpr: 1, sx: 0, sy: 0 }; }
}

async function screenshot(s, tab, scale) {
  const vp = await viewport(tab);
  const frameScale = Math.min(1, MAX_EDGE / Math.max(vp.w, vp.h));
  s.frame.set(tab.id, frameScale);
  const fw = Math.round(vp.w * frameScale), fh = Math.round(vp.h * frameScale);
  const dataUrl = await browser.tabs.captureTab(tab.id, { format: 'jpeg', quality: 80, scale: frameScale * scale });
  const note = scale < 1 ? ` Image scaled to ${Math.round(fw * scale)}x${Math.round(fh * scale)}; coordinates are still in the ${fw}x${fh} frame.` : '';
  return {
    content: [
      { type: 'text', text: `Screenshot of tab ${tab.id} (${tab.url}). Coordinate frame: ${fw}x${fh}.${note}` },
      { type: 'image', mimeType: 'image/jpeg', data: dataUrl.slice(dataUrl.indexOf(',') + 1) },
    ],
  };
}

async function zoom(s, tab, region, scale) {
  if (!Array.isArray(region) || region.length !== 4) throw new Error('zoom requires region [x0, y0, x1, y1].');
  const vp = await viewport(tab);
  const frameScale = s.frame.get(tab.id) ?? Math.min(1, MAX_EDGE / Math.max(vp.w, vp.h));
  const [x0, y0, x1, y1] = region.map((v) => v / frameScale);
  const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
  // captureTab rects are document-relative, regions are viewport-relative.
  const rect = { x: x0 + vp.sx, y: y0 + vp.sy, width: w, height: h };
  const detail = Math.min(vp.dpr, MAX_EDGE / Math.max(w, h)) * scale;
  const dataUrl = await browser.tabs.captureTab(tab.id, { format: 'jpeg', quality: 85, rect, scale: detail });
  return {
    content: [
      { type: 'text', text: `Zoomed region [${region.join(', ')}] of tab ${tab.id}.` },
      { type: 'image', mimeType: 'image/jpeg', data: dataUrl.slice(dataUrl.indexOf(',') + 1) },
    ],
  };
}

async function runTool(sid, name, input) {
  if (stopped.has(sid)) {
    if (name !== 'tabs_context_mcp') throw new Error('The user pressed Stop in Firefox. Do not continue in the browser unless the user asks you to.');
    stopped.delete(sid);
  }
  const handler = TOOLS[name];
  if (!handler) throw new Error(`Tool ${name} is not supported by this extension version.`);
  const s = session(sid);
  const result = await handler(s, input);
  if (input.tabId != null) {
    const tab = await browser.tabs.get(input.tabId).catch(() => null);
    if (tab) { logAction(sid, name, input, tab.url); if (s.tabs.has(tab.id)) showIndicator(tab.id); }
  }
  return result;
}

init();
