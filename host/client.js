// MCP-side connection to a profile's native host socket. Connects lazily, reconnects on next call.
import net from 'node:net';
import { encodeLine, lineDecoder } from './framing.js';
import { listProfiles, socketPath } from './paths.js';

export class BrowserClient {
  constructor() {
    this.socket = null;
    this.pending = new Map(); // id -> { resolve, reject, timer }
    this.nextId = 1;
    this.connecting = null;
  }

  // Concurrent tool calls share one connection attempt, so a session never owns two sockets (= two sids).
  connect() {
    if (this.socket) return Promise.resolve();
    this.connecting ??= this.open().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  async open() {
    const target = listProfiles()[0]?.profileId; // most recently started profile
    if (!target) {
      throw new Error('Firefox is not connected. Make sure Firefox is running with the Claude in Firefox extension enabled (run `cif doctor` to check the setup).');
    }
    const socket = net.connect(socketPath(target));
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', (e) => reject(new Error(`Cannot reach Firefox (${e.code}). Is Firefox running with the extension enabled?`)));
    });
    socket.setEncoding('utf8');
    // An oversized reply cannot be matched to its call: fail the pending calls now, not after the timeout,
    // but keep the connection (and with it the session and its tabs). The extension caps results below this.
    socket.on('data', lineDecoder((msg) => this.onMessage(msg), { maxLine: 64 * 1024 * 1024, onOversize: () => this.failPending('The reply from Firefox was too large. Ask for less at once.') }));
    socket.on('error', () => {});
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

  close() { this.socket?.destroy(); }
}
