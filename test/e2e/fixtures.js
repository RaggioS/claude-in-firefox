// Fixture pages for the end-to-end run, served on 127.0.0.1 only.
import http from 'node:http';

const page = (title, body, head = '') => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>${head}</head>
<body style="margin:0;font:16px system-ui;background:#00c853">${body}</body></html>`;

const ARTICLE = Array.from({ length: 8 }, (_, i) => `<p>Paragraph ${i + 1} of the fixture article. ${'Lorem ipsum dolor sit amet. '.repeat(6)}</p>`).join('');

let probe = '{}'; // last report of the /probe page
let byes = 0; // /bye pages that went away (tab closed)
const routes = {
  // Reports what of Claude the page can see: overlay hosts, and the dialog wrapper (native alert has length 0,
  // the extension's wrapper 1).
  '/probe': [{}, page('Probe fixture', `<h1>Probe</h1><script>
setInterval(() => { new Image().src = '/api/probe?d=' + encodeURIComponent(JSON.stringify({
  overlays: document.querySelectorAll('[data-cif-ignore]').length, alert: alert.length })); }, 150);
</script>`)],
  '/plain': [{}, page('Plain fixture', `<script>window.pageVar = 42; console.log('early-plain');</script>
<main><h1>Fixture heading</h1><article>${ARTICLE}</article></main><div style="height:2500px"></div>`)],
  // Chrome 1.0.106 behaviour: a ref whose element disappears, a checkbox the page refuses, a page with unsaved changes.
  '/chrome106': [{}, page('Chrome 106 fixture', `<main><h1>Chrome 106</h1>
<button id="vanish">Vanishing button</button>
<label><input type="checkbox" id="stubborn" onclick="event.preventDefault()"> Stubborn box</label>
<label><input type="checkbox" id="plain"> Plain box</label>
<input id="pw" type="password" aria-label="Secret field">
<p>${'Long line of text. '.repeat(400)}</p></main>`)],
  // A password already typed into the page (a password manager would have filled it): javascript_tool refuses here.
  '/password-filled': [{}, page('Password filled fixture', '<main><h1>Login</h1><form><input type="password" aria-label="Password" value="hunter2"></form><p>Visible text</p></main>')],
  '/tiny': [{}, page('Tiny fixture', '<p>too short</p>')], // under 10 characters of text
  '/unsaved': [{}, page('Unsaved fixture', `<h1>Unsaved changes page</h1><script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = ''; });</script>`)],
  '/csp': [{ 'Content-Security-Policy': "script-src 'self'; style-src 'self'" }, page('CSP fixture', '<h1 id="t">Strict CSP</h1>')],
  '/style-csp': [{ 'Content-Security-Policy': "style-src 'self'" }, page('Style CSP fixture', '<h1>Strict style CSP</h1>')],
  '/redirect': [{ Location: 'http://127.0.0.1:8765/plain' }, '', 302],
  '/form': [{}, page('Form fixture', `<main><h1>Sign up</h1><form id="f" onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'submitted:' + this.name.value">
<label>Full name <input name="name" placeholder="Your name"></label>
<label>Country <select name="country"><option value="it">Italy</option><option value="fr">France</option></select></label>
<label><input type="checkbox" name="terms"> Accept terms</label>
<button type="submit">Create account</button></form>
<button id="log" onclick="console.error('fixture-error ' + 7); fetch('/api/ping?x=1')">Log and fetch</button>
<p id="out"></p><a href="#jumped">Jump link</a><iframe id="child" title="Child frame" src="http://localhost:8765/child" width="400" height="150"></iframe></main>`)],
  // Tells the fixture server when its tab goes away.
  '/bye': [{}, page('Bye fixture', `<h1>Bye</h1><script>addEventListener('pagehide', () => navigator.sendBeacon('/api/bye'));</script>`)],
  '/bye-login': [{}, page('Bye login fixture', `<form><label>Password <input type="password"></label></form><script>addEventListener('pagehide', () => navigator.sendBeacon('/api/bye'));</script>`)],
  '/opener': [{}, page('Opener fixture', '<a id="pop" href="/plain" target="_blank" style="display:block;padding:40px">Open in a new tab</a>')],
  // A tab of the session that opens a window of its own a second after its button is clicked, and a page that keeps changing for two seconds.
  '/opener-timer': [{}, page('Timer opener fixture', `<button id="arm" onclick="setTimeout(() => window.open('/plain'), 1000)">Open soon</button>`)],
  '/busy': [{}, page('Busy fixture', `<button id="go" onclick="let n = 0; const t = setInterval(() => { document.body.append(document.createElement('p')).textContent = 'tick ' + n; if (++n > 10) clearInterval(t); }, 200)">Keep changing</button>`)],
  '/child': [{}, page('Child', '<button id="inner" onclick="this.textContent=\'inner clicked\'">Inner button</button>')],
  '/data.json': [{ 'Content-Type': 'application/json; charset=utf-8' }, '{"items":[1,2]}'],
  '/data-utf8.json': [{ 'Content-Type': 'application/json' }, '{"city":"città","note":"naïve café"}'], // no charset: UTF-8 by definition
  '/api/ping?x=1': [{ 'Content-Type': 'application/json' }, '{"ok":true}'],
  '/api/ping': [{ 'Content-Type': 'application/json', 'Set-Cookie': 'sid=secret-cookie' }, '{"ok":true}'],
  '/redir-deny': [{ Location: 'http://www.paypal.com/pixel?step=2' }, '', 302],
  // A denied frame inside a closed shadow root, a srcdoc frame, and requests that must not be logged.
  '/deny-frames': [{}, page('Deny frames fixture', `<main><h1>Frames</h1><div id="host"></div>
