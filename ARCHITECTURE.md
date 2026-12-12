# NEXUS AI architecture and independence audit

## Data flow
1. Electron main process (`main.js`) creates the desktop window, maintains capture state and requests **fresh recording consent** before starting each audio session.
2. The renderer (`renderer/renderer.js`) uses browser media APIs for mic/system audio and displays a high-contrast RECORDING badge while the main process reports active capture.
3. PCM buffers flow through the preload IPC bridge, then `src/vad.js`, `src/stt.js`, `src/stt-streaming.js` or optional `whisper.cpp` local transcription.
4. `src/llm.js` selects OpenAI, Gemini or Anthropic APIs using the user's credentials, streams the answer back over IPC, and optionally uses the screenshot captured in `src/screen.js`.
5. `src/store.js` persists ordinary preferences as `nexus-data.json`. `src/secure-credentials.js` stores encrypted credentials in `nexus-credentials.json` using Electron safeStorage. Keys are masked in the renderer and absent from ordinary preferences JSON and backups.

## Independent provider configuration
OpenAI uses OpenAI's API, Gemini uses Google's Gemini API, Anthropic uses Anthropic's API. The original BYO client code remains in `src/llm.js`. Gemini/OpenAI transcription or opt-in local Whisper are separate from chat; Anthropic alone does not supply speech-to-text. No proxy is required. User-selected API calls still send prompts, audio/text or screenshots to that vendor according to the feature selected.

## Dependency audit and state
- **Removed as startup dependency:** `src/publik.js` hosted sign-in gate is no longer invoked; no provisioning or usage telemetry starts automatically.
- **Disabled:** `publik-updater.cjs` upstream update feed is not initialized. Hosted sign-in, recharge, reconnection and hosted account IPC handlers are inert.
- **Not removed from the source tree:** the upstream publik gateway, onboarding UI, scripts and historical CI/release machinery remain for reference and tests. They must not be re-enabled or packaged into production without a separate audit.
- **Explicitly disabled by default:** external app-link listener; `NEXUS_ENABLE_APPLINK=1` enables legacy integrations for development and requires separate security review before distribution.
- **OpenAI/Gemini/Anthropic:** native API pathways already in `src/llm.js` and supported by the settings UI; other legacy providers remain in source for compatibility but are not selectable in NEXUS settings.
- **Build compatibility:** disable the original postinstall script that renamed Electron to impersonate MicrosoftEdgeUpdate. NEXUS process/app identity is visible.
- **Packaging:** `electron-builder.cjs` changes app ID, product name and removes original hosted update-feed configuration. Existing resource scripts and cue-named historical tests/assets remain.

## Security limitations / follow-up
Electron `safeStorage` depends on an OS-specific encryption backend. If encryption is unavailable, credential persistence fails instead of silently storing plaintext. Existing Cue settings from a different Electron userData directory are **not** imported automatically. An in-place settings upgrade migrates plaintext keys before deleting old settings and snapshot files; migration is only available when the keychain is unlocked. The current IPC bridge and renderer have not yet undergone a complete hostile-renderer security audit. Legacy modules and CI release workflows still need careful removal before any public binary distribution. The product is **not** considered release-ready solely because Node tests pass.

## Testing
Use `npm run ci:check` for syntax and unit tests. GitHub CI provides Linux/Windows packaging checks. Real end-to-end microphone, system loopback, OS keychain, native permissions and model credentials require device-level verification; Codex Cloud cannot emulate those OS features faithfully.
