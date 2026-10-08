'use strict';
// gif_creator: recordings of a session's tabs. GIF = one frame per screenshot and per action (overlays drawn
// at export, like Chrome); WebM = real-time video of the tab with the visible cursor (MediaRecorder on a
// canvas of this background page). Frames are taken only of pages that show nothing from a blocked site.

const REC_MAX_FRAMES = 600;
const REC_WIDTH = 960; // CSS px width of recorded frames
const REC_TICK_MS = 500; // WebM: one frame every 500 ms between actions
const REC_MAX_MS = 10 * 60 * 1000; // WebM: at most 10 minutes of capture
const REC_MAX_BYTES = 150 * 1024 * 1024; // WebM: at most 150 MB of video in memory
const REC_IDLE_MS = 3000; // WebM: nothing is captured once Claude has been idle this long

const dataUrlBlob = (url) => fetch(url).then((r) => r.blob());

// A frame may only show pages with no blocked content anywhere (fail closed, also for off-screen frames)
// and never a page that needs the user (login, CAPTCHA, payment: they type there, not Claude). That check
// runs live in the page, since a login form can appear without a navigation.
async function recordable(rec, tabId) {
  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab || !/^(https?|data):/i.test(tab.url) || CifPolicy.check(tab.url, denyList)) return null;
  if (attentionUrl.get(tabId) === tab.url) return null;
  if ((await blockedFrames(tabId)).out.size) return null;
  // Every frame: embedded sign-in or checkout forms count too. Any failure fails closed.
  const frames = (await browser.webNavigation.getAllFrames({ tabId }).catch(() => null)) ?? [];
  if (!frames.length) return null;
  const ctx = { sid: rec.sid, s: rec.s };
  const kinds = await Promise.all(frames.map((f) => agent(ctx, tabId, 'attention', [], { frameId: f.frameId }).catch(() => 'unknown')));
  return kinds.some(Boolean) ? null : tab;
}

// Checked before and after the capture; a commit in between (e.g. a redirect to a blocked site that
// is about to be left) discards the frame.
async function grab(rec, tabId, hideOverlays) {
  const seq = commitSeq.get(tabId);
  const tab = await recordable(rec, tabId);
  if (!tab) return null;
  if (hideOverlays) await overlays(tabId, true);
  let url;
  try { url = await browser.tabs.captureTab(tabId, { format: 'jpeg', quality: 75, scale: Math.min(1, REC_WIDTH / tab.width) }); }
  catch { return null; }
  finally { if (hideOverlays) overlays(tabId, false); }
  const after = await recordable(rec, tabId);
  if (!after || after.url !== tab.url || commitSeq.get(tabId) !== seq) return null;
  return { blob: await dataUrlBlob(url), cssWidth: tab.width };
}

function recStart(s, sid, tabId, format) {
  recStop(s);
  const rec = { format, sid, s, recording: true, frames: [], tabId, t0: Date.now(), video: null, capped: '' };
  s.rec = rec;
  if (format === 'webm') {
    const canvas = document.createElement('canvas');
    const stream = canvas.captureStream(0);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm', videoBitsPerSecond: 2500000 });
    const chunks = [];
    let bytes = 0;
    recorder.ondataavailable = (e) => {
      if (!e.data.size) return;
      chunks.push(e.data);
      bytes += e.data.size;
      if (bytes > REC_MAX_BYTES && rec.recording) { rec.capped = 'size limit (150 MB)'; recStop(s); }
    };
    const done = new Promise((r) => { recorder.onstop = () => r(new Blob(chunks, { type: 'video/webm' })); });
    rec.video = { canvas, track: stream.getVideoTracks()[0], recorder, done, started: false, busy: false };
    rec.timer = setInterval(() => recTick(rec), REC_TICK_MS);
    recTick(rec);
  }
  return rec;
}

// Captures only while Claude works (a tool call running or just ended) and the session is not paused.
async function recTick(rec) {
  const v = rec.video;
  if (!rec.recording || v.busy) return;
  if (Date.now() - rec.t0 > REC_MAX_MS) { rec.capped = 'time limit (10 minutes)'; recStop(rec.s); return; }
  if (paused.has(rec.sid) || (!rec.s.busy && Date.now() - (rec.s.lastEnd ?? 0) > REC_IDLE_MS)) return;
  v.busy = true;
  try {
    const f = await grab(rec, rec.tabId, false);
    if (!f || !rec.recording) return;
    const bmp = await createImageBitmap(f.blob);
    if (!rec.recording) return; // stopped while decoding: never start a recorder after stop
    if (!v.started) {
      v.canvas.width = bmp.width - (bmp.width % 2);
      v.canvas.height = bmp.height - (bmp.height % 2);
      v.recorder.start(1000);
      v.started = true;
    }
    v.canvas.getContext('2d').drawImage(bmp, 0, 0, v.canvas.width, v.canvas.height);
    v.track.requestFrame();
  } catch {} finally { v.busy = false; }
}

