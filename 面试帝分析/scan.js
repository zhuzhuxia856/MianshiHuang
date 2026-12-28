// usage: node scan.js <dirOrFile> <regexSource...>   (regex applied with 'g')
const fs = require('fs');
const path = require('path');

const target = process.argv[2];
const patterns = process.argv.slice(3).map(p => new RegExp(p, 'g'));

function filesOf(p) {
  const st = fs.statSync(p);
  if (st.isFile()) return [p];
  return fs.readdirSync(p, { withFileTypes: true }).flatMap(e => {
    const full = path.join(p, e.name);
    if (e.isDirectory()) return filesOf(full);
    return [full];
  });
}

for (const file of filesOf(target)) {
  if (!/\.(js|cjs|mjs|json|html|ts|css|txt|yml|md)$/i.test(file)) continue;
  const text = fs.readFileSync(file, 'utf8');
  for (const re of patterns) {
    for (const m of text.matchAll(re)) {
      console.log(path.basename(file) + '\t' + (m[0] || '').slice(0, 400).replace(/\n/g, '\\n'));
    }
  }
}
