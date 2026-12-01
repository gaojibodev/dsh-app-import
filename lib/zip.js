'use strict';
// Minimal in-memory ZIP reader: enough for the DeepSeek App export, which uses
// plain deflate entries and no ZIP64. Nothing is extracted to disk.
const fs = require('node:fs');
const zlib = require('node:zlib');

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;

function openZip(zipPath) {
  const raw = fs.readFileSync(zipPath);

  let eocd = -1;
  for (let index = raw.length - 22; index >= 0; index -= 1) {
    if (raw.readUInt32LE(index) === EOCD) { eocd = index; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP（找不到中央目录结尾）');

  const count = raw.readUInt16LE(eocd + 10);
  let cursor = raw.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    if (raw.readUInt32LE(cursor) !== CENTRAL) break;
    const method = raw.readUInt16LE(cursor + 10);
    const compressedSize = raw.readUInt32LE(cursor + 20);
    const nameLength = raw.readUInt16LE(cursor + 28);
    const extraLength = raw.readUInt16LE(cursor + 30);
    const commentLength = raw.readUInt16LE(cursor + 32);
    const localOffset = raw.readUInt32LE(cursor + 42);
    const name = raw.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    entries.set(name, { method, compressedSize, localOffset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  return {
    path: zipPath,
    names: [...entries.keys()],
    has(name) { return entries.has(name); },
    read(name) {
      const entry = entries.get(name);
      if (!entry) throw new Error(`ZIP 中不存在: ${name}`);
      const at = entry.localOffset;
      const nameLength = raw.readUInt16LE(at + 26);
      const extraLength = raw.readUInt16LE(at + 28);
      const start = at + 30 + nameLength + extraLength;
      const data = raw.subarray(start, start + entry.compressedSize);
      return entry.method === 0 ? data : zlib.inflateRawSync(data);
    },
    close() {},
  };
}

module.exports = { openZip };
