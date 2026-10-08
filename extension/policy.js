// Site policy: everything allowed except the user's deny-list (host-suffix match) and browser-internal pages.
// Plain script (no modules) so the background page, injected guards and node tests can all load it.
var CifPolicy = (() => {
  const STARTER_DENY_LIST = [
    '1password.com', 'bitwarden.com', 'lastpass.com', 'dashlane.com', 'keepersecurity.com', 'proton.me',
    'accounts.google.com', 'myaccount.google.com', 'login.microsoftonline.com', 'account.microsoft.com', 'appleid.apple.com',
    'paypal.com', 'intesasanpaolo.com', 'unicredit.it', 'poste.it', 'fineco.it', 'bancobpm.it', 'mps.it', 'n26.com', 'revolut.com',
  ];
  // Entries added in later versions, by deny-list revision: existing lists receive them once on upgrade.
  // Revision 2: crypto exchanges and wallets, brokers and trading platforms (Chrome blocks these categories).
  const ADDED = {
    2: [
      'coinbase.com', 'binance.com', 'kraken.com', 'crypto.com', 'bitpanda.com', 'bitstamp.net', 'kucoin.com', 'okx.com',
      'bybit.com', 'gemini.com', 'bitfinex.com', 'youngplatform.com', 'blockchain.com', 'metamask.io', 'ledger.com',
      'uniswap.org', 'opensea.io',
      'etoro.com', 'degiro.com', 'degiro.it', 'interactivebrokers.com', 'ibkr.com', 'trading212.com', 'traderepublic.com',
      'scalable.capital', 'directa.it', 'webank.it', 'xtb.com', 'plus500.com', 'ig.com', 'robinhood.com', 'schwab.com',
      'fidelity.com', 'vanguard.com',
    ],
  };
  const DENY_LIST_REV = 2;
  STARTER_DENY_LIST.push(...Object.values(ADDED).flat());
  // The stored list plus the entries of every revision newer than the one it was saved at.
  const upgrade = (list, rev = 1) => [...new Set([...list, ...Object.entries(ADDED).filter(([r]) => Number(r) > rev).flatMap(([, e]) => e)])];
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

  return { STARTER_DENY_LIST, DENY_LIST_REV, upgrade, check, normalize };
})();
