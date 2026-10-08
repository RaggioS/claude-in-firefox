// Fixture pages for the end-to-end run, served on 127.0.0.1 only.
import http from 'node:http';

const page = (title, body, head = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head>
<body style="margin:0;font:16px system-ui;background:#00c853">${body}</body></html>`;

const ARTICLE = Array.from({ length: 8 }, (_, i) => `<p>Paragraph ${i + 1} of the fixture article. ${'Lorem ipsum dolor sit amet. '.repeat(6)}</p>`).join('');

const routes = {
  '/plain': [{}, page('Plain fixture', `<script>window.pageVar = 42; console.log('early-plain');</script>
<main><h1>Fixture heading</h1><article>${ARTICLE}</article></main><div style="height:2500px"></div>`)],
  '/csp': [{ 'Content-Security-Policy': "script-src 'self'; style-src 'self'" }, page('CSP fixture', '<h1 id="t">Strict CSP</h1>')],
  '/style-csp': [{ 'Content-Security-Policy': "style-src 'self'" }, page('Style CSP fixture', '<h1>Strict style CSP</h1>')],
  '/redirect': [{ Location: 'http://127.0.0.1:8765/plain' }, '', 302],
  '/form': [{}, page('Form fixture', `<main><h1>Sign up</h1><form id="f" onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'submitted:' + this.name.value">
<label>Full name <input name="name" placeholder="Your name"></label>
<label>Country <select name="country"><option value="it">Italy</option><option value="fr">France</option></select></label>
<label><input type="checkbox" name="terms"> Accept terms</label>
<button type="submit">Create account</button></form>
<button id="log" onclick="console.error('fixture-error ' + 7); fetch('/api/ping?x=1')">Log and fetch</button>
<p id="out"></p><iframe id="child" title="Child frame" src="http://localhost:8765/child" width="400" height="150"></iframe></main>`)],
  '/child': [{}, page('Child', '<button id="inner" onclick="this.textContent=\'inner clicked\'">Inner button</button>')],
  '/api/ping?x=1': [{ 'Content-Type': 'application/json' }, '{"ok":true}'],
  '/api/ping': [{ 'Content-Type': 'application/json', 'Set-Cookie': 'sid=secret-cookie' }, '{"ok":true}'],
  '/redir-deny': [{ Location: 'http://www.paypal.com/pixel?step=2' }, '', 302],
  // A denied frame inside a closed shadow root, a srcdoc frame, and requests that must not be logged.
  '/deny-frames': [{}, page('Deny frames fixture', `<main><h1>Frames</h1><div id="host"></div>
<iframe id="sd" title="Srcdoc frame" srcdoc="<button onclick=&quot;this.textContent='srcdoc clicked'&quot;>Srcdoc button</button>" width="300" height="80"></iframe>
<button id="go" onclick="fetch('/api/ping', { headers: { 'X-Auth-Key': 'k-secret', 'X-Trace': 'abc' } }); fetch('http://www.paypal.com/pixel', { mode: 'no-cors' }); fetch('/redir-deny', { mode: 'no-cors' })">Fire requests</button>
<script>document.getElementById('host').attachShadow({ mode: 'closed' }).innerHTML = '<iframe src="http://www.paypal.com/frame" width="300" height="150"></iframe>';</script></main>`)],
};

// Pages of the denied host, reached through the fixture server acting as the browser's HTTP proxy.
const denied = {
  '/frame': [{}, page('Denied frame', `<p>denied content</p><iframe src="http://127.0.0.1:8765/child?nested=1" width="200" height="80"></iframe>
<script>fetch('http://127.0.0.1:8765/api/ping?from=denied')</script>`)],
  '/pixel?step=2': [{ 'Content-Type': 'text/plain', 'X-Denied-Header': 'leak' }, 'px'],
  '/pixel': [{ 'Content-Type': 'text/plain', 'X-Denied-Header': 'leak' }, 'px'],
};

export function startFixtures(port = 8765) {
  const server = http.createServer((req, res) => {
    let r;
    if (/^http:\/\//.test(req.url)) { // proxied request
      const u = new URL(req.url);
      r = u.hostname === 'www.paypal.com' ? denied[u.pathname + u.search] ?? denied[u.pathname] : null;
    } else {
      r = routes[req.url] ?? routes[req.url.replace(/\?.*$/, '')];
    }
    if (!r) { res.writeHead(404); return res.end(); }
    res.writeHead(r[2] ?? 200, { 'Content-Type': 'text/html; charset=utf-8', ...r[0] });
    res.end(r[1]);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
