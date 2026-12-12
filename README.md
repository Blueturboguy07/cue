# NEXUS AI

**Independent, consent-first desktop AI assistant for Windows, macOS and Linux.**

NEXUS AI is a work-in-progress GPL-licensed fork of **[Cue by Blueturboguy07](https://github.com/Blueturboguy07/cue)**. It reuses the original Electron screen capture, microphone/system audio capture, speech-to-text and streamed AI answer architecture, without requiring a hosted Cue/publik account. It is **not released or deployed**.

## Features
- Screen-aware chat and coding assistance.
- Microphone transcription, optional system audio transcription, and optional local Whisper transcription.
- Bring your own **OpenAI, Google Gemini, or Anthropic** API key for model responses.
- Local OS-encrypted key vault using Electron safeStorage; no plaintext keys in preferences or their backups.
- Consent prompt before each recording session, a visible red recording indicator while capture is active, and system audio disabled by default.
- No automatic upstream sign-in, telemetry, or update-feed initialization.

**Privacy:** The original application uses the name Cue internally in legacy source files and assets. Some historical third-party service modules and publisher scripts remain in the source tree for now, but their main startup and billing/sign-in IPC paths are disabled. Uploaded screenshots/transcripts/prompts are transmitted to the *provider you choose* when you request remote AI features. Microphone/transcription may also use a separately configured speech-to-text provider; local Whisper keeps audio local.

## Build and test in Codex Cloud

Requirements: Node.js **22.12+**, npm and network access for installing Electron dependencies.

```bash
git clone https://github.com/ishann-create/nexus-ai.git
cd nexus-ai
git checkout feat/nexus-independent-byok
npm ci
npm run check:syntax
npm test
npm run pack
```

`npm run pack` creates an **unpublished local directory** in `dist/`, not a downloadable release. To open the Electron UI on a machine with a working display server, run `npm start`. Cloud containers can run static and unit tests but cannot faithfully test physical microphone/loopback audio or OS permission dialogs.

At first start, choose a provider under Settings → API Keys. Keys require the OS encryption/keyring backend: if the platform only offers insecure storage, NEXUS refuses to persist credentials. For audio transcription, use OpenAI/Gemini speech-to-text credentials or opt into local Whisper. Anthropic is an LLM only and does not provide transcription. Always tell meeting participants about recording and obtain required consent.

## Documentation
- [AGENTS.md](AGENTS.md) — agent contribution guidance
- [ARCHITECTURE.md](ARCHITECTURE.md) — service audit, main/renderer, audio/model/security architecture
- [PROGRESS.md](PROGRESS.md) — implemented changes, validation results, outstanding risks

## Attribution and license
**Original project:** Cue, copyright its original contributors, https://github.com/Blueturboguy07/cue. Original licensing and attribution are preserved. The entire modified project remains under **GPL-3.0-or-later**, see [LICENSE](LICENSE). NEXUS AI's new contributions remain subject to the same GPL terms. Its codebase is not affiliated with OpenAI, Google or Anthropic.

**Status:** Development branch and draft PR only. No deployment, release package, signing, or production readiness claim.
