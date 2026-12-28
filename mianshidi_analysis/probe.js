const fs = require('fs');
const file = process.argv[2];
const what = process.argv[3];
const s = fs.readFileSync(file, 'utf8');

function uniq(arr) {
  return [...new Set(arr)];
}

if (what === 'types') {
  const recv = uniq([...s.matchAll(/type\s*===\s*"([A-Za-z0-9_.\-]+)"/g)].map(m => m[1]));
  const literals = uniq([...s.matchAll(/type:\s*"([A-Za-z0-9_.\-]+)"/g)].map(m => m[1]));
  console.log('--- compared types (=== "x") ---');
  console.log(recv.sort().join('\n'));
  console.log('--- assigned type:"x" ---');
  console.log(literals.sort().join('\n'));
} else if (what === 'ws') {
  const idx = [...s.matchAll(/\.send\(/g)].map(m => m.index);
  for (const i of idx) {
    console.log('--- send @' + i + ' ---');
    console.log(s.slice(i, i + 900).replace(/\s+/g, ' '));
  }
} else if (what === 're') {
  const pattern = new RegExp(process.argv[4], 'g');
  const before = Number(process.argv[5] || 300);
  const after = Number(process.argv[6] || 300);
  let m;
  let n = 0;
  while ((m = pattern.exec(s))) {
    n += 1;
    console.log('--- @' + m.index + ' ---');
    console.log(s.slice(Math.max(0, m.index - before), m.index + after).replace(/\s+/g, ' '));
    if (n >= Number(process.argv[7] || 20)) break;
  }
  if (!n) console.log('no match');
}
