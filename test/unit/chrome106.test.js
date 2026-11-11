// Behaviour taken over from Claude in Chrome 1.0.106: key parsing and texts, URL redaction, labels, tool surface.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { TOOLS } from '../../host/tools.js';
import { projectName } from '../../host/files.js';

const load = (file, name) => vm.runInNewContext(`${fs.readFileSync(new URL(`../../extension/${file}`, import.meta.url), 'utf8')}; ${name}`, { Intl });
const CifKeys = load('keys.js', 'CifKeys');
const CifPrivacy = load('privacy.js', 'CifPrivacy');
const CifLabels = load('labels.js', 'CifLabels');

const HINT = 'Use a key name (for example Enter, Tab, Escape, ArrowDown or PageDown) or a key combination (for example ctrl+a). To enter text, use the type action.';
const err = (tokens) => { try { CifKeys.parseKeys(tokens); } catch (e) { return e.message; } return null; };

test('keys: valid tokens', () => {
  const [enter, combo, plus, text] = CifKeys.parseKeys(['Return', 'cmd+shift+a', 'shift++', 'é']);
  assert.deepEqual([enter.key, enter.code], ['Enter', 'Enter']);
  assert.deepEqual([combo.key, combo.code, [...combo.mods]], ['A', 'KeyA', ['Meta', 'Shift']]); // shift held: the capital letter
  assert.deepEqual([plus.key, [...plus.mods]], ['+', ['Shift']]);
  assert.equal(text.text, 'é');
  assert.deepEqual(CifKeys.parseKeys(['shift', 'shift']).map((k) => k.lone), [true, true]);
  assert.equal(CifKeys.parseKeys(['PageDown'])[0].key, 'PageDown');
});

test('keys: shift with a letter sends the capital, other modifiers keep the letter', () => {
  const key = (t) => CifKeys.parseKeys([t])[0].key;
  assert.equal(key('shift+a'), 'A');
  assert.equal(key('ctrl+shift+z'), 'Z');
  assert.equal(key('ctrl+a'), 'a');
  assert.equal(key('shift+tab'), 'Tab');
  assert.equal(key('shift+1'), '1');
});

test('ui.css: button text reaches 4.5:1 on its fill, light and dark', () => {
  const css = fs.readFileSync(new URL('../../extension/ui.css', import.meta.url), 'utf8');
  const rgb = (h, s, l) => { s /= 100; l /= 100; const f = (n) => { const k = (n + h / 30) % 12; return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); }; return [f(0), f(8), f(4)]; };
  const color = (v) => (v === '#fff' ? [1, 1, 1] : rgb(...v.match(/hsl\((\d+) (\d+)% (\d+)%\)/).slice(1).map(Number)));
  const lum = (c) => { const [r, g, b] = c.map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  const light = css.slice(0, css.indexOf('@media (prefers-color-scheme: dark)'));
  const dark = css.slice(css.indexOf('@media (prefers-color-scheme: dark)'), css.indexOf('* { box-sizing'));
  const get = (block, name) => block.match(new RegExp(`--${name}: ([^;]+?);`))[1];
  for (const [block, name] of [[light, 'light'], [dark, 'dark']]) {
    const on = color(get(block, 'on-fill'));
    for (const fill of ['fill', 'fill-hover', 'danger']) {
      const c = color(get(block, fill));
      assert.ok(ratio(on, c) >= 4.5, `${name} ${fill}: ${ratio(on, c).toFixed(2)}`);
    }
  }
  assert.ok(ratio(color('hsl(30 25% 98%)'), color(get(light, 'ok'))) >= 4.5);
});

test('keys: Chrome error texts', () => {
  assert.equal(err(['nope']), `Unknown key "nope". ${HINT}`);
  assert.equal(err(['ctrl+']), '"ctrl+" is incomplete. Join modifiers and one key with "+", for example ctrl+a, or shift++ for the + key.');
  assert.equal(err(['a+b']), '"a+b" has more than one key. The modifiers are shift, ctrl, alt and cmd, as in shift+tab. To press keys one after another, separate them with spaces. To enter text, use the type action.');
  assert.equal(err(['ctrl+nope']), `Unknown key "nope" in "ctrl+nope". ${HINT}`);
  assert.equal(err(['shift', 'a']), '"shift" on its own doesn\'t hold for the next key. Join them with "+", for example ctrl+a.');
  assert.equal(err(['x'.repeat(50)]), `Unknown key "${'x'.repeat(40)}…". ${HINT}`);
});

