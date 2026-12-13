// Security audit: lists every route that has NO JwtAuthGuard (public or forgotten).
// Usage: node scripts/security/audit-routes.mjs
// Read-only: it only reads src/**/*.controller*.ts. Writes security-audit-YYYY-MM-DD.md
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = 'src';
const files = [];
(function walk(d) {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.controllers?(\.[a-z-]+)?\.ts$|controllers\.ts$/.test(n)) files.push(p);
  }
})(ROOT);

const VERBS = ['Get', 'Post', 'Put', 'Patch', 'Delete'];
const rows = [];
let guardedClass = 0, publicClass = 0;

for (const f of files) {
  const src = readFileSync(f, 'utf8');
  // split into controller classes
  const parts = src.split(/(?=@Controller\()/);
  for (const part of parts) {
    const m = part.match(/^@Controller\(\s*(?:'([^']*)'|"([^"]*)")?/);
    if (!m) continue;
    const base = m[1] ?? m[2] ?? '';
    const head = part.slice(0, part.search(/export\s+class/) + 1 || 400);
    const classGuarded = /@UseGuards\([^)]*JwtAuthGuard/.test(head);
    const classThrottled = /@Throttle|@SkipThrottle/.test(head);
    classGuarded ? guardedClass++ : publicClass++;
    const re = new RegExp(`((?:@[A-Za-z]+\\([^)]*\\)\\s*)*)@(${VERBS.join('|')})\\(\\s*(?:'([^']*)'|"([^"]*)")?\\s*\\)((?:\\s*@[A-Za-z]+\\([^)]*\\))*)`, 'g');
    let r;
    while ((r = re.exec(part))) {
      const around = r[1] + r[5];
      const guarded = classGuarded || /JwtAuthGuard/.test(around);
      const perm = /RequirePermission|SelfService|RequireMfa/.test(part.slice(Math.max(0, r.index - 400), r.index + 400));
      rows.push({ file: f.replace(/\\/g, '/'), route: `${r[2].toUpperCase()} /${base}/${r[3] ?? r[4] ?? ''}`.replace(/\/+/g, '/'), guarded, perm });
    }
  }
}

const open = rows.filter((r) => !r.guarded);
const pub = open.filter((r) => /\/public\/|\/auth\/|\/health|security-health/.test(r.route));
const suspicious = open.filter((r) => !pub.includes(r));
const noPerm = rows.filter((r) => r.guarded && !r.perm);

const out = [];
out.push(`# Security route audit (${new Date().toISOString()})`, '');
out.push(`Controllers files: ${files.length} | routes found: ${rows.length}`);
out.push(`Guarded by JwtAuthGuard: ${rows.length - open.length} | NOT guarded: ${open.length}`);
out.push(`  - expected public (/public, /auth, health): ${pub.length}`);
out.push(`  - SUSPICIOUS (no guard, not obviously public): ${suspicious.length}`, '');
out.push('## SUSPICIOUS - review each one (needs a guard, or a reason to be public: webhook/token/QR/tracking link)');
for (const r of suspicious) out.push(`- ${r.route}  (${r.file})`);
out.push('', '## Guarded but no permission decorator nearby (login required, but any logged-in user may pass)');
for (const r of noPerm) out.push(`- ${r.route}  (${r.file})`);
out.push('', '## Expected public');
for (const r of pub) out.push(`- ${r.route}`);
const name = `security-audit-${new Date().toISOString().slice(0, 10)}.md`;
writeFileSync(name, out.join('\n'));
console.log(`Routes ${rows.length} | not guarded ${open.length} | suspicious ${suspicious.length} | guarded-without-permission ${noPerm.length}`);
console.log(`Report: ${name}`);
