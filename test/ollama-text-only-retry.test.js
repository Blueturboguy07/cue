// A text-only Ollama model answers 400 "does not support multimodal" when the
// screenshot rides along: ask again without it instead of failing.
const assert = require('node:assert/strict');
const test = require('node:test');
const { createLLM } = require('../src/llm');

const llm = () => createLLM({ provider: 'ollama', apiKeys: { ollama: 'http://x:11434' }, models: { ollama: { fast: 'm', smart: 'm' } } });
const png = 'data:image/png;base64,AAAA';
const ndjson = (s) => new Response(JSON.stringify({ message: { content: s }, done: false }) + '\n' + JSON.stringify({ done: true, done_reason: 'stop' }) + '\n');

test('retries without images on a multimodal 400', async () => {
  const real = global.fetch; const bodies = [];
  global.fetch = async (_u, o) => {
    const b = JSON.parse(o.body); bodies.push(b);
    if (b.messages.some((m) => m.images)) return new Response('{"error":"Multimodal data provided, but model does not support multimodal requests"}', { status: 400, statusText: 'Bad Request' });
    return ndjson('4');
  };
  try {
    let out = '';
    await llm().stream({ system: 's', turns: [{ role: 'user', text: 'q' }], imageDataUrl: png, onToken: (t) => { out += t; } });
    assert.equal(bodies.length, 2);
    assert.equal(out, '4');
  } finally { global.fetch = real; }
});

test('other 400s keep the server reason and do not retry', async () => {
  const real = global.fetch; let n = 0;
  global.fetch = async () => { n++; return new Response('{"error":"bad thing"}', { status: 400, statusText: 'Bad Request' }); };
  try {
    await assert.rejects(llm().stream({ system: 's', turns: [{ role: 'user', text: 'q' }], imageDataUrl: png, onToken() {} }), /400 Bad Request - .*bad thing/);
    assert.equal(n, 1);
  } finally { global.fetch = real; }
});
