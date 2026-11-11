// URLs that reach the model (tab lists, navigation results) lose credentials: userinfo and the values of
// query/fragment parameters with secret-looking names become REDACTED. Other parameters stay as they are.
// Plain script (no modules) so the background page and node tests can both load it.
var CifPrivacy = (() => {
  const CODE_NOT_SECRET = new Set(['product', 'item', 'sku', 'part', 'model', 'article', 'catalog', 'category', 'course', 'event', 'plan', 'type',
    'job', 'country', 'region', 'state', 'province', 'city', 'area', 'post', 'postal', 'zip', 'dial', 'airport', 'iata', 'lang', 'language',
    'locale', 'currency', 'status', 'error', 'reason', 'result', 'response', 'return', 'exit', 'http', 'decline', 'failure', 'char', 'color', 'size']);
  // Last word of the name (key, sig, sid, ...) or a substring of the joined name (token, secret, session, ...).
  // `strict` (network log) also counts any word of the name and the words state, hash and mac, erring on redaction;
  // tab lists leave such parameters alone (state=open, ...).
  const WORDS = new Set(['code', 'key', 'auth', 'sig', 'otp', 'totp', 'pwd', 'pw', 'pin', 'pass', 'sid', 'jwt']);
  const STRICT_WORDS = new Set([...WORDS, 'state', 'hash', 'mac']);
  const PARTS = ['token', 'secret', 'passw', 'passcode', 'passphrase', 'credential', 'apikey', 'authcode', 'authkey', 'authoriz', 'oauth', 'otpcode',
    'saml', 'signature', 'session', 'sessid', 'cookie', 'csrf', 'xsrf', 'verif', 'xamz', 'xgoog', 'keypairid', 'privatekey', 'accesskey', 'oobcode',
    'ticket', 'nonce', 'assertion', 'hmac'];
  const STRICT_PARTS = [...PARTS, 'auth', 'jwt'];

  function secretName(name, strict = false) {
    let key = name;
    try { key = decodeURIComponent(name); } catch {}
    const words = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const singular = (w) => (w.endsWith('s') && WORDS.has(w.slice(0, -1)) ? w.slice(0, -1) : w);
    const last = singular(words.at(-1) ?? '');
    if (last === 'code' && CODE_NOT_SECRET.has(words.at(-2))) return false;
    if (WORDS.has(last)) return true;
    const joined = words.join('');
    if ((strict ? STRICT_PARTS : PARTS).some((p) => joined.includes(p))) return true;
    return strict && words.some((w) => STRICT_WORDS.has(singular(w)));
  }

  const isUrl = (v) => /^[a-z][a-z0-9+.-]*:\/\//i.test(v);

  // A parameter value that is itself a URL (a login redirect, `next=https://...`), encoded or not, is cleaned the
  // same way, one level deep.
  function value(v, depth) {
    if (depth) return v;
    let plain = v;
    try { plain = decodeURIComponent(v); } catch {}
    if (!isUrl(plain)) return v;
    const out = redactUrl(plain, 1);
    if (out === plain) return v;
    return plain === v ? out : encodeURIComponent(out);
  }

  // `a=1&token=x;b=2` becomes `a=1&token=REDACTED;b=2` (`&` and `;` both separate parameters)
  const params = (str, depth) => str.split(/([&;])/).map((p, n) => {
    if (n % 2) return p;
    const i = p.indexOf('=');
    if (i <= 0 || p.length <= i + 1) return p;
    return `${p.slice(0, i)}=${secretName(p.slice(0, i)) ? 'REDACTED' : value(p.slice(i + 1), depth)}`;
  }).join('');

  // Matrix parameters in the path (`/app;jsessionid=...`)
  const matrix = (path) => path.replace(/;([^/;?#=]+)=([^/;?#]*)/g, (m, name) => (secretName(name) ? `;${name}=REDACTED` : m));

  function redactUrl(url, depth = 0) {
    if (typeof url !== 'string' || !/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
    let rest = url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, '$1REDACTED@');
    const h = rest.indexOf('#');
    let hash = h >= 0 ? rest.slice(h + 1) : null;
    if (h >= 0) rest = rest.slice(0, h);
    const q = rest.indexOf('?');
    let query = q >= 0 ? rest.slice(q + 1) : null;
    if (q >= 0) rest = rest.slice(0, q);
    rest = rest.replace(/^([a-z][a-z0-9+.-]*:\/\/[^/]*)(.*)$/is, (m, auth, path) => auth + matrix(path));
    if (query != null) rest += `?${params(query, depth)}`;
    if (hash != null) {
      // #access_token=... (OAuth) or a router path #/page?token=...
      const hq = hash.indexOf('?');
      if (hq >= 0) hash = `${hash.slice(0, hq + 1)}${params(hash.slice(hq + 1), depth)}`;
      else if (hash.includes('=')) hash = params(hash, depth);
      rest += `#${hash}`;
    }
    return rest;
  }

  return { redactUrl, secretName };
})();
