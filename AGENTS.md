# NEXUS AI agent guidance

## Scope
This project is an independent, GPL-3.0-or-later Electron desktop assistant derived from Cue by Blueturboguy07. Preserve LICENSE, original copyright notices, source credits and the existing screen, microphone, system audio, transcription, and model streaming code. Never impersonate another installed application.

## Product invariants
- No mandatory hosted account, telemetry or third-party payment/update gateway.
- Never start audio capture without explicit, fresh user consent. Recording is visibly indicated for the entire session; do not try to bypass OS or screen-share indicators.
- Only user-supplied OpenAI, Gemini and Anthropic keys are valid chat providers.
- Keys are processed in Electron's main process, persisted with safeStorage encryption where supported, never written to settings JSON, logs or git. Settings IPC returns only masks.
- Permission denial, unsupported encryption and missing credentials must fail closed.
- Do not distribute, release, tag or deploy without explicit authorization.

## Working locally / Codex Cloud
Node.js >=22.12 is required. Use `npm ci`, `npm run check:syntax`, `npm test`. Linux cloud containers do not have live microphone/display loops: test source/unit logic there and validate real media capture on physical Windows/macOS. `npm run pack` requires Electron download and packaging dependencies; packaged binaries are not automatically published.

## Architecture entry points
`main.js` handles capture and IPC; `preload.js` bridges IPC; `renderer/` owns UI/audio capture; `src/stt*.js` transcribes; `src/llm.js` streams responses; `src/store.js` handles non-secret settings; `src/secure-credentials.js` handles keys. See ARCHITECTURE.md.

## Agent checklist
Read affected code and tests first; do not delete old test coverage to make tests pass. Run syntax checks and tests after changing logic. Log exact results in PROGRESS.md. Never claim physical audio or OS keychain functionality was tested when only a cloud environment is available.
