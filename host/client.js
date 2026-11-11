// MCP-side connection to a profile's native host socket. Connects lazily, reconnects on next call.
import net from 'node:net';
import { encodeLine, lineDecoder } from './framing.js';
import { listProfiles, socketPath, browserName } from './paths.js';
import { NONCE_RE, newNonce, proof, proofMatches } from './auth.js';

const NOT_CONNECTED = 'Firefox is not connected. Make sure Firefox is running with the Claude for Firefox extension enabled (run `cif doctor` to check the setup).';

// Connects to a profile's host. A profile with a secret (Windows) is authenticated both ways first: the socket
// is handed out only once the host proved it knows the secret, and `onMessage` gets what follows.
export function dial(p, onMessage = () => {}, { timeoutMs = 0, ...decoderOpts } = {}) {
  return new Promise((resolve, reject) => {
    const s = net.connect(p.pipe ?? socketPath(p.profileId));
    s.setEncoding('utf8');
    const t = timeoutMs && setTimeout(() => settle(Object.assign(new Error('Firefox did not answer in time.'), { code: 'ETIMEDOUT' })), timeoutMs);
    const settle = (err) => {
      clearTimeout(t);
      s.off('error', settle);
      s.on('error', () => {});
      if (err) { s.destroy(); reject(err); } else resolve(s);
    };
    s.once('error', settle);
    if (!p.secret) {
      s.once('connect', () => { s.on('data', lineDecoder(onMessage, decoderOpts)); settle(); });
      return;
    }
    const cn = newNonce();
    let hostOk = false;
    s.once('connect', () => s.write(encodeLine({ type: 'hello', nonce: cn })));
    s.on('data', lineDecoder((msg) => {
      if (hostOk) return onMessage(msg);
      if (msg.type === 'auth' && NONCE_RE.test(msg.nonce) && proofMatches(proof(p.secret, 'host', cn, msg.nonce), msg.proof)) {
        hostOk = true;
        s.write(encodeLine({ type: 'auth', proof: proof(p.secret, 'client', cn, msg.nonce) }));
        settle();
      } else settle(Object.assign(new Error('The host did not prove it knows the secret.'), { code: 'EAUTH' }));
    }, decoderOpts));
  });
}

// Profiles whose host answers on its socket (a crashed Firefox can leave a stale socket file or metadata behind).
export async function liveProfiles() {
  const all = listProfiles();
  const ok = await Promise.all(all.map((p) => dial(p, () => {}, { timeoutMs: 500 }).then((s) => { s.destroy(); return true; }, () => false)));
  return all.filter((_, i) => ok[i]);
}

export class BrowserClient {
  constructor() {
    this.socket = null;
    this.pending = new Map(); // id -> { resolve, reject, timer }
    this.nextId = 1;
    this.connecting = null;
    this.target = null; // profileId chosen with select_browser / switch_browser
    this.profileId = null; // profile of the open connection
  }

  // Concurrent tool calls share one connection attempt, so a session never owns two sockets (= two sids).
  connect() {
    if (this.socket) return Promise.resolve();
    this.connecting ??= this.open().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  // One profile connected: use it. Several: the user chooses (like Chrome), unless one was selected.
  async open() {
    let target = this.target && (listProfiles().find((p) => p.profileId === this.target) ?? { profileId: this.target });
    if (!target) {
      const live = await liveProfiles();
      if (!live.length) throw new Error(NOT_CONNECTED);
      if (live.length > 1) {
        throw new Error(`Several Firefox browsers are connected (${live.map((p) => `"${browserName(p)}"`).join(', ')}) and none is selected for this session. Call list_connected_browsers, ask the user which one to use, then call select_browser (or switch_browser to let the user pick in Firefox).`);
      }
      target = live[0];
    }
    // An oversized reply cannot be matched to its call: fail the pending calls now, not after the timeout,
    // but keep the connection (and with it the session and its tabs). The extension caps results below this.
    const socket = await dial(target, (msg) => this.onMessage(msg), { timeoutMs: 5000, maxLine: 64 * 1024 * 1024, onOversize: () => this.failPending('The reply from Firefox was too large. Ask for less at once.') })
      .catch((e) => { throw new Error(`Cannot reach Firefox (${e.code ?? 'error'}${e.code === 'EAUTH' || e.code === 'ETIMEDOUT' ? `: ${e.message}` : ''}). Is Firefox running with the extension enabled?`); });
    this.profileId = target.profileId;
    socket.on('close', () => {
      this.socket = null;
      this.failPending('Firefox disconnected (browser closed or extension reloaded).');
    });
    this.socket = socket;
  }

  failPending(message) {
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(message)); }
    this.pending.clear();
  }

  onMessage(msg) {
    if (msg.type !== 'response') return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg.result);
  }

  async request(method, params, timeoutMs = 45000) {
    await this.connect();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        // Tell the extension to stop working on it, so a late action cannot land after the error.
        this.socket?.write(encodeLine({ id: this.nextId++, method: 'cancel', params: { id } }));
        reject(new Error(`Timed out after ${timeoutMs / 1000}s waiting for Firefox. The page may be blocked by a dialog (alert/confirm) or still loading.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(encodeLine({ id, method, params }));
    });
  }

  // Later calls go to this profile; the session in the previous one ends (its tabs leave the group).
  select(profileId) {
    this.target = profileId;
    if (this.socket && this.profileId !== profileId) this.socket.destroy();
  }

  // Asks every connected profile to show a "use this Firefox" notification; the first click wins.
  async pair(timeoutMs = 120000) {
    const live = await liveProfiles();
    if (!live.length) throw new Error(NOT_CONNECTED);
    const sockets = [];
    let over = false;
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('No browser was selected within 2 minutes. Ask the user to click the Claude for Firefox notification in the Firefox they want to use, then try again.')), timeoutMs);
        let failed = 0;
        for (const p of live) {
          const fail = () => { if (++failed === live.length) { clearTimeout(timer); reject(new Error('No connected browser could show the request.')); } };
          dial(p, (msg) => {
            if (msg.type !== 'response' || msg.id !== 1) return;
            if (msg.error) return fail();
            clearTimeout(timer);
            resolve({ profileId: p.profileId, label: browserName({ ...p, label: msg.result?.label ?? p.label }) });
          }, { timeoutMs: 5000 }).then((s) => {
            if (over) return s.destroy();
            sockets.push(s);
            s.on('error', fail);
            s.write(encodeLine({ id: 1, method: 'pair', params: {} }));
          }, fail);
        }
      });
    } finally {
      over = true;
      for (const s of sockets) s.destroy(); // the other profiles drop their notification
    }
  }

  close() { this.socket?.destroy(); }
}