// Stops capturing; keeps the frames (GIF) or the finished video (WebM).
function recStop(s) {
  const rec = s.rec;
  if (!rec?.recording) return rec;
  rec.recording = false;
  clearInterval(rec.timer);
  if (rec.video) {
    if (rec.video.started) rec.video.recorder.stop();
    else rec.video.done = Promise.resolve(null);
  }
  return rec;
}

// Called by the tools: the screenshot the model just got, or the page right before an action.
async function recFrame(s, tabId, { data = null, cssWidth = 0, action = null } = {}) {
  const rec = s.rec;
  if (!rec?.recording) return;
  rec.tabId = tabId;
  if (rec.format === 'webm') { recTick(rec); return; }
  if (rec.frames.length >= REC_MAX_FRAMES) return;
  let f = null;
  // The model's own screenshot passed the capture checks (before and after) already.
  if (data && await recordable(rec, tabId)) f = { blob: await dataUrlBlob(`data:image/jpeg;base64,${data}`), cssWidth };
  else if (!data) f = await grab(rec, tabId, true);
  if (f && rec.recording && rec.frames.length < REC_MAX_FRAMES) rec.frames.push({ ...f, t: Date.now(), action });
}

const ORANGE = 'hsl(15 63% 60%)';

// Draws the export overlays of one frame (Chrome's options: click circle, drag arrow, label, progress, mark).
function drawOverlays(g, w, h, frame, i, n, o, k) {
  const a = frame.action;
  if (a && a.x != null) {
    const x = a.x * k, y = a.y * k;
    if (a.kind === 'drag' && a.x2 != null && o.showDragPaths) {
      const x2 = a.x2 * k, y2 = a.y2 * k, ang = Math.atan2(y2 - y, x2 - x);
      g.strokeStyle = 'hsl(0 75% 55%)';
      g.fillStyle = 'hsl(0 75% 55%)';
      g.lineWidth = 4;
      g.beginPath(); g.moveTo(x, y); g.lineTo(x2, y2); g.stroke();
      g.beginPath(); g.moveTo(x2, y2);
      g.lineTo(x2 - 14 * Math.cos(ang - 0.45), y2 - 14 * Math.sin(ang - 0.45));
      g.lineTo(x2 - 14 * Math.cos(ang + 0.45), y2 - 14 * Math.sin(ang + 0.45));
      g.fill();
    } else if (o.showClickIndicators && a.kind !== 'type' && a.kind !== 'key') {
      g.strokeStyle = ORANGE; g.lineWidth = 4;
      g.beginPath(); g.arc(x, y, 18, 0, Math.PI * 2); g.stroke();
      g.fillStyle = 'hsl(15 63% 60% / .35)'; g.beginPath(); g.arc(x, y, 18, 0, Math.PI * 2); g.fill();
    }
  }
  if (a?.label && o.showActionLabels) {
    g.font = '600 15px system-ui, sans-serif';
    const text = a.label.length > 70 ? a.label.slice(0, 69) + '…' : a.label;
    const tw = g.measureText(text).width;
    g.fillStyle = 'rgb(20 18 17 / .88)';
    g.beginPath(); g.roundRect(12, 12, tw + 24, 32, 8); g.fill();
    g.fillStyle = '#fff'; g.fillText(text, 24, 33);
  }
  if (o.showProgressBar && n > 1) { g.fillStyle = ORANGE; g.fillRect(0, h - 5, (w * (i + 1)) / n, 5); }
  if (o.showWatermark) {
    g.fillStyle = ORANGE;
    g.beginPath(); g.roundRect(w - 40, h - 44, 28, 28, 7); g.fill();
    g.fillStyle = '#fff';
    g.beginPath(); g.moveTo(w - 32, h - 38); g.lineTo(w - 17, h - 28); g.lineTo(w - 24, h - 26); g.lineTo(w - 28, h - 19); g.fill();
  }
}

async function encodeGif(rec, options = {}) {
  const o = { showClickIndicators: true, showDragPaths: true, showActionLabels: true, showProgressBar: true, showWatermark: true, ...options };
  const q = Math.min(30, Math.max(1, Number(o.quality) || 10));
  const colors = q <= 10 ? 256 : q <= 20 ? 128 : 64;
  const frames = rec.frames;
  const first = await createImageBitmap(frames[0].blob);
  const w = first.width, h = first.height;
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  const gif = gifenc.GIFEncoder();
  for (let i = 0; i < frames.length; i++) {
    await sleep(0); // let navigation guards and other events run between frames
    const bmp = i ? await createImageBitmap(frames[i].blob) : first;
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
    const fit = Math.min(w / bmp.width, h / bmp.height);
    g.drawImage(bmp, 0, 0, bmp.width * fit, bmp.height * fit);
    drawOverlays(g, w, h, frames[i], i, frames.length, o, (bmp.width * fit) / (frames[i].cssWidth || bmp.width));
    const { data } = g.getImageData(0, 0, w, h);
    const palette = gifenc.quantize(data, colors);
    const delay = i === frames.length - 1 ? 2500 : frames[i].action ? 1000 : 700;
    gif.writeFrame(gifenc.applyPalette(data, palette), w, h, { palette, delay });
  }
  gif.finish();
  return { blob: new Blob([gif.bytes()], { type: 'image/gif' }), w, h };
}

