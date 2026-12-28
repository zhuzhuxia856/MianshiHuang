const fs = require('fs');
const path = require('path');

const ASAR = process.argv[2];
const OUT = process.argv[3];

const fd = fs.openSync(ASAR, 'r');
const sizeBuf = Buffer.alloc(16);
fs.readSync(fd, sizeBuf, 0, 16, 0);
const headerSize = sizeBuf.readUInt32LE(12);
const headerBuf = Buffer.alloc(headerSize);
fs.readSync(fd, headerBuf, 0, headerSize, 16);
const header = JSON.parse(headerBuf.toString('utf8').replace(/\u0000+$/, ''));
const baseOffset = 16 + headerSize;

function walk(node, prefix) {
  for (const name of Object.keys(node.files || {})) {
    const entry = node.files[name];
    const rel = prefix + name;
    if (entry.files) {
      fs.mkdirSync(path.join(OUT, rel), { recursive: true });
      walk(entry, rel + '/');
    } else {
      const target = path.join(OUT, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const buf = Buffer.alloc(entry.size);
      if (entry.size > 0) {
        fs.readSync(fd, buf, 0, entry.size, baseOffset + Number(entry.offset));
      }
      fs.writeFileSync(target, buf);
    }
  }
}

fs.mkdirSync(OUT, { recursive: true });
walk(header, '');
fs.closeSync(fd);
console.log('extracted to ' + OUT);
