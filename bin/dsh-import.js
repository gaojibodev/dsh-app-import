#!/usr/bin/env node
'use strict';
/**
 * Import DeepSeek App conversations into DeepSeek Harness sessions.
 *
 *   dsh-import [--zip <file>] [--config <file>] [--apply]
 *
 * Steps, all in the console:
 *   1. list every conversation in the export and which ones are already mapped
 *   2. pick one or more by number
 *   3. for each: pick the target DSH session (or create a new one)
 *   4. for each: full import (text + tool markers + images) or a mechanical digest
 *
 * Without --apply it only prints the plan. --apply rewrites session logs, so
 * DSH must be fully closed: the app keeps the live session file open.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const { loadConfig, describeConfig, argValue } = require('../lib/config');
const { openZip } = require('../lib/zip');
const { readLog, appendEvents, writeEvents, validateBatch } = require('../lib/session-log');
const { branchOf, headIdOf } = require('../lib/export');
const { buildFullEvents, buildDigestEvents } = require('../lib/events');
const { loadDigestCore } = require('../lib/digest');
const { listWorkspaceSessions, findSessionFile } = require('../lib/sessions');

const uuid = () => crypto.randomUUID();
const apply = process.argv.includes('--apply');

// ---------------------------------------------------------------- input

let rl = null;
let pipedAnswers = null;
let pipedIndex = 0;

// When stdin is piped (scripts, tests) readline only serves the first answer,
// so the whole input is captured up front and answers are served in order.
if (!process.stdin.isTTY) {
  try {
    pipedAnswers = fs.readFileSync(0, 'utf8').split(/\r?\n/);
  } catch { pipedAnswers = []; }
}

function getRl() {
  if (!rl) rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return rl;
}

function ask(question) {
  if (pipedAnswers) {
    const answer = (pipedAnswers[pipedIndex++] ?? '').trim();
    process.stdout.write(`${question}${answer}\n`);
    return Promise.resolve(answer);
  }
  return new Promise((resolve) => getRl().question(question, (value) => resolve(value.trim())));
}

function closeRl() {
  if (rl) { rl.close(); rl = null; }
}

function parseSelection(input, max) {
  const picked = new Set();
  for (const part of input.split(',')) {
    const token = part.trim();
    if (!token) continue;
    const range = token.match(/^(\d+)\s*-\s*(\d+)$/);
    if (range) {
      const [from, to] = [Number(range[1]), Number(range[2])].sort((a, b) => a - b);
      for (let index = from; index <= to; index += 1) if (index >= 1 && index <= max) picked.add(index);
      continue;
    }
    const value = Number(token);
    if (Number.isInteger(value) && value >= 1 && value <= max) picked.add(value);
  }
  return [...picked].sort((a, b) => a - b);
}

// ---------------------------------------------------------------- sources

function zipCandidates(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => /^deepseek_data-.*\.zip$/i.test(name))
    .map((name) => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
    .map(({ name }) => path.join(dir, name));
}

function archiveZip(zipPath, archiveDir) {
  fs.mkdirSync(archiveDir, { recursive: true });
  const base = path.basename(zipPath);
  let destination = path.join(archiveDir, base);
  if (fs.existsSync(destination)) {
    destination = path.join(archiveDir, `${base.replace(/\.zip$/i, '')}-${Date.now()}.zip`);
  }
  fs.renameSync(zipPath, destination);
  return destination;
}

function readIndex(source) {
  if (!source.has('chat_session_index.json')) return [];
  const parsed = JSON.parse(source.read('chat_session_index.json').toString('utf8'));
  if (Array.isArray(parsed)) return parsed;
  return parsed.sessions ?? parsed.chat_sessions ?? parsed.items ?? [];
}

function loadMap(file) {
  if (!fs.existsSync(file)) return { mapping: [], lastImport: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    parsed.mapping ??= [];
    return parsed;
  } catch {
    return { mapping: [], lastImport: null };
  }
}

// ---------------------------------------------------------------- main

async function main() {
  const config = loadConfig(process.argv);

  if (process.argv.includes('--print-config')) {
    console.log(describeConfig(config));
    return;
  }

  const digestCore = loadDigestCore(config.digestCore);
  const explicitZip = argValue(process.argv, '--zip');
  const zipPath = explicitZip ?? (() => {
    const list = zipCandidates(config.zipDir);
    return list.length > 0 ? list[0] : null;
  })();

  if (!zipPath) {
    console.log('没有待导入的 ZIP。');
    console.log('把官网导出的 deepseek_data-*.zip 放进下面这个文件夹后再运行：');
    console.log(`  ${config.zipDir}`);
    return;
  }
  if (!fs.existsSync(zipPath)) throw new Error(`ZIP 不存在：${zipPath}`);

  const source = openZip(zipPath);
  const index = readIndex(source);
  if (index.length === 0) throw new Error('这个 ZIP 里没有 chat_session_index.json，不像是官网导出的会话包');

  const map = loadMap(config.mapFile);
  const knownByChat = new Map(map.mapping.map((entry) => [entry.chatSessionId, entry]));

  const conversations = [];
  for (const entry of index) {
    const name = `chat_sessions/${entry.id}.json`;
    if (!source.has(name)) continue;
    const session = JSON.parse(source.read(name).toString('utf8'));
    const chain = branchOf(session);
    conversations.push({
      id: entry.id,
      title: entry.title ?? entry.id,
      users: chain.filter((message) => message.role === 'USER').length,
      chain,
      known: knownByChat.get(entry.id),
    });
  }

  console.log(`\n数据源: ${path.basename(zipPath)}`);
  console.log(`配置: ${config.configFile ?? '(默认值)'}`);
  console.log(`摘要渲染: ${digestCore.core ? 'digest-core 已加载' : `不可用（${digestCore.error}）`}`);
  console.log(`\n共 ${conversations.length} 个 App 会话：\n`);
  conversations.forEach((conversation, index) => {
    const state = conversation.known
      ? `已映射 → ${conversation.known.target}${conversation.known.baselineAt ? `（上次 ${String(conversation.known.baselineAt).slice(0, 10)}）` : ''}`
      : '未映射';
    console.log(`  ${String(index + 1).padStart(2)}. ${conversation.title}  (${conversation.users} 问)  [${state}]`);
  });

  const selection = await ask('\n选择要导入的会话（如 1,3 或 2-4，回车取消）: ');
  const picked = parseSelection(selection, conversations.length);
  if (picked.length === 0) { console.log('未选择，退出。'); return; }

  const sessions = listWorkspaceSessions(config);
  if (sessions.length === 0) throw new Error(`工作区「${config.workspacePath}」下没有可追加的会话，检查 sessionsRoot / workspaceRegistry`);
  console.log('\n可追加到的 DSH 会话：\n');
  sessions.forEach((session, index) => {
    console.log(`  ${String(index + 1).padStart(2)}. ${session.title}  (${session.turns} 轮, ≈${(session.tokens / 1000).toFixed(0)}k tokens)`);
  });
  console.log('   n. 新建会话');
  console.log('   s. 只导出摘要文件，不进会话');

  const plans = [];
  for (const index of picked) {
    const conversation = conversations[index - 1];
    const inZip = /^(.*)\.zip$/i.exec(path.basename(zipPath));
    const stamp = inZip ? inZip[1].replace('deepseek_data-', '') : 'export';
    const safeTitle = conversation.title.replace(/[\\/:*?"<>|]/g, '_');

    console.log(`\n「${conversation.title}」`);
    if (conversation.known) console.log(`  已映射到「${conversation.known.target}」`);
    const targetAnswer = await ask('  追加到哪个会话（编号 / n 新建 / s 只导出摘要）: ');

    let target = null;
    let createNew = false;
    if (targetAnswer.toLowerCase() === 's') {
      target = null;
    } else if (targetAnswer.toLowerCase() === 'n') {
      if (!config.systemHeadSession) {
        console.log('  新会话需要 systemHeadSession 配置（复制一个已有会话的系统提示头），当前未设置，跳过');
        continue;
      }
      const id = `session-${uuid()}`;
      createNew = true;
      target = { id, title: conversation.title, turns: 0, tokens: 0, file: null };
    } else {
      const value = Number(targetAnswer);
      if (!Number.isInteger(value) || value < 1 || value > sessions.length) { console.log('  无效编号，跳过'); continue; }
      target = sessions[value - 1];
    }

    let mode = 'digest';
    if (target) {
      const modeAnswer = await ask('  导入方式 1) 完整（含图片） 2) 机械摘要 [默认 2]: ');
      mode = modeAnswer === '1' ? 'full' : 'digest';
    }
    if (target && mode === 'digest' && !digestCore.core) { console.log(`  机械摘要不可用：${digestCore.error}，跳过`); continue; }

    plans.push({
      conversation,
      target,
      createNew,
      mode,
      digestFile: path.join(config.digestDir, `${safeTitle}-摘要-${stamp}.md`),
    });
  }
  if (plans.length === 0) { console.log('\n没有可执行的导入。'); return; }

  // ------------------------------------------------------------ build
  console.log('\n===== 计划 =====');
  const built = [];
  // Two conversations appended to the same Session in one run must not both
  // start from the on-disk tail: the second batch has to continue after the
  // first, otherwise both reuse the same seqs and the log fails to load.
  const eventsByTarget = new Map();
  const images = { written: 0, reused: 0, skipped: 0, pending: 0 };

  for (const plan of plans) {
    const { conversation, target, mode, createNew } = plan;

    let startIndex = 0;
    if (conversation.known?.baselineHeadId) {
      const at = conversation.chain.findIndex((message) => String(message.id) === String(conversation.known.baselineHeadId));
      if (at >= 0) startIndex = at + 1;
      else console.log(`  [提示]「${conversation.title}」找不到基线消息，按整段处理`);
    }
    plan.startIndex = startIndex;

    if (!target) {
      const result = buildDigestEvents({
        targetEvents: [],
        chain: conversation.chain,
        title: conversation.title,
        startIndex,
        digestCore: digestCore.core,
        digestFile: plan.digestFile,
      });
      console.log(`  「${conversation.title}」→ 摘要文件 ${path.basename(plan.digestFile)}（${result.turns} 轮, ≈${(result.chars / 1500).toFixed(0)}k tokens）`);
      continue;
    }

    // A brand-new session's head already occupies turn 1, so imported turns
    // must start above it.
    const seed = [{ type: 'turn/start', seq: 0, time: 0, data: { turn: 1 } }];
    const onDisk = createNew ? seed : readLog(target.file).filter((event) => event.type !== 'session');
    const targetEvents = createNew ? onDisk : [...onDisk, ...(eventsByTarget.get(target.file) ?? [])];

    const imageOptions = { source, objectsRoot: config.objectsRoot, apply, stats: images };
    if (mode === 'full') {
      const events = buildFullEvents({ targetEvents, chain: conversation.chain, startIndex, images: imageOptions });
      console.log(`  「${conversation.title}」→ ${target.title}（完整）: ${events.length} 事件`);
      built.push({ plan, events });
      eventsByTarget.set(target.file, [...(eventsByTarget.get(target.file) ?? []), ...events]);
    } else {
      const result = buildDigestEvents({
        targetEvents,
        chain: conversation.chain,
        title: conversation.title,
        startIndex,
        digestCore: digestCore.core,
        digestFile: plan.digestFile,
      });
      console.log(`  「${conversation.title}」→ ${target.title}（摘要）: ${result.turns} 轮 → ≈${(result.chars / 1500).toFixed(0)}k tokens，另存 ${path.basename(plan.digestFile)}`);
      built.push({ plan, events: result.events });
      eventsByTarget.set(target.file, [...(eventsByTarget.get(target.file) ?? []), ...result.events]);
    }
  }

  // Refuse a plan whose batches collide on seq or run backwards in time.
  for (const [targetFile, events] of eventsByTarget) {
    if (!events.length) continue;
    const problems = validateBatch(events, events[0].seq);
    if (problems.length > 0) {
      console.log(`\n[错误] ${targetFile}`);
      for (const problem of problems) console.log(`  ${problem}`);
      console.log('已放弃写入，会话文件未改动。');
      return;
    }
  }
  if (built.length > 0) {
    console.log(`\n合计: ${built.length} 批, ${built.reduce((sum, item) => sum + item.events.length, 0)} 个事件`);
  }

  if (!apply) {
    console.log('\n[dry] 未写入。加 --apply 才追加。');
    if (images.pending > 0) console.log(`[dry] 有 ${images.pending} 张图片待写入附件库。`);
    return;
  }

  // ------------------------------------------------------------ write
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(process.cwd(), `_backup-import-${stamp}`);
  fs.mkdirSync(backupDir, { recursive: true });

  const backedUp = new Set();
  for (const { plan, events } of built) {
    const { target, conversation, createNew, mode } = plan;

    if (createNew) {
      const templateFile = findSessionFile(config.sessionsRoot, config.systemHeadSession);
      if (!templateFile) { console.log(`  跳过「${conversation.title}」：找不到 systemHeadSession ${config.systemHeadSession}`); continue; }
      const projectDir = path.dirname(path.dirname(templateFile));
      const file = path.join(projectDir, target.id, 'session.v4.jsonl.zstd');

      const now = Date.now();
      const header = {
        type: 'session', version: 4, id: target.id, createdAt: now,
        cwd: config.workspacePath, isSeeded: false, delegationDepth: 0, agentPreset: 'standard',
      };
      const title = { type: 'session/title', seq: 0, time: now, data: { title: conversation.title, messageSeqs: [], source: { kind: 'user' } } };
      const body = [];
      const sysHead = readLog(templateFile).find((event) => event.type === 'system/message');
      if (sysHead) {
        const head = JSON.parse(JSON.stringify(sysHead));
        head.data.turn = 1;
        head.data.step = 1;
        head.surfaceOp = 'append';
        delete head.sourceEventSeqs;
        body.push({ type: 'turn/start', seq: 1, time: now, data: { turn: 1 } });
        body.push({ type: 'step/start', seq: 2, time: now, data: { turn: 1, step: 1 } });
        body.push({ ...head, seq: 3 });
      }
      const offset = body.length;
      const renumbered = events.map((event, index) => ({ ...event, seq: offset + index + 1 }));
      writeEvents(file, [header, title, ...body, ...renumbered]);

      try {
        const registry = JSON.parse(fs.readFileSync(config.workspaceRegistry, 'utf8'));
        const workspaces = registry.tables?.workspaces ?? {};
        const key = Object.keys(workspaces).find((name) => workspaces[name].path === config.workspacePath);
        if (key) {
          if (!workspaces[key].sessionIds.includes(target.id)) workspaces[key].sessionIds.unshift(target.id);
          fs.writeFileSync(config.workspaceRegistry, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');
        }
      } catch { /* registry is optional bookkeeping */ }
      console.log(`  新建会话「${conversation.title}」(${target.id})`);
    } else {
      if (!backedUp.has(target.file)) {
        fs.copyFileSync(target.file, path.join(backupDir, `${path.basename(path.dirname(target.file))}.zstd`));
        backedUp.add(target.file);
      }
      appendEvents(target.file, events);
      console.log(`  追加到「${target.title}」: +${events.length} 事件`);
    }

    const entry = {
      chatSessionId: conversation.id,
      title: conversation.title,
      target: target.title,
      targetSessionId: target.id,
      baselineHeadId: headIdOf(JSON.parse(source.read(`chat_sessions/${conversation.id}.json`).toString('utf8'))),
      baselineCount: conversation.chain.length,
      baselineAt: new Date().toISOString(),
      mode,
    };
    const existing = map.mapping.find((item) => item.chatSessionId === conversation.id);
    if (existing) Object.assign(existing, entry);
    else map.mapping.push(entry);
  }

  map.lastImport = { source: path.basename(zipPath), importedAt: new Date().toISOString() };
  fs.writeFileSync(config.mapFile, `${JSON.stringify(map, null, 2)}\n`, 'utf8');

  if (images.written + images.reused + images.skipped > 0) {
    console.log(`\n图片入库: 新写入 ${images.written}, 已存在 ${images.reused}, 跳过 ${images.skipped}`);
  }
  console.log(`已归档: ${archiveZip(zipPath, config.archiveDir)}`);
  console.log(`备份: ${backupDir}`);
  console.log('完成。重新打开 DSH 检查。');
}

main()
  .then(() => closeRl())
  .catch((error) => {
    console.error(error.message);
    closeRl();
    process.exit(1);
  });