// Saves a blob to the Downloads folder; resolves with the full path once the file is complete.
async function saveDownload(blob, filename, sid) {
  const url = URL.createObjectURL(blob);
  try {
    const id = await browser.downloads.download({ url, filename, saveAs: false, conflictAction: 'uniquify' });
    ownDownloads.add(id);
    downloads.set(id, sid);
    for (let i = 0; i < 300; i++) {
      const [d] = await browser.downloads.search({ id });
      if (d?.state === 'complete') return d.filename;
      if (d?.state === 'interrupted') throw new Error(`The download failed (${d.error}).`);
      await sleep(100);
    }
    throw new Error('The download did not finish in 30 seconds.');
  } finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
}

const safeName = (name, ext) => {
  const base = String(name || '').split(/[\\/]/).pop().replace(/[^\w.\- ]+/g, '_').replace(/^\.+/, '').slice(0, 100);
  return base ? (base.toLowerCase().endsWith(`.${ext}`) ? base : `${base}.${ext}`) : `recording-${Date.now()}.${ext}`;
};

const kb = (n) => `${Math.round(n / 1024)} KB`;

async function gifCreator(ctx, input) {
  const tab = await requireTab(ctx, input.tabId);
  const s = ctx.s;
  switch (input.action) {
    case 'start_recording': {
      const format = input.format === 'webm' ? 'webm' : 'gif';
      ensureLive(ctx);
      recStart(s, ctx.sid, tab.id, format);
      return format === 'webm'
        ? { text: 'Started recording a WebM video of the tab. Every page change and action is recorded in real time until stop_recording.', context: 'executed' }
        : { text: 'Started recording. Take a screenshot now to capture the initial state as the first frame.', context: 'executed' };
    }
    case 'stop_recording': {
      const rec = recStop(s);
      if (!rec) throw new Error('No recording in progress. Start one with action "start_recording".');
      if (rec.format === 'webm') return { text: `Stopped recording (${Math.round((Date.now() - rec.t0) / 1000)} s of video). Use action "export" to save it.`, context: 'executed' };
      return { text: `Stopped recording. ${rec.frames.length} frame${rec.frames.length === 1 ? '' : 's'} captured. Use action "export" to create the GIF.`, context: 'executed' };
    }
    case 'clear': {
      recStop(s);
      s.rec = null;
      return { text: 'Cleared the recording and discarded all frames.', context: 'executed' };
    }
    case 'export': {
      const rec = s.rec;
      if (!rec) throw new Error('Nothing to export. Start a recording with action "start_recording" first.');
      if (!input.download && !Array.isArray(input.coordinate)) throw new Error('export needs download: true, or a coordinate to drop the file onto.');
      let file, detail;
      if (rec.format === 'webm') {
        recStop(s);
        const blob = await rec.video.done;
        if (!blob?.size) throw new Error('The video is empty: no page could be recorded (blocked sites and pages that need the user are never recorded).');
        file = { blob, name: safeName(input.filename, 'webm'), type: 'video/webm' };
        detail = `WebM video, ${kb(blob.size)}${rec.capped ? `, stopped at the ${rec.capped}` : ''}`;
      } else {
        if (!rec.frames.length) throw new Error('No frames to export. Take screenshots or perform actions while recording.');
        const { blob, w, h } = await encodeGif(rec, input.options);
        file = { blob, name: safeName(input.filename, 'gif'), type: 'image/gif' };
        detail = `${rec.frames.length} frames, ${w}x${h}, ${kb(blob.size)}`;
      }
      ensureLive(ctx);
      if (input.download) {
        const path = await saveDownload(file.blob, file.name, ctx.sid);
        return { text: `Exported ${file.name} (${detail}) and downloaded it to ${shortPath(path)}`, context: 'executed' };
      }
      requireWeb(tab.url);
      const p = await pointOf(ctx, tab, null, input.coordinate);
      const b64 = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(String(fr.result).split(',')[1]); fr.readAsDataURL(file.blob); });
      await dropFiles(ctx, tab, p, [{ name: file.name, type: file.type, b64 }]);
      return { text: `Exported ${file.name} (${detail}) and dropped it ${p.label}`, context: 'executed' };
    }
    default:
      throw new Error(`Unknown gif_creator action "${input.action}".`);
  }
}
