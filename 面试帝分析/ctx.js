// usage: node ctx.js <file> <regexSource> [before] [after] [maxMatches]
const fs = require('fs');
const file = process.argv[2];
const re = new RegExp(process.argv[3], 'g');
const before = Number(process.argv[4] || 200);
const after = Number(process.argv[5] || 2000);
const max = Number(process.argv[6] || 5);
const text = fs.readFileSync(file, 'utf8');
let n = 0;
for (const m of text.matchAll(re)) {
  if (n++ >= max) break;
  const s = Math.max(0, m.index - before);
  const e = Math.min(text.length, m.index + m[0].length + after);
  console.log('--- match @' + m.index + ' ---');
  console.log(text.slice(s, e).replace(/\n/g, '\\n'));
}
if (n === 0) console.log('(no match)');
