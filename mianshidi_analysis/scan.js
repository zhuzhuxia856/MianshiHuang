const fs = require('fs');

const file = process.argv[2];
const mode = process.argv[3] || 'endpoints';
const s = fs.readFileSync(file, 'utf8');

function ctx(idx, before, after) {
  return s.slice(Math.max(0, idx - before), idx + after);
}

if (mode === 'endpoints') {
  const re = /request\(\s*`([^`]+)`|request\(\s*"([^"]+)"|request\(\s*'([^']+)'/g;
  const out = new Set();
  let m;
  while ((m = re.exec(s))) {
    const p = m[1] || m[2] || m[3];
    // find method near the call
    const tail = s.slice(m.index, m.index + 260).replace(/\s+/g, ' ');
    const method = /method:\s*"([A-Z]+)"/.exec(tail);
    out.add((method ? method[1].padEnd(6) : 'GET   ') + p);
  }
  console.log([...out].sort().join('\n'));
} else if (mode === 'find') {
  const needle = process.argv[4];
  const before = Number(process.argv[5] || 800);
  const after = Number(process.argv[6] || 800);
  let i = -1;
  let n = 0;
  while ((i = s.indexOf(needle, i + 1)) !== -1) {
    n += 1;
    console.log('--- hit ' + n + ' @' + i + ' ---');
    console.log(ctx(i, before, after));
    if (n >= Number(process.argv[7] || 5)) break;
  }
  if (n === 0) console.log('not found');
} else if (mode === 'strings') {
  const re = /"([^"\\]{6,120})"/g;
  const out = new Set();
  let m;
  while ((m = re.exec(s))) out.add(m[1]);
  console.log([...out].sort().join('\n'));
}