test('keys: page zoom shortcuts', () => {
  for (const k of ['cmd+=', 'ctrl+-', 'cmd+0', 'ctrl+shift++', 'meta+plus', 'ctrl+numpad0']) assert.ok(CifKeys.pageZoom(k), k);
  for (const k of ['cmd+a', 'a', '0', 'shift+=', 'ctrl+alt+-', 'ctrl+1']) assert.equal(CifKeys.pageZoom(k), null, k);
  assert.equal(CifKeys.zoomError('cmd+='), '"cmd+=" was not pressed: page zoom keyboard shortcuts are not supported. To magnify part of the page for closer inspection, use the zoom action with a region instead.');
});

test('tools: key text mentions page zoom, new parameters exist, shortcuts are gone', () => {
  const by = (n) => TOOLS.find((t) => t.name === n);
  assert.match(by('computer').inputSchema.properties.text.description, /Page zoom shortcuts \(e\.g\. "cmd\+=", "ctrl\+-", "cmd\+0"\) are not supported and will return an error/);
  assert.equal(by('get_page_text').inputSchema.properties.max_chars.type, 'number');
  assert.equal(by('navigate').inputSchema.properties.force.type, 'boolean');
  assert.equal(by('tabs_create_mcp').inputSchema.properties.url.type, 'string');
  assert.deepEqual(TOOLS.filter((t) => /shortcut/.test(t.name)), []);
});

test('privacy: userinfo and secret-looking parameters are redacted, others kept as they are', () => {
  const r = CifPrivacy.redactUrl;
  assert.equal(r('https://user:pw@example.com/a?x=1'), 'https://REDACTED@example.com/a?x=1');
  assert.equal(r('https://e.com/cb?code=abc&state=xyz&q=a%20b+c'), 'https://e.com/cb?code=REDACTED&state=xyz&q=a%20b+c');
  for (const n of ['token', 'access_token', 'id_token', 'refresh_token', 'key', 'api_key', 'apikey', 'secret', 'client_secret', 'password', 'passwd', 'pwd',
    'auth', 'sig', 'signature', 'session', 'session_id', 'sessionId', 'sid', 'otp', 'Token', 'API_KEY', 'authToken']) {
    assert.equal(r(`https://e.com/?${n}=v&other=1`), `https://e.com/?${n}=REDACTED&other=1`, n);
  }
  for (const n of ['q', 'page', 'sort', 'lang', 'postcode', 'country_code', 'utm_source', 'id', 'state']) assert.equal(r(`https://e.com/?${n}=v`), `https://e.com/?${n}=v`, n);
  assert.equal(r('https://e.com/cb#access_token=zz&token_type=bearer'), 'https://e.com/cb#access_token=REDACTED&token_type=REDACTED');
  assert.equal(r('https://e.com/#/page?code=1&tab=2'), 'https://e.com/#/page?code=REDACTED&tab=2');
  assert.equal(r('https://e.com/#section-2'), 'https://e.com/#section-2');
  assert.equal(r('https://e.com/p?token='), 'https://e.com/p?token=');
  assert.equal(r('about:blank'), 'about:blank');
  assert.equal(r(''), '');
});

