// Checks the security hardening is really active. Read-only, no real login.
// Usage: node scripts/security/verify-hardening.mjs [--base http://localhost:3000/api/v1] [--origin http://192.168.1.126:8080]
// Uses a FAKE email for the rate-limit test, so no real account gets locked.
const arg = (n, d) => { const i = process.argv.indexOf(n); return i > -1 ? process.argv[i + 1] : d; };
const BASE = arg('--base', 'http://localhost:3000/api/v1').replace(/\/$/, '');
const GOOD_ORIGIN = arg('--origin', 'http://192.168.1.126:8080');
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`); };

// 1) security headers
try {
  const r = await fetch(`${BASE}/security-health`);
  const h = r.headers;
  check('helmet: X-Content-Type-Options = nosniff', h.get('x-content-type-options') === 'nosniff', String(h.get('x-content-type-options')));
  check('helmet: frame protection header present', !!h.get('x-frame-options') || !!h.get('content-security-policy'), String(h.get('x-frame-options')));
  check('x-powered-by is hidden', !h.get('x-powered-by'), String(h.get('x-powered-by')));
} catch (e) { check('server reachable', false, e.message); process.exit(1); }

// 2) CORS
{
  const ask = async (origin) => (await fetch(`${BASE}/security-health`, { headers: { Origin: origin } })).headers.get('access-control-allow-origin');
  const good = await ask(GOOD_ORIGIN);
  const evil = await ask('http://evil.example.com');
  check(`CORS: allowed frontend (${GOOD_ORIGIN}) accepted`, good === GOOD_ORIGIN || good === '*', String(good));
  const restricted = evil !== 'http://evil.example.com' && evil !== '*';
  check('CORS: unknown website is rejected', restricted, restricted ? 'rejected' : `still open (${evil}) - set CORS_ORIGINS in .env and restart`);
}

// 3) rate limit on /auth/login (fake email -> no real account affected)
{
  const codes = [];
  for (let i = 0; i < 25; i++) {
    const r = await fetch(`${BASE}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'nobody-rate-test@example.com', password: 'x' }) });
    codes.push(r.status);
  }
  const first429 = codes.indexOf(429);
  check('rate limit: login is blocked with 429 after ~20 tries', first429 > 0 && first429 <= 21, `first 429 at request #${first429 + 1}; codes: ${[...new Set(codes)].join(',')}`);
}

// 4) a normal protected route still answers 401 (not 500) without token
{
  const r = await fetch(`${BASE}/accounting/accounts`);
  check('protected route without token -> 401', r.status === 401, `status ${r.status}`);
}

const bad = results.filter((x) => !x).length;
console.log(`\n${bad === 0 ? 'ALL GOOD' : bad + ' check(s) failed'}.  NOTE: wait 1 minute before logging in again (the rate-limit test used the login quota of this IP).`);
