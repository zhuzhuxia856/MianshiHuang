const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
const filter = process.argv[3] ? new RegExp(process.argv[3]) : null;
const minLen = Number(process.argv[4] || 2);

const files = fs.readdirSync(dir, { withFileTypes: true })
  .filter(e => e.isFile() && /\.(js|cjs|mjs|json|html)$/i.test(e.name))
  .map(e => path.join(dir, e.name));

const zh = /[\u4e00-\u9fa5]/;
const out = new Map();
for (const f of files) {
  const text = fs.readFileSync(f, 'utf8');
  for (const m of text.matchAll(/[\u4e00-\u9fa5\u3000-\u303f\uff00-\uffefA-Za-z0-9_\-\.\/\s]{2,80}/g)) {
    const s = m[0].trim();
    if (!zh.test(s)) continue;
    if (s.length < minLen) continue;
    if (filter && !filter.test(s)) continue;
    const key = s;
    out.set(key, (out.get(key) || 0) + 1);
  }
}
const rows = [...out.entries()].sort((a, b) => a[0].localeCompare(b[0]));
for (const [s] of rows) console.log(s);
console.error('total unique:', rows.length);
