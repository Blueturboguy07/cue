// Windows code signing with Azure Artifact Signing (formerly Trusted Signing), the same account,
// secrets and tool as Iris (Blueturboguy07/iris, .github/workflows/iris-release.yml).
//
// There is no .pfx path: since June 2023 the CA/Browser rules keep code-signing keys on an HSM, so a
// certificate file alone cannot sign in CI. The signing key stays in Azure; trusted-signing-cli
// (`cargo install trusted-signing-cli --locked`) sends the file digest to the Azure account and
// writes the signature into the file. It reads the service principal from AZURE_CLIENT_ID,
// AZURE_CLIENT_SECRET and AZURE_TENANT_ID.
//
// electron-builder.cjs sets this file as win.signtoolOptions.sign ONLY when all six variables below
// are set. electron-builder then calls it for each file it signs: cue.exe (before the installer packs
// it), the uninstaller, and the installer cue-win-x64.exe. scripts/after-pack.js uses signFile() for
// the whisper runtime files (whisper-server.exe and its DLLs). Without the variables nothing calls
// this file and the build stays unsigned, as every cue release so far.
'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const AZURE_SIGNING_VARIABLES = Object.freeze([
  'AZURE_CLIENT_ID',
  'AZURE_CLIENT_SECRET',
  'AZURE_TENANT_ID',
  'AZURE_SIGNING_ENDPOINT',
  'AZURE_SIGNING_ACCOUNT',
  'AZURE_SIGNING_PROFILE'
]);

/** The names of the signing variables that are not set (names only, never values). */
function missingAzureSigningVariables(environment = process.env) {
  return AZURE_SIGNING_VARIABLES.filter((name) => typeof environment[name] !== 'string' || environment[name].trim() === '');
}

function azureSigningConfigured(environment = process.env) {
  return missingAzureSigningVariables(environment).length === 0;
}

function trustedSigningArguments(filePath, environment = process.env) {
  return [
    '-e', environment.AZURE_SIGNING_ENDPOINT.trim(),
    '-a', environment.AZURE_SIGNING_ACCOUNT.trim(),
    '-c', environment.AZURE_SIGNING_PROFILE.trim(),
    '-d', 'cue',
    filePath
  ];
}

/** Sign one file. Throws when the variables are missing or the tool fails: a release must not ship half-signed. */
function signFile(filePath, { environment = process.env, run = spawnSync } = {}) {
  const missing = missingAzureSigningVariables(environment);
  if (missing.length) throw new Error(`Azure Artifact Signing is not configured (missing ${missing.join(', ')}).`);
  console.log(`[cue] Azure Artifact Signing: ${path.basename(filePath)}`);
  const result = run('trusted-signing-cli', trustedSigningArguments(filePath, environment), {
    env: environment,
    stdio: 'inherit',
    windowsHide: true
  });
  if (result.error) throw new Error(`trusted-signing-cli could not start: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`trusted-signing-cli failed on ${path.basename(filePath)} (exit ${result.status}).`);
}

/** electron-builder's custom sign hook: (configuration, packager). */
module.exports = async function signWithAzure(configuration) {
  signFile(configuration.path);
};
module.exports.AZURE_SIGNING_VARIABLES = AZURE_SIGNING_VARIABLES;
module.exports.missingAzureSigningVariables = missingAzureSigningVariables;
module.exports.azureSigningConfigured = azureSigningConfigured;
module.exports.trustedSigningArguments = trustedSigningArguments;
module.exports.signFile = signFile;