<iframe id="sd" title="Srcdoc frame" srcdoc="<button onclick=&quot;this.textContent='srcdoc clicked'&quot;>Srcdoc button</button>" width="300" height="80"></iframe>
<button id="go" onclick="fetch('/api/ping?code=abc&x=1'); fetch('/api/ping', { headers: { 'X-Auth-Key': 'k-secret', 'X-Trace': 'abc' } }); fetch('http://www.paypal.com/pixel', { mode: 'no-cors' }); fetch('/redir-deny', { mode: 'no-cors' })">Fire requests</button>
<script>document.getElementById('host').attachShadow({ mode: 'closed' }).innerHTML = '<iframe src="http://www.paypal.com/frame" width="300" height="150"></iframe>';</script></main>`)],
  '/actions': [{}, page('Actions fixture', `<main><h1>Actions</h1>
<button onclick="document.getElementById('out').textContent = confirm('Delete this item?') ? 'deleted' : 'kept'">Delete item</button>
<button onclick="document.getElementById('out').textContent = 'name:' + prompt('Your name?')">Ask name</button>
<button onclick="alert('Hello from alert')">Say hello</button>
<button onclick="setTimeout(() => { const b = document.createElement('button'); b.textContent = 'Timer button'; document.querySelector('main').append(b); }, 300)">Load later</button>
<button onclick="clearInterval(setTimeout(() => {}, 300))">Cancel later</button>
<button onclick="setTimeout(() => { location.href = '/login'; }, 300)">Sign in later</button>
<script>window.nativeTimeout = setTimeout;</script>
<button onclick="fetch('/api/slow').then(() => { const b = document.createElement('button'); b.textContent = 'Loaded button'; const a = document.createElement('div'); a.setAttribute('role', 'alert'); a.textContent = 'Saved!'; document.querySelector('main').append(b, a); })">Load more</button>
<a href="/file.txt" download>Download file</a> <a href="/login">Sign in</a>
<p id="out"></p></main>`)],
  '/upload': [{}, page('Upload fixture', `<main><h1>Upload</h1><label>Attachments <input type="file" multiple onchange="document.getElementById('out').textContent = [...this.files].map((f) => f.name + ':' + f.type + ':' + f.size).join(',')"></label>
<div id="drop" style="width:300px;height:120px;border:2px dashed #333" ondragover="event.preventDefault()" ondrop="event.preventDefault(); document.getElementById('out').textContent = 'dropped:' + [...event.dataTransfer.files].map((f) => f.name + ':' + f.type).join(',')">Drop here</div>
<p id="out"></p></main>`)],
  '/alert-load': [{}, page('Alert fixture', "<h1>Alert</h1><script>alert('Welcome')</script>")],
  // The hooks go into the top document only: a dialog in a frame is one nobody answers.
  '/alert-frame': [{}, page('Frame alert fixture', '<h1>Frame</h1><iframe src="/alert-load"></iframe>')],
  // A page that takes long to arrive: slow, but never held by a dialog.
  '/slow-page': [{}, page('Slow fixture', '<h1>Slow</h1>'), 200, 7000],
  '/login': [{}, page('Login fixture', '<main><h1>Sign in</h1><form><label>Email <input type="email"></label><label>Password <input type="password"></label></form></main>')],
  '/file.txt': [{ 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="report.txt"' }, 'fixture file'],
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
    if (req.url.startsWith('/api/probe?d=')) { probe = decodeURIComponent(req.url.slice(13)); res.writeHead(204); return res.end(); }
    if (req.url === '/api/bye') { byes++; res.writeHead(204); return res.end(); }
    if (req.url === '/api/byes') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(String(byes)); }
    if (req.url === '/api/probe-last') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(probe); }
    if (/^http:\/\//.test(req.url)) { // proxied request
      const u = new URL(req.url);
      r = u.hostname === 'www.paypal.com' ? denied[u.pathname + u.search] ?? denied[u.pathname] : null;
    } else {
      r = routes[req.url] ?? routes[req.url.replace(/\?.*$/, '')];
    }
    if (!r && req.url !== '/api/slow') { res.writeHead(404); return res.end(); }
    if (req.url === '/api/slow') { setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); }, 400); return; }
    setTimeout(() => {
      res.writeHead(r[2] ?? 200, { 'Content-Type': 'text/html; charset=utf-8', ...r[0] });
      res.end(r[1]);
    }, r[3] ?? 0);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
