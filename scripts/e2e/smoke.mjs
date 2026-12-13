#!/usr/bin/env node
/*
 * E2E phase 1 - read-only smoke test of every GET route.
 * Writes NOTHING to the database (GET only).
 *
 * Run from the project root:
 *   node scripts/e2e/smoke.mjs
 *   node scripts/e2e/smoke.mjs --base http://localhost:3000/api/v1
 *
 * Needs Node 18+. The email and password are typed in the terminal;
 * the password is never printed or saved.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

let BASE = argOf('base', process.env.E2E_BASE ?? '').replace(/\/+$/, '');
const SRC = argOf('src', 'src');
const CONCURRENCY = Number(argOf('concurrency', '4'));
const TIMEOUT_MS = Number(argOf('timeout', '30000'));
const SLOW_MS = 3000;

/* ---------- terminal prompts ---------- */

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: Boolean(process.stdin.isTTY),
});
const lines$ = rl[Symbol.asyncIterator]();
let muted = false;

/* while muted (password) typed characters are not echoed */
const realWrite = rl._writeToOutput?.bind(rl);

if (realWrite) {
  rl._writeToOutput = (text) => {
    if (!muted) realWrite(text);
  };
}

async function ask(question, hidden = false) {
  process.stdout.write(question);
  muted = hidden;

  const { value } = await lines$.next();

  muted = false;
  if (hidden) process.stdout.write('\n');

  return String(value ?? '').trim();
}

/* ---------- route discovery from the source code ---------- */

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);

    if (st.isDirectory()) {
      if (name === 'node_modules' || name === 'dist') continue;
      walk(full, out);
    } else if (/\.ts$/.test(name) && !/\.spec\.ts$/.test(name)) {
      out.push(full);
    }
  }

  return out;
}

const strArg = /\(\s*(?:\{[^}]*\}\s*,\s*)?['"`]([^'"`]*)['"`]/;

function discoverGetRoutes() {
  const routes = [];

  for (const file of walk(SRC)) {
    const text = readFileSync(file, 'utf8');

    if (!text.includes('@Controller')) continue;

    const parts = text.split(/(?=@Controller\()/);

    for (const part of parts.slice(1)) {
      const head = part.slice(0, part.indexOf('\n') > 0 ? part.indexOf('\n') : 200);
      const prefix = (head.match(strArg) ?? [, ''])[1];
      const re = /@Get\(([^)]*)\)/g;
      let m;

      while ((m = re.exec(part))) {
        const sub = (m[1].match(/['"`]([^'"`]*)['"`]/) ?? [, ''])[1];
        const path = `/${[prefix, sub]
          .join('/')
          .split('/')
          .filter(Boolean)
          .join('/')}`;

        routes.push({ path, file: relative('.', file).replace(/\\/g, '/') });
      }
    }
  }

  const seen = new Set();

  return routes.filter((r) => {
    if (seen.has(r.path)) return false;
    seen.add(r.path);
    return true;
  });
}

/* ---------- http ---------- */

