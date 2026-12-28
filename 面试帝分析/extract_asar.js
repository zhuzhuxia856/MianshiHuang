// Minimal asar extractor: node extract_asar.js <archive.asar> <outDir>
const fs = require('fs');
const path = require('path');

const asarPath = process.argv[2];
const outDir = process.argv[3];
if (!asarPath || !outDir) {
  console.error('usage: node extract_asar.js <archive.asar> <outDir>');
  process.exit(1);
}

const fd = fs.openSync(asarPath, 'r');
const stat = fs.fstatSync(fd);
const probe = Buffer.alloc(Math.min(1024 * 1024, stat.size));
fs.readSync(fd, probe, 0, probe.length, 0);
const start = probe.indexOf('{"files":');
if (start < 0) throw new Error('asar header JSON not found');

// brace-match the JSON object, respecting strings/escapes
let depth = 0;
let inStr = false;
let esc = false;
let end = -1;
for (let i = start; i < probe.length; i++) {
  const c = probe[i];
  if (inStr) {
    if (esc) esc = false;
    else if (c === 0x5c) esc = true;
    else if (c === 0x22) inStr = false;
    continue;
  }
  if (c === 0x22) inStr = true;
  else if (c === 0x7b) depth++;
  else if (c === 0x7d) {
    depth--;
    if (depth === 0) { end = i; break; }
  }
}
if (end < 0) throw new Error('asar header JSON truncated');
const header = JSON.parse(probe.slice(start, end + 1).toString('utf8'));
// asar data section starts right after the header pickle: 8 + UInt32LE@4
const baseOffset = probe.readUInt32LE(0) === 4 ? 8 + probe.readUInt32LE(4) : start;

let files = 0;
let bytes = 0;

function walk(node, rel) {
  for (const [name, entry] of Object.entries(node.files || {})) {
    const relPath = rel ? rel + '/' + name : name;
    if (entry.files) {
      walk(entry, relPath);
    } else {
      const dest = path.join(outDir, relPath);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (entry.unpacked && entry.offset === undefined) {
        const src = path.join(asarPath + '.unpacked', relPath);
        if (fs.existsSync(src)) fs.copyFileSync(src, dest);
        else fs.writeFileSync(dest, '<<UNPACKED MISSING: ' + src + '>>');
        continue;
      }
      const buf = Buffer.alloc(entry.size);
      if (entry.size > 0) {
        fs.readSync(fd, buf, 0, entry.size, baseOffset + Number(entry.offset));
      }
      fs.writeFileSync(dest, buf);
      files++;
      bytes += entry.size;
    }
  }
}

fs.mkdirSync(outDir, { recursive: true });
walk(header, '');
fs.closeSync(fd);
console.log('extracted files:', files, 'bytes:', bytes);
