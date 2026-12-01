// A text-only model (Groq gpt-oss / llama) rejects the screenshot: the
// question is asked again without it, and the answer says the screen was not
// included, instead of failing outright.
const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

const requests = [];
let rejectImages = true;
const originalModuleLoad = Module._load;
Module._load = function stub(request, parent, isMain) {
  if (request === 'openai') {
    return class FakeOpenAI {
      constructor() {
        this.chat = { completions: { create: (req) => {
          requests.push(req);
          if (rejectImages && req.messages.some((m) => Array.isArray(m.content))) {
            const err = new Error('400 messages[1].content must be a string');
            err.status = 400;
            return Promise.reject(err);
          }
          return Promise.resolve([{ choices: [{ delta: { content: 'ok' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }]);
        } } };
      }
    };
  }
  return originalModuleLoad.call(this, request, parent, isMain);
};
const { createLLM, isImageUnsupportedError } = require('../src/llm');
test.after(() => { Module._load = originalModuleLoad; });
test.beforeEach(() => { requests.length = 0; rejectImages = true; });

const groq = () => createLLM({ provider: 'groq', apiKeys: { groq: 'gsk_test' }, models: { groq: { fast: 'openai/gpt-oss-20b', smart: 'openai/gpt-oss-120b' } } });

test('retries without the screenshot and tells the user why', async () => {
  const tokens = [];
  const answer = await groq().stream({ system: 's', turns: [{ role: 'user', text: 'What is on my screen?' }], imageDataUrl: 'data:image/jpeg;base64,AAAA', onToken: (t) => tokens.push(t) });
  assert.equal(requests.length, 2);
  assert.ok(Array.isArray(requests[0].messages[1].content));
  assert.equal(requests[1].messages[1].content, 'What is on my screen?');
  assert.match(tokens[0], /can't see images/);
  assert.match(answer, /ok$/);
});

test('an unrelated 400 is not retried', async () => {
  assert.equal(isImageUnsupportedError(Object.assign(new Error('400 max_tokens too large'), { status: 400 })), false);
  assert.equal(isImageUnsupportedError(Object.assign(new Error('401 content must be a string'), { status: 401 })), false);
});

test('a text-only question is sent once', async () => {
  await groq().stream({ system: 's', turns: [{ role: 'user', text: 'hi' }], onToken: () => {} });
  assert.equal(requests.length, 1);
});