async function http(method, path, { token, body } = {}) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);

  try {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;

    try {
      json = JSON.parse(text);
    } catch {
      /* not json (file / csv / pdf) */
    }

    return {
      status: res.status,
      ms: Date.now() - started,
      json,
      text: text.slice(0, 300),
      type: res.headers.get('content-type') ?? '',
    };
  } catch (err) {
    return {
      status: 0,
      ms: Date.now() - started,
      json: null,
      text: String(err?.name === 'AbortError' ? 'TIMEOUT' : err?.message ?? err),
      type: '',
    };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- main ---------- */

async function main() {
  if (!BASE) {
    BASE = (await ask('Base URL (e.g. http://192.168.1.126:8080/api/v1): '))
      .replace(/\/+$/, '');
  }

  const call = http;

  const email = await ask('Email: ');
  const password = await ask('Password: ', true);
  const login = await call('POST', '/auth/login', { body: { email, password } });

  if (login.status !== 200) {
    console.error(`Login failed: HTTP ${login.status} ${login.text}`);
    process.exit(1);
  }

  let session = login.json;

  /* the account has MFA: a 6-digit code is sent by email */
  if (session?.mfa_required && session?.challenge_token) {
    console.log(`MFA required (${session.method ?? 'email'}). A code was sent to ${session.destination ?? 'your email'}.`);

    const code = await ask('MFA code (6 digits): ');
    const verified = await call('POST', '/security/mfa/verify', {
      token: session.challenge_token,
      body: { code },
    });

    if (verified.status !== 200) {
      console.error(`MFA failed: HTTP ${verified.status} ${verified.text}`);
      process.exit(1);
    }

    session = verified.json;
  }

  const token =
    session?.access_token ?? session?.tokens?.access_token ?? null;

  if (!token) {
    console.error(
      'Login did not return an access token (MFA required?). Keys: ' +
        Object.keys(session ?? {}).join(', '),
    );
    process.exit(1);
  }

  console.log('Login OK. Discovering routes...');

  const routes = discoverGetRoutes();
  const withParams = routes.filter((r) => r.path.includes(':'));
  const direct = routes.filter((r) => !r.path.includes(':'));

  console.log(
    `${routes.length} GET routes found: ${direct.length} testable, ` +
      `${withParams.length} with ids (filled automatically).`,
  );

  const results = [];

  /* ---- values used to satisfy required params ---- */
  const today = new Date().toISOString().slice(0, 10);
  const monthStart = `${today.slice(0, 8)}01`;
  const FIXED = {
    from: monthStart, to: today, date_from: monthStart, date_to: today,
    date: today, as_of: today, period: today.slice(0, 7), month: today.slice(0, 7),
    year: today.slice(0, 4), fiscal_year: today.slice(0, 4),
    country_code: 'JO', from_currency_code: 'USD', scope: 'menu_item',
    group: 'status', channel: 'dine_in', source_type: 'pos_invoice',
    entity_type: 'menu_item', q: 'a', barcode: '1', phone: '0790000000',
    code: 'JO', docType: 'sal_quote', key: 'items', partyType: 'supplier',
    latitude: '31.95', longitude: '35.91', lat: '31.95', lng: '35.91',
    module_code: 'POS', form: 'JO_SALES_TAX',
  };
  /* name (without _id) -> list endpoint whose first row gives an id */
  const SOURCES = {
    branch: '/organization/branches', book_branch: '/organization/branches',
    warehouse: '/inventory/warehouses', source_warehouse: '/inventory/warehouses',
    target_warehouse: '/inventory/warehouses', item: '/inventory/items',
    supplier: '/purchasing/suppliers', customer: '/customers',
    driver: '/delivery/drivers', provider: '/delivery/providers',
    recipe: '/recipes', user: '/security/users', employee: '/hr/employees',
    menu_item: '/menu/items', account: '/accounting/accounts',
    order: '/pos/orders', terminal: '/pos/terminals', period: '/organization/accounting-periods',
    cash_session: '/work-periods/cash-sessions', uom: '/units-of-measure',
  };
  const idCache = new Map();
  const norm = (n) =>
    n.replace(/Id$/, '').replace(/_id$/, '').replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
  const firstId = (json) => {
    const first = Array.isArray(json) ? json[0] : json?.items?.[0] ?? json?.data?.[0];
    return first?.id ?? null;
  };

  async function idFor(name) {
    const key = norm(name);
    const src = SOURCES[key];

    if (!src) return null;
    if (idCache.has(key)) return idCache.get(key);

    const r = await call('GET', src, { token });
    const id = r.status === 200 ? firstId(r.json) : null;

    idCache.set(key, id);
    return id;
  }

  async function valueFor(name) {
    if (FIXED[name] !== undefined) return FIXED[name];
    if (name.endsWith('_id') || name.endsWith('Id')) return idFor(name);
    if (name === 'id') return null;
    return null;
  }

  /* GET with automatic query fill from validation errors (max 4 tries) */
  async function probe(route, path) {
    const query = {};
    let res;

    for (let attempt = 0; attempt < 4; attempt++) {
      const qs = new URLSearchParams(query).toString();

      res = await call('GET', qs ? `${path}?${qs}` : path, { token });

      if (res.status !== 400 && res.status !== 422) break;

      const fields = (res.json?.errors ?? []).map((e) => e.field).filter(Boolean);
      const extra = res.json?.filter ? [res.json.filter] : [];
      let added = false;

      for (const f of [...fields, ...extra]) {
        if (query[f] !== undefined) continue;

        const v = await valueFor(f);

        if (v) {
          query[f] = v;
          added = true;
        }
      }

      if (!added) break;
    }

    return { ...res, query };
  }

  let index = 0;

  async function worker() {
    while (index < direct.length) {
      const route = direct[index++];
      const res = await probe(route, route.path);

      results.push({ ...route, ...res });

      if (res.status >= 500 || res.status === 0) {
        console.log(`FAIL ${res.status} ${route.path} ${res.text.slice(0, 100)}`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  /* second pass: routes with :params */
  const skipped = [];
  let pidx = 0;

  async function paramWorker() {
    while (pidx < withParams.length) {
      const route = withParams[pidx++];
      let filled = route.path;
      let failed = false;

      for (const name of [...route.path.matchAll(/:([A-Za-z_]+)/g)].map((m) => m[1])) {
        let v = FIXED[name] ?? null;

        if (!v && name !== 'id') v = await idFor(name);

        if (!v && name === 'id') {
          const cut = route.path.indexOf('/:');
          const parent = results.find((r) => r.path === route.path.slice(0, cut));

          v = parent ? firstId(parent.json) : null;
        }

        if (!v) {
          failed = true;
          break;
        }

        filled = filled.replace(`:${name}`, v);
      }

      if (failed) {
        skipped.push(route);
        continue;
      }

      const res = await probe(route, filled);

      results.push({ ...route, ...res, path: route.path });

      if (res.status >= 500 || res.status === 0) {
        console.log(`FAIL ${res.status} ${filled} ${res.text.slice(0, 100)}`);
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, paramWorker));

  const group = (f) => results.filter(f);
  const ok = group((r) => r.status >= 200 && r.status < 300);
  const fail = group((r) => r.status >= 500 || r.status === 0);
  const forbidden = group((r) => r.status === 401 || r.status === 403);
  const needInput = group((r) => [400, 404, 409, 422].includes(r.status));
  const slow = group((r) => r.ms > SLOW_MS && r.status < 500);

  const lines = [];
  const out = (s = '') => lines.push(s);

  out(`# E2E phase 1 - GET smoke (${new Date().toISOString()})`);
  out();
  out(`Base: ${BASE}`);
  out(`Routes: ${routes.length} | tested: ${results.length} | skipped (no id/value found): ${skipped.length}`);
  out(`OK 2xx: ${ok.length} | FAIL 5xx/timeout: ${fail.length} | 401/403: ${forbidden.length} | 400/404/409/422: ${needInput.length} | slow (> ${SLOW_MS}ms): ${slow.length}`);
  out();
  out('## FAIL (500 or no answer)');
  for (const r of fail) out(`- ${r.status} ${r.path}${r.query && Object.keys(r.query).length ? '?' + new URLSearchParams(r.query) : ''} (${r.file}) :: ${r.text.replace(/\s+/g, ' ')}`);
  out();
  out('## 401/403 (permission - check the owner should have it)');
  for (const r of forbidden) out(`- ${r.status} ${r.path} :: ${r.text.replace(/\s+/g, ' ').slice(0, 120)}`);
  out();
  out('## 400/404/409/422 (probably needs query params)');
  for (const r of needInput) out(`- ${r.status} ${r.path} :: ${r.text.replace(/\s+/g, ' ').slice(0, 120)}`);
  out();
  out('## Slow');
  for (const r of slow) out(`- ${r.ms}ms ${r.path}`);
  out();
  out('## Skipped (no id/value found - list was empty or no source)');
  for (const r of skipped) out(`- ${r.path}`);

  const file = `e2e-report-smoke-${new Date().toISOString().slice(0, 10)}.md`;

  writeFileSync(file, lines.join('\n'), 'utf8');
  console.log(`\nDone. OK ${ok.length} | FAIL ${fail.length} | 403 ${forbidden.length} | needs-input ${needInput.length} | slow ${slow.length}`);
  console.log(`Report: ${file}`);
}

main().then(() => rl.close()).catch((e) => {
  console.error(e);
  process.exit(1);
});
