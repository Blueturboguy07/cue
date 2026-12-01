// Accented or unclear speech: the model is told to work out misheard words,
// unclear Deepgram words reach it flagged, and every STT provider that takes
// hints gets the names and terms the conversation is likely to hold.
const assert = require('node:assert/strict');
const test = require('node:test');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const whisperCalls = [];
const originalModuleLoad = Module._load;
Module._load = function stub(request, parent, isMain) {
  if (request === 'openai') {
    const FakeOpenAI = class {
      constructor(opts) { this.opts = opts; this.audio = { transcriptions: { create: async (req) => { whisperCalls.push({ baseURL: opts.baseURL, ...req }); return { text: 'describe a situation' }; } } }; }
    };
    FakeOpenAI.toFile = async (buf) => buf;
    return FakeOpenAI;
  }
  return originalModuleLoad.call(this, request, parent, isMain);
};
class FakeWebSocket extends EventEmitter {
  constructor(url) { super(); this.url = url; this.readyState = 0; FakeWebSocket.last = this; }
  send() {}
  close() { this.readyState = 3; }
}
const wsPath = require.resolve('ws');
require.cache[wsPath] = { id: wsPath, filename: wsPath, loaded: true, exports: FakeWebSocket };

const { MODES, formatTranscript, TRANSCRIPT_NOTE } = require('../src/prompts');
const { createSTT, extractVocabTerms, geminiTranscribeInstruction } = require('../src/stt');
const { markLowConfidence, DeepgramStreamingSTT } = require('../src/stt-streaming');
const { readSource, fnFrom } = require('./source-text');
test.after(() => { Module._load = originalModuleLoad; });

test('every conversation mode tells the model to reconstruct misheard words', () => {
  for (const [name, mode] of Object.entries(MODES)) {
    const system = mode.buildSystem('CTX', '');
    if (name === 'leetcode') assert.ok(!system.includes(TRANSCRIPT_NOTE), 'leetcode stays strict');
    else assert.ok(system.includes(TRANSCRIPT_NOTE), `${name} should include the transcript note`);
  }
  assert.match(TRANSCRIPT_NOTE, /accent/i);
  assert.match(TRANSCRIPT_NOTE, /\[word\?\]/);
});

test('formatTranscript shows the model the flagged text, falling back to plain text', () => {
  const out = formatTranscript([
    { channel: 'them', text: 'how do you scale cuban eighties', marked: 'how do you scale [cuban?] [eighties?]' },
    { channel: 'you', text: 'good question' }
  ]);
  assert.equal(out, 'Them: how do you scale [cuban?] [eighties?]\nYou: good question');
});

test('markLowConfidence flags only unclear words', () => {
  const words = [
    { punctuated_word: 'How', confidence: 0.99 },
    { punctuated_word: 'cuban', confidence: 0.41 },
    { punctuated_word: 'eighties?', confidence: 0.38 }
  ];
  assert.equal(markLowConfidence(words, 'How cuban eighties?'), 'How [cuban?] [eighties?]?');
  assert.equal(markLowConfidence([{ punctuated_word: 'Hi', confidence: 0.95 }], 'Hi'), 'Hi');
  assert.equal(markLowConfidence(undefined, 'plain'), 'plain');
});

test('Deepgram carries flagged words across is_final segments into the final turn', () => {
  const finals = [];
  const stt = new DeepgramStreamingSTT('k', { onTranscript: (text, meta) => finals.push({ text, meta }) });
  const result = (transcript, words, extra) => ({ type: 'Results', ...extra, channel: { alternatives: [{ transcript, words }] } });
  stt._handleMessage(result('Tell me about', [
    { punctuated_word: 'Tell', confidence: 0.99 }, { punctuated_word: 'me', confidence: 0.98 }, { punctuated_word: 'about', confidence: 0.97 }
  ], { is_final: true }));
  stt._handleMessage(result('cuban eighties.', [
    { punctuated_word: 'cuban', confidence: 0.4 }, { punctuated_word: 'eighties.', confidence: 0.45 }
  ], { is_final: true, speech_final: true }));
  assert.deepEqual(finals, [{ text: 'Tell me about cuban eighties.', meta: { marked: 'Tell me about [cuban?] [eighties?].' } }]);
});

test('Deepgram leaves meta.marked unset when every word was clear', () => {
  const finals = [];
  const stt = new DeepgramStreamingSTT('k', { onTranscript: (text, meta) => finals.push(meta.marked) });
  stt._handleMessage({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'All good', words: [{ punctuated_word: 'All', confidence: 0.9 }, { punctuated_word: 'good', confidence: 0.9 }] }] } });
  assert.deepEqual(finals, [undefined]);
});

test('extractVocabTerms puts the user\'s own names and companies first', () => {
  const terms = extractVocabTerms({ resumeText: 'Led the Snowflake migration at Optum', jobDescription: 'Stripe is hiring' }, 10);
  assert.deepEqual(terms.slice(0, 4), ['Led', 'Snowflake', 'Optum', 'Stripe']);
  assert.equal(terms.length, 10);
  assert.ok(extractVocabTerms(undefined).includes('Kubernetes'));
});

test('Groq uses whisper-large-v3 and reads a piece after a cut with the text before it', async () => {
  whisperCalls.length = 0;
  const stt = createSTT({ sttProvider: 'groq', apiKeys: { groq: 'gsk_test' } });
  assert.deepEqual(stt.providers, ['groq']);
  const res = await stt.transcribe(Buffer.alloc(32000), { context: 'Tell me about a time you missed a deadline.' });
  assert.equal(whisperCalls[0].model, 'whisper-large-v3');
  assert.equal(whisperCalls[0].prompt, 'Tell me about a time you missed a deadline,');
  assert.equal(res.text, 'Describe a situation', 'continues after a sentence end with a capital, as publik does');
  await stt.transcribe(Buffer.alloc(32000));
  assert.match(whisperCalls[1].prompt, /Kubernetes/, 'no context: the vocabulary prompt');
});

test('an own OpenAI key gets the same cut context', async () => {
  whisperCalls.length = 0;
  const stt = createSTT({ sttProvider: 'openai', apiKeys: { openai: 'sk-test' } });
  await stt.transcribe(Buffer.alloc(32000), { context: 'we moved our clusters to EKS and' });
  assert.equal(whisperCalls[0].prompt, 'we moved our clusters to EKS and,');
});

test('Gemini fallback transcription prompt mentions accents and the expected terms', () => {
  const text = geminiTranscribeInstruction(['Optum', 'Kubernetes']);
  assert.match(text, /accent/i);
  assert.match(text, /Optum, Kubernetes/);
  assert.doesNotMatch(geminiTranscribeInstruction([]), /Terms that may come up/);
});

test('Deepgram sends the user\'s names and terms as Nova-3 keyterms', () => {
  const stt = new DeepgramStreamingSTT('k', { keyterms: ['Optum', 'Snowflake'] });
  stt.connect();
  const url = new URL(FakeWebSocket.last.url);
  assert.deepEqual(url.searchParams.getAll('keyterm'), ['Optum', 'Snowflake']);
  stt.disconnect();
});

test('main.js keeps the flagged text on the transcript turn for the model', () => {
  const init = fnFrom(readSource('main.js'), 'function initStreamingSTT() {');
  assert.match(init, /onTranscript: \(ch, text, meta\) => \{/);
  assert.match(init, /if \(meta && meta\.marked\) turn\.marked = meta\.marked;/);
});
