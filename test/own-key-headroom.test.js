// Own-key reasoning models (deepseek etc.) spend the output cap on thinking.
// The cap sent to the provider carries thinking headroom; the visible budget stays 700/1400.
const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');

let created = null;
const originalModuleLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'openai') {
    return class FakeOpenAI {
      constructor() {
        this.chat = { completions: { create: (req) => { created = req; return Promise.resolve([
          { choices: [{ delta: { content: 'ok' } }] },
          { choices: [{ delta: {}, finish_reason: 'stop' }] }
        ]); } } };
      }
    };
  }
  return originalModuleLoad.call(this, request, parent, isMain);
};
test.after(() => { Module._load = originalModuleLoad; });

const { createLLM, OWN_KEY_THINKING_HEADROOM } = require('../src/llm');

for (const smart of [false, true]) {
  test(`deepseek own key gets thinking headroom (smart=${smart})`, async () => {
    const llm = createLLM({ provider: 'deepseek', smart, apiKeys: { deepseek: 'sk-own' } });
    await llm.stream({ system: 's', turns: [{ role: 'user', text: 'q' }], onToken() {}, onActivity() {} });
    const visible = smart ? 1400 : 700;
    const room = smart ? OWN_KEY_THINKING_HEADROOM.smart : OWN_KEY_THINKING_HEADROOM.fast;
    assert.equal(created.max_tokens, visible + room);
  });
}

test('anthropic own key gets thinking headroom on max_tokens', async () => {
  let sent = null;
  const prior = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === '@anthropic-ai/sdk') {
      return class FakeAnthropic {
        constructor() { this.messages = { create: async (req) => { sent = req; return [
          { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } },
          { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
          { type: 'message_stop' }
        ]; } }; }
      };
    }
    return prior.call(this, request, parent, isMain);
  };
  try {
    const llm = createLLM({ provider: 'anthropic', smart: true, apiKeys: { anthropic: 'sk-ant-own' } });
    await llm.stream({ system: 's', turns: [{ role: 'user', text: 'q' }], onToken() {}, onActivity() {} });
    assert.equal(sent.max_tokens, 1400 + OWN_KEY_THINKING_HEADROOM.smart);
  } finally {
    Module._load = prior;
  }
});
