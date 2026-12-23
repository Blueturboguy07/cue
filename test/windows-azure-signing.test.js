// Windows signing after blind test r2: Azure Artifact Signing (the Iris pattern) in publik-build.yml,
// ONLY when the six AZURE_* secrets exist. Without them the build is the unsigned one of every release so far.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const azure = require('../scripts/win-azure-sign');

const AZURE_ENV = Object.freeze({
  AZURE_CLIENT_ID: '00000000-0000-0000-0000-000000000001',
  AZURE_CLIENT_SECRET: 'not-a-real-secret',
  AZURE_TENANT_ID: '00000000-0000-0000-0000-000000000002',
  AZURE_SIGNING_ENDPOINT: 'https://wus2.codesigning.azure.net',
  AZURE_SIGNING_ACCOUNT: 'publik',
  AZURE_SIGNING_PROFILE: 'publik-public'
});

function loadBuilderConfig(env) {
  const saved = { ...process.env };
  try {
    for (const name of azure.AZURE_SIGNING_VARIABLES) delete process.env[name];
    Object.assign(process.env, env);
    delete require.cache[require.resolve('../electron-builder.cjs')];
    return require('../electron-builder.cjs');
  } finally {
    process.env = saved;
    delete require.cache[require.resolve('../electron-builder.cjs')];
  }
}

// ---- electron-builder.cjs ---------------------------------------------------------------

test('electron-builder: no Azure variables -> no Windows signing at all (the unsigned build of today)', () => {
  const config = loadBuilderConfig({});
  assert.equal(config.win.signtoolOptions, undefined);
  assert.equal(config.win.azureSignOptions, undefined);
  for (const name of azure.AZURE_SIGNING_VARIABLES) {
    const partial = { ...AZURE_ENV };
    delete partial[name];
    assert.equal(loadBuilderConfig(partial).win.signtoolOptions, undefined, `signing must stay off without ${name}`);
  }
  assert.equal(loadBuilderConfig({ ...AZURE_ENV, AZURE_SIGNING_PROFILE: '  ' }).win.signtoolOptions, undefined);
});

test('electron-builder: all six Azure variables -> the sign hook, one SHA-256 signature per file', () => {
  const config = loadBuilderConfig(AZURE_ENV);
  assert.equal(typeof config.win.signtoolOptions.sign, 'function');
  assert.deepEqual(config.win.signtoolOptions.signingHashAlgorithms, ['sha256']);
  assert.deepEqual(config.win.target, [{ target: 'nsis', arch: ['x64'] }]);
  assert.equal(config.win.artifactName, '${productName}-win-${arch}.${ext}');
});

// ---- scripts/win-azure-sign.js ---------------------------------------------------------

test('Azure signing: the trusted-signing-cli call of Iris, with cue as the description', () => {
  assert.deepEqual(azure.trustedSigningArguments('C:\\b\\cue.exe', AZURE_ENV), [
    '-e', 'https://wus2.codesigning.azure.net', '-a', 'publik', '-c', 'publik-public', '-d', 'cue', 'C:\\b\\cue.exe'
  ]);
  const calls = [];
  azure.signFile('C:\\b\\cue.exe', { environment: AZURE_ENV, run: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { status: 0 }; } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'trusted-signing-cli');
  assert.equal(calls[0].opts.env.AZURE_CLIENT_SECRET, AZURE_ENV.AZURE_CLIENT_SECRET, 'the tool reads the service principal from its environment');
  assert.ok(!calls[0].args.includes(AZURE_ENV.AZURE_CLIENT_SECRET), 'the secret is never a command-line argument');
});

test('Azure signing: a failed or missing tool stops the build; a message never carries a secret', () => {
  const failing = () => azure.signFile('cue.exe', { environment: AZURE_ENV, run: () => ({ status: 3 }) });
  assert.throws(failing, /trusted-signing-cli failed on cue\.exe \(exit 3\)/);
  const missingTool = () => azure.signFile('cue.exe', { environment: AZURE_ENV, run: () => ({ error: new Error('spawn ENOENT') }) });
  assert.throws(missingTool, /could not start: spawn ENOENT/);
  const partial = { ...AZURE_ENV, AZURE_TENANT_ID: '' };
  assert.throws(() => azure.signFile('cue.exe', { environment: partial, run: () => ({ status: 0 }) }), (error) => {
    assert.match(error.message, /missing AZURE_TENANT_ID/);
    assert.ok(!error.message.includes(AZURE_ENV.AZURE_CLIENT_SECRET));
    return true;
  });
  assert.deepEqual(azure.missingAzureSigningVariables({}), [...azure.AZURE_SIGNING_VARIABLES]);
  assert.equal(azure.azureSigningConfigured(AZURE_ENV), true);
});

// ---- publik-build.yml -------------------------------------------------------------------

test('publik-build.yml: Azure signing is decided inside the step script, never in an `if:` on secrets', () => {
  const workflow = read('.github/workflows/publik-build.yml');
  assert.doesNotMatch(workflow, /^\s*if:.*secrets\./m, 'a secrets reference in an `if:` rejects the whole run');
  const windows = workflow.slice(workflow.indexOf('\n  windows:'), workflow.indexOf('\n  linux:'));
  for (const name of azure.AZURE_SIGNING_VARIABLES) {
    assert.ok(windows.includes(`${name}: \${{ secrets.${name} }}`), `${name} reaches the Windows job`);
  }
  assert.match(windows, /No Azure signing secrets: the installer stays unsigned\.[\s\S]*exit 0/);
  assert.match(windows, /cargo install trusted-signing-cli --locked/);
  // Signing happens in the build, before the installer is uploaded (the release script feeds from it).
  assert.ok(windows.indexOf('name: Build Windows') < windows.indexOf('name: Upload the installer'));
  assert.ok(windows.indexOf('Azure Artifact Signing (only when') < windows.indexOf('name: Build Windows'));
  assert.match(windows, /Get-AuthenticodeSignature/);
});
