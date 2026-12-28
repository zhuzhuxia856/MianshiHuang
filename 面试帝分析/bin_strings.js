// usage: node bin_strings.js <file> [minLen]
const fs = require('fs');
const buf = fs.readFileSync(process.argv[2]);
const min = Number(process.argv[3] || 5);

const ascii = new Set();
let cur = [];
for (const b of buf) {
  if (b >= 0x20 && b < 0x7f) cur.push(b);
  else {
    if (cur.length >= min) ascii.add(Buffer.from(cur).toString('latin1'));
    cur = [];
  }
}
if (cur.length >= min) ascii.add(Buffer.from(cur).toString('latin1'));

const wide = new Set();
for (let i = 0; i + 1 < buf.length; i += 1) {
  let j = i;
  let s = '';
  while (j + 1 < buf.length && buf[j + 1] === 0 && buf[j] >= 0x20 && buf[j] < 0x7f) {
    s += String.fromCharCode(buf[j]);
    j += 2;
  }
  if (s.length >= min) wide.add(s);
}

console.log('# ASCII ' + ascii.size);
for (const s of [...ascii].sort()) console.log(s);
console.log('# UTF16 ' + wide.size);
for (const s of [...wide].sort()) console.log(s);
