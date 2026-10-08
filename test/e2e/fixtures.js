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
};

export function startFixtures(port = 8765) {
  const server = http.createServer((req, res) => {
    const r = routes[req.url];
    if (!r) { res.writeHead(404); return res.end(); }
    res.writeHead(r[2] ?? 200, { 'Content-Type': 'text/html; charset=utf-8', ...r[0] });
    res.end(r[1]);
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}
