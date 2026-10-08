// Site policy: everything allowed except the user's deny-list (host-suffix match) and browser-internal pages.
// Plain script (no modules) so the background page, injected guards and node tests can all load it.
var CifPolicy = (() => {
  const STARTER_DENY_LIST = [
    '1password.com', 'bitwarden.com', 'lastpass.com', 'dashlane.com', 'keepersecurity.com', 'proton.me',
    'accounts.google.com', 'myaccount.google.com', 'login.microsoftonline.com', 'account.microsoft.com', 'appleid.apple.com',
    'paypal.com', 'intesasanpaolo.com', 'unicredit.it', 'poste.it', 'fineco.it', 'bancobpm.it', 'mps.it', 'n26.com', 'revolut.com',
  ];
  // Browser-internal hosts Firefox protects anyway; refuse early with a clear message.
  const ALWAYS_BLOCKED_HOSTS = ['addons.mozilla.org', 'accounts.firefox.com'];
  const ALLOWED_SCHEMES = ['http:', 'https:', 'data:'];

  // Entries go through the URL parser like page hosts do: IDN to punycode, port and path dropped.
  const normalize = (entry) => {
    const e = String(entry).trim().toLowerCase().replace(/^\*\./, '').replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    if (!e) return '';
    try { return new URL('http://' + e).hostname.replace(/\.+$/, ''); } catch { return ''; }
  };
  const hostMatches = (host, entry) => host === entry || host.endsWith('.' + entry);

  // Returns null when allowed, or a human-readable reason when blocked.
  function check(url, denyList) {
    if (url === 'about:blank') return null;
    let u;
    try { u = new URL(url); } catch { return `Invalid URL: ${url}`; }
    if (!ALLOWED_SCHEMES.includes(u.protocol)) return `${u.protocol} pages cannot be automated`;
    const host = u.hostname.toLowerCase().replace(/\.+$/, ''); // 'paypal.com.' is the same host as 'paypal.com'
    if (ALWAYS_BLOCKED_HOSTS.some((e) => hostMatches(host, e))) return `${host} is a protected Firefox page`;
    const hit = (denyList || []).map(normalize).find((e) => e && hostMatches(host, e));
    return hit ? `${host} is on the deny-list (${hit}). Ask the user to do this step themselves.` : null;
  }

  return { STARTER_DENY_LIST, check, normalize };
})();
