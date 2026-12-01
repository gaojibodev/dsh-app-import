'use strict';
// DSH v4 session log as a concatenated zstd-frame container.
//
// Each frame decompresses to one or more JSONL rows; the first row of the file
// is the header, every following row is one event with a dense `seq`. The writer
// always emits checksummed frames, matching the harness.
const fs = require('node:fs');
const zlib = require('node:zlib');

const ZSTD_MAGIC = 0xfd2fb528;
const CHECKSUM_OPTIONS = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };

/**
 * Locate complete zstd frames without decompressing their blocks.
 * @param {Buffer} buffer complete artifact bytes
 * @returns {{frames: {start: number, end: number}[], tornStart?: number}}
 */
function scanFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) return { frames, tornStart: start };
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`损坏的会话日志：第 ${offset} 字节不是 zstd 帧头`);
    }
    offset += 4;
    if (offset === buffer.length) return { frames, tornStart: start };
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) throw new Error(`损坏的会话日志：第 ${offset - 1} 字节保留位非零`);

    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const headerRest = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < headerRest) return { frames, tornStart: start };
    offset += headerRest;

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) throw new Error(`损坏的会话日志：第 ${offset - 3} 字节保留块类型`);
      const payload = blockType === 0x01 ? 1 : blockSize;
      if (buffer.length - offset < payload) return { frames, tornStart: start };
      offset += payload;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return { frames };
}

/**
 * Read every complete row of a v4 session log.
 * @param {string} file path to session.v4.jsonl.zstd
 * @returns {object[]} header first, then events
 */
function readLog(file) {
  const raw = fs.readFileSync(file);
  const { frames } = scanFrames(raw);
  const rows = [];
  for (const frame of frames) {
    const text = zlib.zstdDecompressSync(raw.subarray(frame.start, frame.end)).toString('utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { /* torn tail */ }
    }
  }
  return rows;
}

/** Compress one JSON row as an independently decodable, checksummed frame. */
function encodeFrame(row) {
  return zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(row)}\n`, 'utf8'), CHECKSUM_OPTIONS);
}

/**
 * Append events to an existing log, one frame per event.
 * @param {string} file target session artifact
 * @param {object[]} events events to append, seq already assigned
 */
function appendEvents(file, events) {
  fs.appendFileSync(file, Buffer.concat(events.map(encodeFrame)));
}

/**
 * Write a brand-new log (header first, then every event).
 * @param {string} file target session artifact
 * @param {object[]} rows header and events, in file order
 */
function writeEvents(file, rows) {
  fs.mkdirSync(require('node:path').dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat(rows.map(encodeFrame)));
}

/**
 * Check that seq values are dense from 0 and that times never go backwards.
 * @param {object[]} events events in append order
 * @param {number} expectedStart seq the first event must carry
 * @returns {string[]} problems, empty when the batch is safe to write
 */
function validateBatch(events, expectedStart) {
  const problems = [];
  for (let index = 0; index < events.length; index += 1) {
    if (events[index].seq !== expectedStart + index) {
      problems.push(`seq 不连续：第 ${index} 条是 ${events[index].seq}，应为 ${expectedStart + index}`);
      break;
    }
  }
  let previous = -Infinity;
  for (const event of events) {
    if (typeof event.time === 'number' && event.time < previous) {
      problems.push(`时间倒退：seq ${event.seq}`);
      break;
    }
    if (typeof event.time === 'number') previous = event.time;
  }
  return problems;
}

module.exports = { scanFrames, readLog, appendEvents, writeEvents, validateBatch, encodeFrame };
