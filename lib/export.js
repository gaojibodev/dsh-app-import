'use strict';
// DeepSeek App export model: the conversation is a message tree, and the part
// worth importing is the chain from the current head back to the root.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function headIdOf(session) {
  if (session.current_message_id !== undefined && session.current_message_id !== null) return session.current_message_id;
  const messages = session.messages ?? [];
  return messages.length > 0 ? messages[messages.length - 1].id : undefined;
}

function branchOf(session) {
  const byId = new Map((session.messages ?? []).map((message) => [message.id, message]));
  const chain = [];
  let cursor = headIdOf(session);
  const guard = new Set();
  while (cursor !== null && cursor !== undefined && byId.has(cursor) && !guard.has(cursor)) {
    guard.add(cursor);
    chain.push(byId.get(cursor));
    cursor = byId.get(cursor).parent_id;
  }
  return chain.reverse();
}

function userText(message) {
  return (message.fragments ?? []).filter((fragment) => fragment.type === 'REQUEST').map((fragment) => fragment.content).join('\n');
}

function assistantText(message) {
  return (message.fragments ?? []).filter((fragment) => fragment.type === 'RESPONSE').map((fragment) => fragment.content).join('\n').trim();
}

function userImageFiles(message) {
  const files = [];
  for (const fragment of message.fragments ?? []) {
    if (fragment.type !== 'FILE') continue;
    for (const file of fragment.files ?? []) if (file.is_image && file.export_path) files.push(file);
  }
  return files;
}

function leafName(file) {
  const raw = String(file.file_name ?? 'image');
  const leaf = raw.slice(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1)
    .replace(/[\u0000-\u001f\u007f]/gu, '').trim();
  return leaf.length === 0 ? 'image' : leaf;
}

/** Read pixel dimensions and media type from PNG / JPEG / WebP headers. */
function imageSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 30) return null;

  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), mediaType: 'image/png' };
  }

  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let at = 2;
    while (at + 9 < buffer.length) {
      if (buffer[at] !== 0xff) { at += 1; continue; }
      const marker = buffer[at + 1];
      const length = buffer.readUInt16BE(at + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buffer.readUInt16BE(at + 5), width: buffer.readUInt16BE(at + 7), mediaType: 'image/jpeg' };
      }
      at += 2 + length;
    }
    return null;
  }

  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buffer.toString('ascii', 12, 16);
    if (chunk === 'VP8X') {
      return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1, mediaType: 'image/webp' };
    }
    if (chunk === 'VP8L') {
      const bits = buffer.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, mediaType: 'image/webp' };
    }
    if (chunk === 'VP8 ') {
      return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff, mediaType: 'image/webp' };
    }
    return null;
  }

  return null;
}

/**
 * Ingest one exported image into the harness attachment store and return the
 * content block that references it.
 *
 * Attachments are content-addressed: the bytes live at objects/<sha[:2]>/<sha>
 * and the block points at `sha256:<sha>`. Referencing a file without storing
 * its bytes would leave an unopenable image, so images are written here rather
 * than recorded as plain file blocks.
 *
 * @param {object} file export FILE entry
 * @param {object} source open ZIP
 * @param {{objectsRoot: string, apply: boolean, stats: object}} options
 * @returns {object|null} image block, or null when the bytes are unusable
 */
function imageBlockFor(file, source, options) {
  const { objectsRoot, apply, stats } = options;
  if (!file?.export_path || !source.has(file.export_path)) { stats.skipped += 1; return null; }

  let buffer;
  try { buffer = source.read(file.export_path); } catch { stats.skipped += 1; return null; }
  const size = imageSize(buffer);
  if (!size) { stats.skipped += 1; return null; }

  const sha = crypto.createHash('sha256').update(buffer).digest('hex');
  const target = path.join(objectsRoot, sha.slice(0, 2), sha);
  if (fs.existsSync(target)) {
    stats.reused += 1;
  } else if (apply) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, buffer);
    stats.written += 1;
  } else {
    stats.pending += 1;
  }

  return {
    type: 'image',
    attachment: {
      attachmentId: `sha256:${sha}`,
      mediaType: size.mediaType,
      width: size.width,
      height: size.height,
      bytes: buffer.length,
      name: leafName(file),
    },
  };
}

module.exports = { headIdOf, branchOf, userText, assistantText, userImageFiles, imageBlockFor, imageSize };
