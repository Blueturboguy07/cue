'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');

test('credentials are encrypted and plaintext never appears in vault', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-test-'));
  const realLoad = Module._load;
  const modulePath = require.resolve('../src/secure-credentials');
  Module._load = function (id, parent, isMain) {
    if (id === 'electron') return {
      app: { getPath: () => dir },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: v => Buffer.from('cipher:' + v.split('').reverse().join('')),
        decryptString: b => b.toString().replace(/^cipher:/, '').split('').reverse().join('')
      }
    };
    return realLoad.apply(this, arguments);
  };
  try {
    delete require.cache[modulePath];
    const vault = require(modulePath);
    vault.save({ openai: 'sk-test-secret' });
    assert.equal(vault.read().openai, 'sk-test-secret');
    assert.doesNotMatch(fs.readFileSync(path.join(dir, 'nexus-credentials.json'), 'utf8'), /sk-test-secret/);
    assert.deepEqual(vault.sanitizePatch({ openai: '********', anthropic: 'new' }, vault.read()), { openai: 'sk-test-secret', anthropic: 'new' });
    assert.deepEqual(vault.sanitizePatch({ openai: '' }, vault.read()), {});
  } finally {
    Module._load = realLoad;
    delete require.cache[modulePath];
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
