// Report 1925d51e: Gemini through Custom (OpenRouter) gave an empty answer.
// The local server answers like OpenRouter does for a reasoning model: the
// thinking uses max_tokens first, and a cap that is too small ends with
// finish_reason "length" and no text.
const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const { createLLM, isThinkingModel, LENGTH_EMPTY_MESSAGE } = require('../src/llm');

const THINKING_TOKENS = 1200;
const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;

async function serve(run) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      bodies.push(body);
      const room = body.max_tokens - THINKING_TOKENS;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': OPENROUTER PROCESSING\n\n' + chunk({ content: '', reasoning: 'hmm' }));
      if (room > 0) res.write(chunk({ content: room >= 250 ? 'A whole answer.' : 'A who' }));
      res.end(chunk({ content: '' }, room >= 250 ? 'stop' : 'length') + 'data: [DONE]\n\n');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
  const ask = (model, smart) => createLLM({ provider: 'custom', smart, baseUrl, apiKeys: { custom: 'k' }, models: { custom: { fast: model, smart: model } } })
    .stream({ system: 's', turns: [{ role: 'user', text: 'what is 2+2' }], onToken() {} });
  try { return await run(ask, bodies); } finally { server.closeAllConnections(); server.close(); }
}

const THINKS = [
  'google/gemini-3-pro-preview', 'gemini-3.5-flash', 'google/gemini-2.5-flash', 'models/gemini-3-pro-preview',
  'openrouter/google/gemini-3-pro-preview', '~google/gemini-flash-latest', 'google/gemini-3.5-flash:free',
  'google/gemini-2.5-flash-preview:thinking', 'anthropic/claude-3.7-sonnet:thinking', 'anthropic/claude-opus-5.6',
  '~anthropic/claude-sonnet-latest', 'x-ai/grok-4.7', '~x-ai/grok-latest', 'openai/gpt-5:online',
  'deepseek/deepseek-r1:free', 'qwen/qwen-plus-2025-07-28:thinking', 'qwen3:8b', 'accounts/fireworks/models/gpt-oss-120b',
  'openai/gpt-5-mini@preset/mail', 'google/gemini-3.5-flash@preset/mail', '/models/deepseek-r1-distill/', 'x-ai/grok-4.20-multi-agent'
];
const PLAIN = [
  'openai/gpt-5-chat:free', 'openai/gpt-4o-mini', 'anthropic/claude-3-5-sonnet-latest', 'anthropic/claude-sonnet-4.5',
  'meta-llama/llama-3.3-70b-instruct:free', 'llama3.1:8b-instruct-q4_K_M', 'google/gemma-3-27b-it:free', 'x-ai/grok-2-1212',
  // The OpenRouter list says that these do not think by default (2026-12-28).
  'x-ai/grok-4.20', 'google/gemini-2.5-flash-lite', 'google/gemini-2.5-flash-image', 'google/gemini-2.0-flash-001', 'google/gemini-flash-1.5'
];

test('1925d51e: a thinking model through Custom has room to think and then write, however its name is typed', async () => {
  await serve(async (ask, bodies) => {
    for (const model of THINKS) {
      for (const smart of [false, true]) assert.equal(await ask(model, smart), 'A whole answer.', `${model}, smart=${smart}`);
    }
    // No reasoning field: a server that does not know it would refuse the question.
    assert.deepEqual(Object.keys(bodies[0]).sort(), ['max_tokens', 'messages', 'model', 'stream']);
  });
});

test('1925d51e: a model that does not think keeps the plain cap', () => {
  for (const model of PLAIN) assert.equal(isThinkingModel('custom', model), false, model);
});

test('1925d51e: an unknown name that thinks gets its answer on the second try; the empty-answer text still helps', async () => {
  await serve(async (ask, bodies) => {
    assert.equal(await ask('a-lab/new-model'), 'A whole answer.');
    assert.equal(bodies.length, 2);
  });
  assert.match(LENGTH_EMPTY_MESSAGE, /choose another model in Settings/);
});
