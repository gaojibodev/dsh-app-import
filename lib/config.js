'use strict';
// Path and behaviour configuration. Everything the importer touches lives here,
// so no script below contains a machine-specific absolute path.
//
// Lookup order for the config file:
//   1. --config <file>
//   2. ./dsh-import.config.json
//   3. ~/.dsh-import.json
// Missing keys fall back to values derived from DSH_HOME / the current directory.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function argValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

function defaultDshRoot() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function firstExisting(paths) {
  return paths.find((candidate) => candidate && fs.existsSync(candidate)) ?? null;
}

function resolveDigestCore(rawValue, cwd) {
  if (rawValue) return path.resolve(rawValue);
  return firstExisting([
    path.join(cwd, 'dsh-mech-compact', 'digest-core.cjs'),
    path.join(cwd, 'node_modules', '@deepseek-ai', 'dsh-mech-compact', 'digest-core.cjs'),
    path.join(os.homedir(), 'dsh-mech-compact', 'digest-core.cjs'),
  ]);
}

function loadConfig(argv) {
  const cwd = process.cwd();
  const explicit = argValue(argv, '--config');
  const candidates = [
    explicit && path.resolve(explicit),
    path.join(cwd, 'dsh-import.config.json'),
    path.join(os.homedir(), '.dsh-import.json'),
  ].filter(Boolean);

  let file = null;
  let raw = {};
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      raw = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      file = candidate;
      break;
    } catch (error) {
      throw new Error(`配置文件不是合法 JSON：${candidate}\n  ${error.message}`);
    }
  }

  const root = raw.dshRoot ? path.resolve(raw.dshRoot) : defaultDshRoot();
  return {
    configFile: file,
    dshRoot: root,
    sessionsRoot: path.resolve(raw.sessionsRoot ?? path.join(root, 'sessions')),
    objectsRoot: path.resolve(raw.objectsRoot ?? path.join(root, 'attachments', 'v1', 'objects')),
    workspaceRegistry: path.resolve(raw.workspaceRegistry ?? path.join(root, 'storages', 'workspace.json')),
    workspacePath: path.resolve(raw.workspacePath ?? cwd),
    zipDir: path.resolve(raw.zipDir ?? path.join(cwd, '网页版对话')),
    archiveDir: path.resolve(raw.archiveDir ?? path.join(cwd, '网页版对话', '_已导入归档')),
    mapFile: path.resolve(raw.mapFile ?? path.join(cwd, '_session-map.json')),
    digestDir: path.resolve(raw.digestDir ?? cwd),
    digestCore: resolveDigestCore(raw.digestCore, cwd) ?? null,
    systemHeadSession: raw.systemHeadSession ?? null,
  };
}

function describeConfig(config) {
  const lines = [
    `config file      ${config.configFile ?? '(none, using defaults)'}`,
    `dshRoot          ${config.dshRoot}`,
    `sessionsRoot     ${config.sessionsRoot}`,
    `objectsRoot      ${config.objectsRoot}`,
    `workspace        ${config.workspaceRegistry}`,
    `workspacePath    ${config.workspacePath}`,
    `zipDir           ${config.zipDir}`,
    `archiveDir       ${config.archiveDir}`,
    `mapFile          ${config.mapFile}`,
    `digestDir        ${config.digestDir}`,
    `digestCore       ${config.digestCore ?? '(not found: digest mode will refuse)'}`,
    `systemHead       ${config.systemHeadSession ?? '(not set: new-session mode will refuse)'}`,
  ];
  return lines.join('\n');
}

module.exports = { loadConfig, describeConfig, argValue };
