'use strict';
// Session discovery: locate a session artifact under the store, and list the
// sessions a workspace currently owns.
const fs = require('node:fs');
const path = require('node:path');

const { readLog } = require('./session-log');

const LOG_NAME = 'session.v4.jsonl.zstd';

/**
 * Find one session's artifact without knowing the project-directory encoding.
 * @param {string} sessionsRoot session store root
 * @param {string} sessionId session id
 * @returns {string|null} absolute log path, or null
 */
function findSessionFile(sessionsRoot, sessionId) {
  let projects;
  try { projects = fs.readdirSync(sessionsRoot, { withFileTypes: true }); } catch { return null; }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const file = path.join(sessionsRoot, project.name, sessionId, LOG_NAME);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/** Render a session title and rough size from its events. */
function describeSession(id, file) {
  const events = readLog(file).filter((event) => event.type !== 'session');
  const titleEvent = events.find((event) => event.type === 'session/title');
  const turns = events.filter((event) => event.type === 'turn/start').length;
  let chars = 0;
  for (const event of events) {
    const blocks = event.data?.content ?? event.data?.message?.content;
    if (!Array.isArray(blocks)) continue;
    for (const block of blocks) if (typeof block.text === 'string') chars += block.text.length;
  }
  return { id, title: titleEvent?.data?.title ?? '(无标题)', turns, chars, tokens: Math.round(chars / 1.5), file };
}

/**
 * Sessions owned by one workspace, in sidebar order.
 * @param {{sessionsRoot: string, workspaceRegistry: string, workspacePath: string}} config
 * @returns {{id: string, title: string, turns: number, tokens: number, file: string}[]}
 */
function listWorkspaceSessions(config) {
  let ids = [];
  try {
    const registry = JSON.parse(fs.readFileSync(config.workspaceRegistry, 'utf8'));
    const workspaces = Object.values(registry.tables?.workspaces ?? {});
    const workspace = workspaces.find((entry) => entry.path === config.workspacePath);
    ids = workspace?.sessionIds ?? [];
  } catch { /* fall back to a directory scan */ }

  if (ids.length === 0) {
    try {
      const projects = fs.readdirSync(config.sessionsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory());
      for (const project of projects) {
        const projectDir = path.join(config.sessionsRoot, project.name);
        for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
          if (entry.isDirectory() && fs.existsSync(path.join(projectDir, entry.name, LOG_NAME))) ids.push(entry.name);
        }
      }
    } catch { /* nothing to list */ }
  }

  const rows = [];
  for (const id of ids) {
    const file = findSessionFile(config.sessionsRoot, id);
    if (!file) continue;
    rows.push(describeSession(id, file));
  }
  return rows;
}

module.exports = { findSessionFile, describeSession, listWorkspaceSessions, LOG_NAME };
