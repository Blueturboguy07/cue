1. Install cue on Windows, open Settings, choose provider Ollama, set URL http://127.0.0.1:11434.
2. Pull a small text-only model: `ollama pull qwen3:0.6b`; set it as Fast and Smart model.
3. Confirm `ollama ps` shows qwen3:0.6b loaded.
4. In cue, send any prompt (screen capture attached by default).
5. Problem: reply is "Ollama API error: 400 Bad Request" and no answer.
6. Expected: cue retries without the screenshot and returns an answer.
(Automated stand-in: accept.sh runs the app's LLM layer against a fake Ollama that returns 400 when images are sent.)
