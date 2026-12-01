'use strict';
// Turn builders. Both builders continue an existing log: seq, turn and time all
// start after the current tail, which is what keeps a multi-conversation import
// into one session valid (two batches must never share a seq).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { userText, assistantText, userImageFiles, imageBlockFor } = require('./export');
const { renderDigest } = require('./digest');

const uuid = () => crypto.randomUUID();

/**
 * Next seq / turn / time after the existing events of a session.
 * @param {object[]} targetEvents rows already in the log
 * @returns {{seq: number, turn: number, time: number}}
 */
function baseState(targetEvents) {
  const seqs = targetEvents.filter((event) => typeof event.seq === 'number').map((event) => event.seq);
  const turns = targetEvents.filter((event) => event.type === 'turn/start').map((event) => event.data.turn);
  const times = targetEvents.filter((event) => typeof event.time === 'number').map((event) => event.time);
  return {
    seq: seqs.length > 0 ? Math.max(...seqs) + 1 : 0,
    turn: turns.length > 0 ? Math.max(...turns) : 0,
    time: times.length > 0 ? Math.max(...times) : 0,
  };
}

/**
 * One turn per question, carrying the reply and any uploaded images.
 * @param {{targetEvents: object[], chain: object[], startIndex: number, images: object}} options
 * @returns {object[]} events with seq assigned
 */
function buildFullEvents({ targetEvents, chain, startIndex, images }) {
  const state = baseState(targetEvents);
  const at = (value) => {
    state.time = Math.max(state.time + 1, Number.isFinite(value) ? value : state.time + 1);
    return state.time;
  };
  const out = [];

  for (let index = startIndex; index < chain.length; index += 1) {
    const user = chain[index];
    if (user.role !== 'USER') continue;
    const reply = chain[index + 1]?.role === 'ASSISTANT' ? chain[++index] : undefined;
    if (reply?.status === 'CONTENT_FILTER') continue;

    const turn = ++state.turn;
    const step = 1;
    out.push({ type: 'turn/start', seq: state.seq++, time: at(Date.parse(user.inserted_at)), data: { turn } });
    out.push({ type: 'step/start', seq: state.seq++, time: state.time, data: { turn, step } });

    const blocks = userImageFiles(user)
      .map((file) => imageBlockFor(file, images.source, images))
      .filter(Boolean);
    const text = userText(user);
    if (text.trim().length > 0 || blocks.length === 0) blocks.push({ type: 'text', text });
    out.push({
      type: 'user/message',
      seq: state.seq++,
      time: state.time,
      surfaceOp: 'append',
      data: { id: uuid(), role: 'user', content: blocks, source: { kind: 'user' } },
    });

    const answer = reply ? assistantText(reply) : '';
    if (answer.length > 0) {
      out.push({
        type: 'assistant/message',
        seq: state.seq++,
        time: at(Date.parse(reply.inserted_at)),
        surfaceOp: 'append',
        data: {
          turn,
          step,
          message: {
            id: uuid(),
            role: 'assistant',
            content: [{ type: 'text', text: answer }],
            source: { kind: 'model', provider: 'deepseek-chat-export', model: 'deepseek-chat-export' },
          },
          stream: [],
        },
      });
    }
    out.push({ type: 'step/end', seq: state.seq++, time: state.time, data: { turn, step } });
    out.push({
      type: 'turn/end',
      seq: state.seq++,
      time: state.time,
      data: {
        turn,
        reason: answer.length > 0
          ? { kind: 'completed' }
          : { kind: 'error', error: { code: 'DEEPSEEK_EXPORT_NO_REPLY', message: 'The export contains no reply to this message.' } },
      },
    });
  }
  return out;
}

/**
 * One single turn carrying a mechanical digest of the whole conversation.
 *
 * The text comes from digest-core — the same renderer `/digest` uses — and is
 * wrapped in the `<compacted-summary>` envelope of a compaction checkpoint, so a
 * later `/digest` carries it forward instead of quoting it as user speech.
 *
 * @param {{targetEvents: object[], chain: object[], title: string, startIndex: number,
 *          digestCore: object, digestFile: string|null}} options
 * @returns {{events: object[], digest: string, turns: number, chars: number}}
 */
function buildDigestEvents({ targetEvents, chain, title, startIndex, digestCore, digestFile }) {
  const state = baseState(targetEvents);
  const sections = digestCore.buildSectionsFromApp(chain, startIndex, digestCore.resolveConfig({}));
  const digest = renderDigest(sections, digestCore, {
    stamp: digestCore.stampText(),
    note: sections.range ? `覆盖 ${sections.range}` : null,
    includeToolsPaths: true,
  });

  if (digestFile) {
    fs.mkdirSync(path.dirname(digestFile), { recursive: true });
    fs.writeFileSync(digestFile, digest, 'utf8');
  }

  const turn = ++state.turn;
  const step = 1;
  const now = Date.now();
  const prompt = `【App 会话导入 · ${title} · ${sections.turns} 轮 · 机械摘要】\n\n<compacted-summary>\n${digest}\n</compacted-summary>`;
  const events = [
    { type: 'turn/start', seq: state.seq++, time: now, data: { turn } },
    { type: 'step/start', seq: state.seq++, time: now, data: { turn, step } },
    {
      type: 'user/message',
      seq: state.seq++,
      time: now,
      surfaceOp: 'append',
      data: { id: uuid(), role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: 'user' } },
    },
    {
      type: 'assistant/message',
      seq: state.seq++,
      time: now + 1,
      surfaceOp: 'append',
      data: {
        turn,
        step,
        message: {
          id: uuid(),
          role: 'assistant',
          content: [{ type: 'text', text: `已导入「${title}」的机械摘要（${sections.turns} 轮）。` }],
          source: { kind: 'model', provider: 'deepseek-chat-export', model: 'deepseek-chat-export' },
        },
        stream: [],
      },
    },
    { type: 'step/end', seq: state.seq++, time: now + 1, data: { turn, step } },
    { type: 'turn/end', seq: state.seq++, time: now + 1, data: { turn, reason: { kind: 'completed' } } },
  ];
  return { events, digest, turns: sections.turns, chars: digest.length };
}

module.exports = { baseState, buildFullEvents, buildDigestEvents };
