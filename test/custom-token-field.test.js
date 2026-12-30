// Issue 63: gpt-5 and o-series models behind a Custom (OpenAI-compatible) address refuse max_tokens with a 400.
// An older Custom server knows only max_tokens. Real openai SDK against a false server on 127.0.0.1.
const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');

const { createLLM } = require('../src/llm');

const refusal = (sent, other) => `Unsupported parameter: '${sent}' is not supported with this model. Use '${other}' instead.`;

// reply(body) returns the text of a 400 refusal, or '' to answer.
async function falseServer(t, reply) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      seen.push(body);
      const message = reply(body);
      if (message) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message, type: 'invalid_request_error' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  return { seen, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

const llm = (baseUrl, model) => createLLM({ provider: 'custom', baseUrl, apiKeys: {}, models: { custom: { fast: model } } });
const ask = (l) => l.stream({ system: 's', turns: [{ role: 'user', text: 'hi' }] });
const fields = (seen) => seen.map((b) => Object.keys(b).filter((k) => k.startsWith('max_')).join());

for (const model of ['gpt-5-mini', 'o3-mini', 'o4-mini', 'my-deployment']) {
  test(`Custom: ${model} refuses max_tokens, cue asks again with max_completion_tokens and remembers it`, async (t) => {
    const s = await falseServer(t, (b) => ('max_tokens' in b ? refusal('max_tokens', 'max_completion_tokens') : ''));
    assert.equal(await ask(llm(s.baseUrl, model)), 'ok');
    assert.equal(await ask(llm(s.baseUrl, model)), 'ok');
    assert.deepEqual(fields(s.seen), ['max_tokens', 'max_completion_tokens', 'max_completion_tokens']);
    // A server that wants max_completion_tokens has a thinking model behind it,
    // whatever its name: it gets room to think (never less than before).
    assert.equal(s.seen[1].max_completion_tokens, model === 'my-deployment' ? 700 + 2048 : s.seen[0].max_tokens);
  });
}

test('Custom: an old server keeps max_tokens, and another model on the same address starts fresh', async (t) => {
  const s = await falseServer(t, (b) => {
    if (b.model === 'gpt-5') return 'max_tokens' in b ? refusal('max_tokens', 'max_completion_tokens') : '';
    return 'max_completion_tokens' in b ? 'Unrecognized request argument supplied: max_completion_tokens' : '';
  });
  await ask(llm(s.baseUrl, 'gpt-5'));
  await ask(llm(s.baseUrl, 'old-llama'));
  assert.deepEqual(fields(s.seen), ['max_tokens', 'max_completion_tokens', 'max_tokens']);
});

test('Custom: a server that changes back is followed', async (t) => {
  let modern = true;
  const s = await falseServer(t, (b) => {
    const [bad, good] = modern ? ['max_tokens', 'max_completion_tokens'] : ['max_completion_tokens', 'max_tokens'];
    return bad in b ? refusal(bad, good) : '';
  });
  await ask(llm(s.baseUrl, 'm'));
  modern = false;
  assert.equal(await ask(llm(s.baseUrl, 'm')), 'ok');
  assert.deepEqual(fields(s.seen).slice(2), ['max_completion_tokens', 'max_tokens']);
});

test('Custom: a server that refuses both fields gets one change of field, then the error shows', async (t) => {
  const s = await falseServer(t, (b) => ('max_tokens' in b ? refusal('max_tokens', 'max_completion_tokens') : refusal('max_completion_tokens', 'max_tokens')));
  await assert.rejects(ask(llm(s.baseUrl, 'plain-model')), /Unsupported parameter/);
  assert.deepEqual(fields(s.seen), ['max_tokens', 'max_completion_tokens']);
});

test('Custom: a too large max_tokens is not a refused field', async (t) => {
  const s = await falseServer(t, () => 'max_tokens is too large: 700. This model supports at most 100.');
  await assert.rejects(ask(llm(s.baseUrl, 'plain-model')), /too large/);
  assert.deepEqual(fields(s.seen), ['max_tokens']);
});
