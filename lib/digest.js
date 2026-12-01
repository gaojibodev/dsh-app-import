'use strict';
// Mechanical digest rendering is shared with the /digest command: both use
// digest-core from the dsh-mech-compact plugin, so an imported summary and a
// compacted one read identically inside a session.
const fs = require('node:fs');
const path = require('node:path');

/**
 * Load digest-core from a configured path.
 * @param {string|null} digestCore absolute path to digest-core.cjs
 * @returns {{core: object|null, error: string|null}}
 */
function loadDigestCore(digestCore) {
  if (!digestCore) {
    return { core: null, error: '未配置 digestCore（可在配置里指向 dsh-mech-compact/digest-core.cjs）' };
  }
  if (!fs.existsSync(digestCore)) {
    return { core: null, error: `digestCore 不存在：${digestCore}` };
  }
  try {
    return { core: require(digestCore), error: null };
  } catch (error) {
    return { core: null, error: `digestCore 加载失败：${error.message}` };
  }
}

/**
 * Render the digest text and wrap it in the same envelope a compaction
 * checkpoint uses.
 * @param {object} sections digest sections from buildSectionsFromApp
 * @param {object} core digest-core module
 * @param {{stamp: string, note: string|null, includeToolsPaths: boolean}} options
 * @returns {string} digest markdown
 */
function renderDigest(sections, core, options) {
  return core.renderDigest(sections, core.resolveConfig({}), options);
}

module.exports = { loadDigestCore, renderDigest };
