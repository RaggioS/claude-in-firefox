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
  assert.deepEqual([combo.key, combo.code, [...combo.mods]], ['a', 'KeyA', ['Meta', 'Shift']]);
  assert.deepEqual([plus.key, [...plus.mods]], ['+', ['Shift']]);
  assert.equal(text.text, 'é');
  assert.deepEqual(CifKeys.parseKeys(['shift', 'shift']).map((k) => k.lone), [true, true]);
  assert.equal(CifKeys.parseKeys(['PageDown'])[0].key, 'PageDown');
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
