'use strict';
// NEXUS AI: encrypt BYO credentials with Electron safeStorage; never persist plaintext.
// On platforms without an OS encryption backend, refuse persistence rather than downgrade.
const fs = require('node:fs');
const path = require('node:path');
const { safeStorage, app } = require('electron');
const PROVIDERS = Object.freeze(['openai', 'gemini', 'anthropic', 'deepgram', 'groq', 'cerebras', 'minimax', 'deepseek', 'azure', 'custom']);
function filePath() { return path.join(app.getPath('userData'), 'nexus-credentials.json'); }
function supported() {
  if (!safeStorage || !safeStorage.isEncryptionAvailable()) return false;
  // Electron's Linux 'basic_text' backend is reversible without OS credentials.
  if (typeof safeStorage.getSelectedStorageBackend === 'function' && safeStorage.getSelectedStorageBackend() === 'basic_text') return false;
  return true;
}
function read() {
  if (!supported()) return {};
  try {
    const payload = JSON.parse(fs.readFileSync(filePath(), 'utf8'));
    if (payload.version !== 1 || !payload.entries || typeof payload.entries !== 'object') return {};
    const out = {};
    for (const key of PROVIDERS) {
      if (!payload.entries[key]) continue;
      try { out[key] = safeStorage.decryptString(Buffer.from(payload.entries[key], 'base64')); }
      catch (_) { /* A different OS user may not decrypt these credentials. */ }
    }
    return out;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[nexus] credential vault unreadable:', err.message);
    return {};
  }
}
function save(next) {
  const values = {};
  for (const p of PROVIDERS) if (typeof next[p] === 'string' && next[p].trim()) values[p] = next[p].trim();
  if (Object.keys(values).length && !supported()) throw new Error('OS credential encryption is unavailable; API keys were not saved. Unlock your OS keychain and retry.');
  const entries = {};
  for (const [p, value] of Object.entries(values)) entries[p] = safeStorage.encryptString(value).toString('base64');
  const file = filePath(), tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }, null, 2), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return Object.keys(values);
}
function sanitizePatch(patch, existing) {
  const next = { ...existing };
  for (const p of PROVIDERS) {
    if (patch && Object.prototype.hasOwnProperty.call(patch, p)) {
      const v = patch[p];
      if (typeof v !== 'string') throw new Error('Invalid API key value');
      if (v === '') delete next[p];
      else if (v !== '********') next[p] = v;
    }
  }
  return next;
}
module.exports = { PROVIDERS, supported, read, save, sanitizePatch };