test('privacy: `;` separates parameters, matrix parameters, pw and pin, URLs inside values', () => {
  const r = CifPrivacy.redactUrl;
  assert.equal(r('https://e.com/p?a=1;token=x;b=2'), 'https://e.com/p?a=1;token=REDACTED;b=2');
  assert.equal(r('https://e.com/p?a=1&sid=x;b=2'), 'https://e.com/p?a=1&sid=REDACTED;b=2');
  assert.equal(r('https://e.com/app;jsessionid=ABC123/page;lang=en?x=1'), 'https://e.com/app;jsessionid=REDACTED/page;lang=en?x=1');
  assert.equal(r('https://e.com/app;jsessionid=ABC123'), 'https://e.com/app;jsessionid=REDACTED');
  assert.equal(r('https://e.com/a;b=1'), 'https://e.com/a;b=1');
  assert.equal(r('https://jsessionid=1;x.com/'), 'https://jsessionid=1;x.com/'); // not the path
  for (const n of ['pw', 'pin', 'PIN', 'user_pin']) assert.equal(r(`https://e.com/?${n}=1234&o=1`), `https://e.com/?${n}=REDACTED&o=1`, n);
  assert.equal(r('https://e.com/?pinned=1&spin=2'), 'https://e.com/?pinned=1&spin=2');
  // A URL as a value: clean, encoded or not, one level deep
  assert.equal(r('https://e.com/login?next=https://a.com/cb?token=abc'), 'https://e.com/login?next=https://a.com/cb?token=REDACTED');
  assert.equal(r('https://e.com/login?next=https%3A%2F%2Fa.com%2Fcb%3Ftoken%3Dabc%26x%3D1'), 'https://e.com/login?next=https%3A%2F%2Fa.com%2Fcb%3Ftoken%3DREDACTED%26x%3D1');
  assert.equal(r('https://e.com/login?next=https://u:p@a.com/x'), 'https://e.com/login?next=https://REDACTED@a.com/x');
  assert.equal(r('https://e.com/login?next=https%3A%2F%2Fa.com%2Fcb%3Fq%3D1'), 'https://e.com/login?next=https%3A%2F%2Fa.com%2Fcb%3Fq%3D1'); // nothing to hide: untouched
  assert.equal(r('https://e.com/?u=https%3A%2F%2Fa.com%2F%3Fr%3Dhttps%253A%252F%252Fb.com%252F%253Ftoken%253Dz'), 'https://e.com/?u=https%3A%2F%2Fa.com%2F%3Fr%3Dhttps%253A%252F%252Fb.com%252F%253Ftoken%253Dz', 'only one level deep');
});

test('privacy: one name rule for tab lists and the network log', () => {
  for (const n of ['authorization', 'X-Amz-Credential', 'ticket', 'nonce', 'assertion', 'verifier', 'credential', 'SAMLResponse', 'csrf_token']) {
    assert.equal(CifPrivacy.secretName(n), true, n);
    assert.equal(CifPrivacy.secretName(n, true), true, n);
  }
  for (const n of ['state', 'hash', 'mac', 'author']) assert.equal(CifPrivacy.secretName(n), false, `${n} stays in tab lists`);
  for (const n of ['state', 'hash', 'mac', 'x-auth-key', 'key_id']) assert.equal(CifPrivacy.secretName(n, true), true, `${n} is hidden in the network log`);
  assert.equal(CifPrivacy.secretName('country_code', true), false);
});

test('keys: aliases of 0.2.0 still work', () => {
  assert.deepEqual(CifKeys.parseKeys(['del', 'pgup', 'pgdn', 'opt+a']).map((k) => k.key || k.text), ['Delete', 'PageUp', 'PageDown', 'a']);
});

test('labels: group title and project name', () => {
  assert.equal(CifLabels.groupTitle('zancle-stay'), 'Claude · zancle-stay');
  assert.equal(CifLabels.groupTitle(''), 'Claude');
  assert.equal(CifLabels.projectName('my\nproj\u0007x '), 'my proj x');
  assert.equal(CifLabels.projectName('x'.repeat(60)).length, 40);
  assert.equal(CifLabels.projectName(undefined), '');
});

test('host: project name is the working folder, empty for home and root', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cif-proj-'));
  const sub = path.join(dir, 'my-app');
  fs.mkdirSync(sub);
  assert.equal(projectName(sub), 'my-app');
  assert.equal(projectName(os.homedir()), '');
  assert.equal(projectName(path.parse(dir).root), '');
  fs.rmSync(dir, { recursive: true });
});
