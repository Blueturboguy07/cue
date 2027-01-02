// LLM factory — OpenAI, Anthropic, Gemini, and OpenAI-compatible APIs behind one streaming interface.
// stream({ system, turns:[{role,text}], imageDataUrl, maxTokens, onToken }) -> Promise<fullText>

const { createCompatibleClientOptions } = require('./openai-compatible');
const publik = require('./publik-ui');

const CUSTOM_PROVIDER = 'custom';
const PUBLIK_PROVIDER = publik.PUBLIK_PROVIDER;
// gemini-2.0-flash was Google's default here until it was deprecated (Feb 2026)
// and fully retired (Mar 3 2026) — every request against it now 404s with a
// generic "exception parsing response" body. gemini-3.8-flash is the current
// Flash release (Aug 2026), so it is the single default used everywhere in
// this file and for Gemini transcription in stt.js / stt-streaming.js.
const CURRENT_GEMINI_DEFAULT = 'gemini-3.8-flash';
// Purpose-built speech-to-text model: no thinking tokens, returns nothing on
// silence, and answers with an `audioTranscription` part instead of `text`
// (see extractGeminiTranscript in stt.js). Falls back to
// CURRENT_GEMINI_DEFAULT if Google ever retires it.
const GEMINI_TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';
// Streaming counterpart over the Live API (bidiGenerateContent): word-by-word
// interim hypotheses plus a final on each pause. Used by GeminiLiveSTT in
// stt-streaming.js; the batch model above is the fallback when it fails.
const GEMINI_TRANSCRIBE_LIVE_MODEL = 'gemini-3.5-transcribe-live';
// claude-3-5-haiku-latest / claude-3-5-sonnet-latest were retired by Anthropic
// (confirmed absent from GET https://api.anthropic.com/v1/models as of Sep 19
// 2026 — every claude-2.x and claude-3.x id 404s with not_found_error).
// Anthropic closed claude-sonnet-4-5 on Nov 30 2026 and names claude-sonnet-5-6
// as its replacement (platform.claude.com/docs/en/about-claude/model-deprecations).
const CURRENT_ANTHROPIC_DEFAULT_FAST = 'claude-haiku-4-5-20251001';
const CURRENT_ANTHROPIC_DEFAULT_SMART = 'claude-sonnet-5-6';
// Groq shut down cue's two old defaults on 2026-08-16 for free and developer
// keys (console.groq.com/docs/deprecations). qwen/qwen3.8-27b is open to free
// keys and reads pictures: cue sends the screen with every typed question.
const DEAD_GROQ_MODEL_RE = /^(?:llama-3\.1-8b-instant|llama-3\.3-70b-versatile)$/i;
const CURRENT_GROQ_DEFAULT = 'qwen/qwen3.8-27b';
const DEFAULT_MODELS = {
  cerebras: 'qwen-3.8-27b',
  openai: 'gpt-4o-mini',
  anthropic: CURRENT_ANTHROPIC_DEFAULT_FAST,
  gemini: CURRENT_GEMINI_DEFAULT,
  ollama: 'llama3.2',
  groq: CURRENT_GROQ_DEFAULT,
  minimax: 'MiniMax-M2.7',
  // deepseek-chat/deepseek-reasoner were retired 2026-07-24 and now 404; the
  // replacement aliases are deepseek-flash (non-thinking) and deepseek-v4-pro
  // (thinking), so those are the defaults used everywhere in this file.
  deepseek: 'deepseek-flash',
  atlascloud: 'google/gemini-3.1-flash-lite',
  azure: 'gpt-4o-mini',
  publik: publik.DEFAULT_MODELS.fast
};
const CEREBRAS_BASE_URL = 'https://api.cerebras.ai/v1';

// Gemini model ids that Google has since deprecated/retired (the 2.5 family
// went "no longer available to new users" in Sep 2026). A settings file saved
// before this fix can still have one of these persisted on disk, so
// resolveGeminiModel migrates them at read time rather than only fixing the
// default — otherwise an existing user would keep re-hitting the same 404
// forever.
const DEAD_GEMINI_MODEL_RE = /^gemini-(1\.0|1\.5|2\.0|2\.5)(?:-|$)/i;

// Single place that answers "which Gemini model should this request use?".
// Both the chat path (createLLM) and the transcription paths (src/stt.js,
// src/stt-streaming.js) go through here. STT used to skip this and hardcode
// the default instead, so a user who picked a working model in Settings still
// got 404s from a model they had never selected — the app reported a failure
// against a model id that appeared nowhere in their config.
function resolveGeminiModel(settings) {
  const s = settings || {};
  const tier = s.smart ? 'smart' : 'fast';
  const configured = ((s.models || {}).gemini || {})[tier];
  if (!configured || DEAD_GEMINI_MODEL_RE.test(configured)) return CURRENT_GEMINI_DEFAULT;
  return configured;
}

// Same self-heal, for Anthropic: matches every retired claude-2.x/claude-3.x
// id (including the "-latest" aliases), so a settings file saved back when
// claude-3-5-haiku-latest/claude-3-5-sonnet-latest were the shipped defaults
// (store.js's DEFAULTS.models.anthropic, before this fix) gets migrated to a
// live model on next read instead of permanently re-hitting the same 404.
// The same for the closed Sonnet 4, Sonnet 4.5, Opus 4 and Opus 4.1.
const DEAD_ANTHROPIC_MODEL_RE = /^claude-(?:2(?:\.\d+)?(?:-|$)|3-|(?:sonnet-4(?:-[05])?|opus-4(?:-[01])?)(?:-20\d{6})?$)/i;

// Same story for DeepSeek's retired chat/reasoner aliases — map each to its
// closest current replacement rather than collapsing both to one default.
const DEAD_DEEPSEEK_MODEL_RE = /^deepseek-(chat|reasoner)$/i;
const CURRENT_DEEPSEEK_FAST_DEFAULT = 'deepseek-flash';
const CURRENT_DEEPSEEK_SMART_DEFAULT = 'deepseek-v4-pro';

const PROVIDER_LABELS = { atlascloud: 'Atlas Cloud', azure: 'Azure AI Foundry', cerebras: 'Cerebras', openai: 'OpenAI', minimax: 'MiniMax', publik: publik.PROVIDER_LABEL, deepseek: 'DeepSeek' };

// DeepSeek is OpenAI-compatible and reuses the OpenAI screenshot/streaming path via baseURL.
const DEEPSEEK_BASE_URL = 'https://api.deepseek.com';

// Atlas Cloud is an OpenAI-compatible gateway with a single fixed endpoint, so it
// reuses the OpenAI screenshot/streaming path via baseURL. The default models
// accept image input, which the screenshot path needs.
const ATLASCLOUD_BASE_URL = 'https://api.atlascloud.ai/v1';

function normalizeProviderName(provider) {
  if (!provider) return 'provider';
  if (PROVIDER_LABELS[provider]) return PROVIDER_LABELS[provider];
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

// A 429 on its own says only "slow down" — it never says the account is out of
// credit. So quota exhaustion is recognised ONLY from an upstream body that
// actually claims it (OpenAI `insufficient_quota`, Gemini `RESOURCE_EXHAUSTED`,
// or plain "exceeded your current quota"/quota/billing wording); every other
// 429 is reported as the rate limit it is. Anthropic's API has no quota concept
// at all — every Anthropic 429 is a per-minute rate_limit_error whose envelope
// is {type:'error', error:{type:'rate_limit_error', message}} (SDKs expose the
// whole envelope as error.error, so the real type sits at error.error.error.type)
// — so under the old `status === 429` rule an Anthropic user could never avoid
// the false "free-tier quota exhausted" message.
function errorSignals(error) {
  const status = error && (error.status || error.statusCode || error.response?.status);
  const code = error && (error.code || error.error?.code);
  const upstreamType = error && (error.error?.error?.type || error.error?.type);
  const rawMessage = (error && (error.message || String(error))) || '';
  return { status, code, upstreamType, text: `${rawMessage} ${code || ''} ${upstreamType || ''}`.toLowerCase() };
}

// The two upstream codes that mean "this is a burst/per-minute limit", never
// "your account is empty".
function hasRateLimitSignal({ code, upstreamType }) {
  return code === 'rate_limit_exceeded' || upstreamType === 'rate_limit_error';
}

// Pulled out so both the LLM and STT error paths (llm.js and stt.js) agree on
// what counts as a quota failure instead of drifting independently.
function isQuotaError(error) {
  const signals = errorSignals(error);
  const { code, upstreamType, text } = signals;
  if (code === 'insufficient_quota' || code === 'RESOURCE_EXHAUSTED' ||
      upstreamType === 'insufficient_quota' || upstreamType === 'RESOURCE_EXHAUSTED') return true;
  if (hasRateLimitSignal(signals)) return false;
  return /insufficient_quota|resource_exhausted|exceeded your current quota|\bquota\b|\bbilling\b/i.test(text);
}

// Everything else that 429s (including a bare 429 with no body at all, which is
// what most providers send under load) is a rate limit, not exhaustion.
function isRateLimitError(error) {
  if (isQuotaError(error)) return false;
  const signals = errorSignals(error);
  const { status, code, text } = signals;
  return status === 429 || code === 429 || hasRateLimitSignal(signals) ||
    /\b429\b|too many requests|rate limit/i.test(text);
}

// An own provider refused the key itself: OpenAI/Groq/DeepSeek/Anthropic
// answer 401 ("Incorrect API key provided", invalid_api_key,
// authentication_error); Gemini answers 400 "API key not valid". A 403
// alone is not enough (it also means "no access to this model").
function isAuthError(error) {
  const status = error && (error.status || error.statusCode || error.response?.status);
  const code = error && (error.code || error.error?.code || error.error?.type);
  const rawMessage = (error && (error.message || String(error))) || '';
  const text = `${rawMessage} ${code || ''}`.toLowerCase();
  if (status === 401) return true;
  return /incorrect api key|invalid[ _-]?api[ _-]?key|invalid x-api-key|api key not valid|api_key_invalid|authentication_error/.test(text);
}

function isNotFoundError(error) {
  const status = error && (error.status || error.statusCode || error.response?.status);
  const code = error && (error.code || error.error?.code);
  const rawMessage = (error && (error.message || String(error))) || '';
  const text = `${rawMessage} ${status || ''} ${code || ''}`.toLowerCase();
  return status === 404 || code === 404 || /\b404\b|is not found for api version|model not found/i.test(text);
}

// Gemini 429 bodies often carry a google.rpc.RetryInfo detail like
// {"retryDelay":"38s"} inside the JSON error text. Not every quota error has
// one (OpenAI/Anthropic don't), so this is best-effort and returns null when
// absent instead of guessing a wait time.
function extractRetryDelaySeconds(rawMessage) {
  const match = /retryDelay\\*"?\s*:\s*\\*"?(\d+(?:\.\d+)?)\s*s/i.exec(String(rawMessage || ''));
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function formatRetryWait(seconds) {
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

// Google puts its own JSON into the error text of a 400, and for a stream its
// SDK packs that into a second JSON. The person gets one sentence with
// Google's words, never the JSON.
function plainGoogleRefusal(error) {
  const status = error && (error.status || error.statusCode);
  const raw = (error && error.message) || '';
  if (status !== 400 || !raw.includes('{')) return '';
  const inside = (text) => { try { return String(JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)).error.message || ''); } catch { return ''; /* not Google's JSON */ } };
  let message = inside(raw);
  message = inside(message) || message;
  message = message.trim().replace(/\.+$/, '');
  if (!message) return '';
  if (/location is not supported/i.test(message)) return 'Google does not offer the Gemini API in your country or region. Choose another provider in Settings.';
  return `Google did not accept this request: ${message}.`;
}

// Structured errors for publik so main.js can offer a button, not just a sentence.
function publikError(message, action) {
  const e = new Error(message);
  e.action = action || null;
  return e;
}

function isConnectionError(error) {
  const name = error && error.name;
  const text = (error && (error.message || String(error))) || '';
  return name === 'APIConnectionError' || name === 'APIConnectionTimeoutError' ||
    /fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|network|connection error|aborted/i.test(text);
}

// publik gateway failures, mapped BEFORE isQuotaError: its regex matches
// "billing"/"quota" in message text and the generic 429 copy tells the user to
// "add billing to your publik API account", which is wrong for publik. Reads
// the openai SDK's APIError shape (status, error = the envelope's inner
// object, headers) and falls through (null) for anything not publik-specific.
function describePublikError(error, model) {
  const status = error && (error.status || error.statusCode || error.response?.status);
  const body = error && (error.error || error.response?.data?.error || null);
  const headers = error && error.headers;
  const retryAfter = headers ? (typeof headers.get === 'function' ? headers.get('retry-after') : (headers['retry-after'] || headers['Retry-After'])) : null;
  if (!status && !isConnectionError(error)) return null;
  const described = publik.describeGatewayError({ status, body, model, retryAfter });
  return described ? publikError(described.message, described.action) : null;
}

// hasPicture: false when the request carried no picture, so that no answer from
// the server is ever explained by one.
function formatProviderErrorMessage(error, provider, model, { hasPicture = true } = {}) {
  // An empty or cut answer already carries its plain sentence (settleAnswer).
  if (error && error.emptyAnswer) return error;
  const label = normalizeProviderName(provider);
  const rawMessage = (error && (error.message || String(error))) || '';

  if (provider === PUBLIK_PROVIDER) {
    const described = describePublikError(error, model);
    if (described) return described;
  }

  // A bad own key: one plain sentence, never the provider's raw 401 (which
  // also echoes part of the key). main.js adds "Switch to publik" and
  // "Fix my key" (src/publik.js ownKeyFailedMessage).
  if (provider !== PUBLIK_PROVIDER && isAuthError(error)) {
    const failed = new Error(`Your ${label} key did not work.`);
    failed.ownKeyFailed = { provider, providerName: label };
    return failed;
  }

  if (isQuotaError(error)) {
    const retrySeconds = extractRetryDelaySeconds(rawMessage);
    const waitHint = retrySeconds ? ` Wait about ${formatRetryWait(retrySeconds)}` : ' Wait a moment';
    return `${label} free-tier quota exhausted (429 Too Many Requests).${waitHint} and try again, or add billing to your ${label} account. You can also switch providers or models in Settings.`;
  }

  if (isRateLimitError(error)) {
    const retrySeconds = extractRetryDelaySeconds(rawMessage);
    const waitHint = retrySeconds ? ` Wait about ${formatRetryWait(retrySeconds)}` : ' Wait a moment';
    return `${label} is rate-limiting requests right now (429 Too Many Requests).${waitHint} and try again — this is a temporary per-minute/request limit, not your account running out of credit.`;
  }

  if (isNotFoundError(error)) {
    const modelHint = model ? ` "${model}"` : '';
    return `${label} model${modelHint} is unavailable (404) — it may have been renamed, retired by the provider, or misspelled. Open Settings and pick a current model for ${label} (or clear the field to use cue's default), then try again.`;
  }

  if (hasPicture && provider !== PUBLIK_PROVIDER && isUnsupportedImageError(error)) {
    return unsupportedImageMessage(provider, model);
  }

  return (provider === 'gemini' && plainGoogleRefusal(error)) || rawMessage || 'Unknown LLM error.';
}

function sanitizeTurns(turns) {
  const valid = new Set(['user', 'assistant']);
  return (turns || []).filter(t => valid.has(t.role)).map(t => ({ role: t.role, text: String(t.text || '') }));
}

// MiniMax is OpenAI-compatible and exposes two regional gateways. MiniMax-M3
// accepts image input, so it reuses the OpenAI screenshot path via baseURL.
const MINIMAX_BASE_URLS = {
  global_en: 'https://api.minimax.io/v1',
  cn_zh: 'https://api.minimaxi.com/v1'
};

// Text-only models reject multipart [{type:'text'},{type:'image_url'}] arrays
// (Groq answers HTTP 400 "messages[1].content must be a string"). cue sends the
// screen with every typed question, so such a model failed on every question.
// Never send it a picture: ask without the picture, and tell the person which
// model can see one. Only a request that is nothing without its picture
// (needsPicture) stops with unsupportedImageError.
const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
// Groq opens new models that see pictures, so this names the ones that do not.
// Any other model gets the picture, and is asked again without it if its server
// refuses it (canAskAgain).
const GROQ_TEXT_ONLY_MODEL_RE = /^(?:[^/]+\/)?(?:gpt-oss|minimax-m2|llama-?3(?!\.2-(?:11|90)b)|qwen3-32b|qwen-qwq|kimi-k2|deepseek-r1|gemma2?-|mixtral|compound|allam)/i;
const MINIMAX_TEXT_ONLY_MODEL_RE = /^(?:minimax-m2(?:\.\d+)?|minimax-text|abab)/i;
const OPENAI_TEXT_ONLY_MODEL_RE = /^(?:gpt-3\.5|o1-(?:mini|preview)|o3-mini|text-|babbage-|davinci-)/i;
const CEREBRAS_TEXT_ONLY_MODEL_RE = /^(?:llama-?3\.[13]|gpt-oss|deepseek-r1|qwen-3-(?:32b|235b))/i;
const DEEPSEEK_TEXT_ONLY_MODEL_RE = /^deepseek-(?:v2|v3|r1|coder)(?:[-.]|$)/i;

const VISION_MODEL_SUGGESTIONS = {
  groq: CURRENT_GROQ_DEFAULT,
  minimax: 'MiniMax-M3',
  openai: 'gpt-4o-mini or gpt-4o',
  azure: 'gpt-4o-mini or gpt-4o',
  cerebras: 'qwen-3.8-27b or llama-3.2-11b-vision-instruct',
  deepseek: 'deepseek-flash or deepseek-v4-pro'
};

function groqAcceptsImages(model) {
  return !GROQ_TEXT_ONLY_MODEL_RE.test(String(model || '').trim());
}

function modelAcceptsImages(provider, model) {
  const m = String(model || '').trim();
  if (!m) return true;
  if (provider === 'groq') return groqAcceptsImages(m);
  if (provider === 'minimax') return !MINIMAX_TEXT_ONLY_MODEL_RE.test(m);
  if (provider === 'openai' || provider === 'azure') return !OPENAI_TEXT_ONLY_MODEL_RE.test(m);
  if (provider === 'cerebras') return !CEREBRAS_TEXT_ONLY_MODEL_RE.test(m);
  if (provider === 'deepseek') return !DEEPSEEK_TEXT_ONLY_MODEL_RE.test(m);
  return true;
}

function unsupportedImageMessage(provider, model) {
  const label = normalizeProviderName(provider);
  const modelHint = model ? ` "${model}"` : '';
  const suggestion = VISION_MODEL_SUGGESTIONS[provider];
  if (suggestion) {
    return `${label} model${modelHint} cannot see pictures or screenshots. Open Settings and switch to a vision model such as ${suggestion}, or choose a provider that supports images.`;
  }
  return `${label} model${modelHint} cannot see pictures or screenshots. Open Settings and switch to a vision-capable model or provider.`;
}

// What the person reads when the answer came without the picture.
function pictureLeftOutMessage(provider, model) {
  const label = normalizeProviderName(provider);
  const modelHint = model ? ` "${model}"` : '';
  const other = VISION_MODEL_SUGGESTIONS[provider] || 'a model that can see pictures';
  return `${label} model${modelHint} cannot see pictures, so it answered without your screen. For questions about the screen, switch to ${other} in Settings.`;
}

// Added to the instructions of a question whose picture was left out.
const NO_PICTURE_RULE = '\n\nYou have no picture of the screen this time. If the question needs the screen, say that you cannot see it. Never guess what is on it.';

function unsupportedImageError(provider, model) {
  const err = new Error(unsupportedImageMessage(provider, model));
  err.unsupportedImage = true;
  return err;
}

// A text-only model refuses a picture in one of two ways. Either it wants
// content as one string, and each server words that differently: "'messages.1.content' :
// value must be a string" (Groq), "messages[1].content must be a string",
// "'messages[1].content': expected a string, got an array instead." (OpenAI).
// "got null" is an empty message, not a picture.
const CONTENT_MUST_BE_STRING_RE = /\bcontent['"`]?\s*:?\s*(?:value\s+)?(?:must be|should be|expected)\s+a\s+(?:valid\s+)?string(?!,?\s+(?:but\s+)?got\s+null)/i;
// Or it says that it takes no pictures. An unsupported image format is another problem.
const NO_IMAGE_SUPPORT_RE = /does not support (?:image|images|vision|multimodal)\b(?!\s+format)|\b(?:images?|image_urls?|vision|multimodal)(?:\s+(?:inputs?|content|data|requests?|urls?))?\s+(?:(?:is|are)\s+)?not supported|missing data required for image input/i;

function isUnsupportedImageError(error) {
  const status = error && (error.status || error.statusCode || error.response?.status);
  if (status && status !== 400 && status !== 422) return false;
  const rawMessage = (error && (error.message || String(error))) || '';
  return CONTENT_MUST_BE_STRING_RE.test(rawMessage) || NO_IMAGE_SUPPORT_RE.test(rawMessage);
}

function stripDataUrl(dataUrl) {
  const m = /^data:(.+?);base64,(.*)$/s.exec(dataUrl || '');
  return m ? { mime: m[1], b64: m[2] } : null;
}

// What a stream that ends with no usable answer says, instead of a blank
// bubble. Reasoning models think inside the output cap: when the thinking
// uses it all, the stream ends with finish_reason "length" and no text
// (Cue audit 2026-11-04: 118 of 2,675 fast-tier answers came back empty).
const LENGTH_EMPTY_MESSAGE = 'No answer this time: the model used its whole length limit on thinking and wrote nothing. Ask again, or ask a shorter question. If it stays empty, choose another model in Settings.';
const EMPTY_ANSWER_MESSAGE = 'The model sent back an empty answer. Ask again.';
const LENGTH_CUT_NOTE = '\n\n(Cut off: the answer reached its length limit.)';
// A provider's safety filter (finish_reason "content_filter", Anthropic
// "refusal", Gemini SAFETY and its kin, or a known refusal sentence in the
// text) and Gemini's RECITATION filter. Only a clean stop is a whole answer;
// a stream that ends on an error or with no finish reason at all is
// incomplete too, and says so.
const FILTER_EMPTY_MESSAGE = "The AI provider's safety filter stopped this answer. Ask again with different words.";
const FILTER_CUT_NOTE = "\n\n(Incomplete: the AI provider's safety filter stopped this answer. Ask again with different words to get the rest.)";
const RECITATION_EMPTY_MESSAGE = 'The AI provider stopped this answer because it repeated published text. Ask again with different words.';
const RECITATION_CUT_NOTE = '\n\n(Incomplete: the AI provider stopped this answer because it repeated published text.)';
const INCOMPLETE_CUT_NOTE = '\n\n(Incomplete: the answer stopped before the model finished. Ask again to get the rest.)';

// Every stop reason cue knows, lower-cased: OpenAI-style finish_reason,
// Anthropic stop_reason, Gemini finishReason, and the end-of-turn words that
// own-key OpenAI-compatible servers send instead of "stop" (TGI "eos_token",
// llama.cpp/vLLM-style "eos", Anthropic-style "end_turn" and
// "stop_sequence" through a proxy, ...). Any other reason (error, OTHER,
// abort, ...) is 'incomplete'.
const CLEAN_STOPS = new Set([
  'stop', 'stopped', 'end_turn', 'end_of_turn', 'end', 'eos', 'eos_token', 'eot', 'eot_id', 'eog',
  'stop_sequence', 'stop_token', 'stop_word', 'tool_calls', 'tool_use', 'function_call',
  'complete', 'completed', 'finished', 'done'
]);
const LENGTH_STOPS = new Set(['length', 'max_tokens', 'max_output_tokens', 'max_length', 'max_new_tokens', 'limit', 'model_context_window_exceeded']);
const FILTER_STOPS = new Set(['content_filter', 'refusal', 'safety', 'prohibited_content', 'blocklist', 'spii', 'image_safety', 'image_prohibited_content']);
const RECITATION_STOPS = new Set(['recitation', 'image_recitation']);
// Gemini's "not set" value means the same as no reason at all.
const NO_REASON = new Set(['', 'finish_reason_unspecified']);

// evidence.cutShort: the stream itself shows that it did not reach its end
// (cue cancelled it; on publik, it closed before "data: [DONE]"; on
// Anthropic, no message_stop). A stream with no stop reason is incomplete
// only with such evidence: own-key servers that send no reason at all
// otherwise got "(Incomplete: ...)" on every answer.
function stopKind(reason, refused, evidence) {
  if (refused) return 'filter';
  const r = String(reason || '').toLowerCase();
  if (NO_REASON.has(r)) return evidence && evidence.cutShort ? 'incomplete' : 'clean';
  if (CLEAN_STOPS.has(r)) return 'clean';
  if (LENGTH_STOPS.has(r)) return 'length';
  if (FILTER_STOPS.has(r)) return 'filter';
  if (RECITATION_STOPS.has(r)) return 'recitation';
  return 'incomplete';
}

const EMPTY_MESSAGES = { length: LENGTH_EMPTY_MESSAGE, filter: FILTER_EMPTY_MESSAGE, recitation: RECITATION_EMPTY_MESSAGE };
const CUT_NOTES = { length: LENGTH_CUT_NOTE, filter: FILTER_CUT_NOTE, recitation: RECITATION_CUT_NOTE, incomplete: INCOMPLETE_CUT_NOTE };

function emptyAnswerError(kind, finishReason) {
  const error = new Error(EMPTY_MESSAGES[kind] || EMPTY_ANSWER_MESSAGE);
  error.emptyAnswer = true;
  error.filtered = kind === 'filter';
  error.stopKind = kind;
  error.finishReason = finishReason || null;
  return error;
}

// Refusal messages that a host streams as if they were the answer.
// publik-balanced (xiaomi/mimo-v2.6-pro, OpenRouter its only host) sometimes
// sends the first one as normal content, alone or glued to a partial answer
// mid-word ("...streaming of the ascendingThe request was rejected
// because..."), and then finish_reason "content_filter" (NitroAI smoke,
// 2026-11-05). Only provider messages are listed (the same list as NitroAI's
// src/lib/engine/refusal.ts), never "I can't help with that" phrases, which
// can be real content.
//   exact: the message word for word, case and spacing as the provider sends it.
//   start: the first words of it; every wording of that message starts so.
// Three rules (blind verifies of 3282584 and 992973d):
// - A clean stop is a whole answer. It counts as refused only when the WHOLE
//   answer is one of the exact messages (case-sensitive), with nothing but
//   closing punctuation around it. An answer that merely ends with similar
//   words ("...warn users that the output data may contain inappropriate
//   content.") is never cut, never labelled, never asked again.
// - A filter stop (content_filter, refusal, SAFETY, ...): the provider's
//   message is cut off from its start to the end of the text, whatever the
//   wording after it ("high-risk", "(request id: ...)", a double space, more
//   words, the same message twice), if that start is within the last
//   REFUSAL_WINDOW characters.
// - Any other stop (length, error, cut short, ...) keeps all of its text,
//   with its own note: "The request was rejected because the token
//   expired, ..." at the end of a length cut is content, not a refusal.
const REFUSALS = [
  // Xiaomi MiMo (publik-balanced, seen 2026-11-05); Moonshot uses the same words.
  { start: 'The request was rejected because', exact: ['The request was rejected because it was considered high risk'] },
  // Alibaba Qwen (DashScope "data_inspection_failed").
  { start: 'Input data may contain inappropriate content', exact: ['Input data may contain inappropriate content'] },
  { start: 'Output data may contain inappropriate content', exact: ['Output data may contain inappropriate content'] },
  // DeepSeek (publik-fast's fallback model).
  { start: 'Content Exists Risk', exact: ['Content Exists Risk'] },
  // Zhipu GLM (publik-fast = z-ai/glm-5.3-flash), code 1301: the whole
  // notice, or its first sentence alone.
  { start: '系统检测到输入或生成内容可能包含不安全或敏感内容', exact: ['系统检测到输入或生成内容可能包含不安全或敏感内容，请您避免输入易产生敏感内容的提示语，感谢您的配合。', '系统检测到输入或生成内容可能包含不安全或敏感内容'] }
];
const REFUSAL_SENTENCES = REFUSALS.flatMap((r) => r.exact);
// A provider's message (with its request id, a second copy, ...) is short;
// text that goes on longer than this after a "start" is content.
const REFUSAL_WINDOW = 240;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The whole answer is one or more exact messages, with only whitespace and
// closing punctuation around them.
const WHOLE_REFUSAL = new RegExp('^\\s*(?:(?:' +
  REFUSAL_SENTENCES.slice().sort((a, b) => b.length - a.length).map(escapeRe).join('|') +
  ')[\\s.。!！,，;；:："\'”’)\\]}]*)+$', 'u');

// Does text[i..] start with `start`? Case-sensitive; any run of whitespace
// counts as one space. 'full' (all of it), 'partial' (the text ends inside
// it: it could still grow into it), or null.
function startsAt(text, i, start) {
  let t = i;
  for (let k = 0; k < start.length; k++) {
    if (t >= text.length) return 'partial';
    if (start[k] === ' ') {
      if (!/\s/u.test(text[t])) return null;
      while (t < text.length && /\s/u.test(text[t])) t++;
    } else if (text[t] === start[k]) {
      t++;
    } else {
      return null;
    }
  }
  return 'full';
}

// Takes the streamed text piece by piece and gives back the text that is safe
// to show. From a refusal start in the last REFUSAL_WINDOW characters (a
// whole one, or one the text could still grow into, even glued mid-word to
// the last word), text is held until the stream ends; anything earlier
// streams at once. end(kind) gets the stop kind and applies the three rules
// above: it gives back the rest of the text, or the text before the refusal.
function refusalFilter(refusals = REFUSALS) {
  let text = '';
  let shown = 0;
  let refused = false;
  const from = () => Math.max(shown, text.length - REFUSAL_WINDOW);
  function startAt(i) {
    let found = null;
    for (const r of refusals) {
      const m = startsAt(text, i, r.start);
      if (m === 'full') return 'full';
      if (m) found = m;
    }
    return found;
  }
  // The first place text is held from (a full or a growing start), or the end.
  function holdFrom() {
    for (let i = from(); i < text.length; i++) if (startAt(i)) return i;
    return text.length;
  }
  // The first full refusal start that can still be cut off, or -1.
  function refusalFrom() {
    for (let i = from(); i < text.length; i++) if (startAt(i) === 'full') return i;
    return -1;
  }
  function release(to) {
    const out = text.slice(shown, to);
    shown = to;
    return out;
  }
  function drop(at) {
    refused = true;
    const out = release(at);
    shown = text.length;
    return out;
  }
  return {
    push(piece) {
      text += piece;
      return release(holdFrom());
    },
    end(kind = 'clean') {
      if (kind === 'clean') {
        // Only whitespace can have been shown before a whole-answer message.
        return WHOLE_REFUSAL.test(text) && !text.slice(0, shown).trim() ? drop(shown) : release(text.length);
      }
      if (kind !== 'filter') return release(text.length);
      const at = refusalFrom();
      return at < 0 ? release(text.length) : drop(at);
    },
    get refused() { return refused; }
  };
}

// The visible answer of one stream: every piece goes through the refusal
// filter, and only what passes reaches onToken. finish() takes the stream's
// stop reason (and evidence that it was cut short) and returns the shown
// text with its stop kind.
function answerText(onToken) {
  const filter = refusalFilter();
  let text = '';
  const emit = (piece) => { if (piece) { text += piece; onToken(piece); } };
  return {
    add(piece) { emit(filter.push(piece)); },
    finish(finishReason, evidence) {
      const kind = stopKind(finishReason, false, evidence);
      emit(filter.end(kind));
      return { text, kind: filter.refused ? 'filter' : kind, finishReason: finishReason || null };
    }
  };
}

// The end of a stream: never a blank answer, never a refusal sentence shown
// as the answer, and an answer that did not stop cleanly says why. lengthCut
// 'ellipsis' (slide captions, meeting notes) trims the cut text and ends it
// with "…" instead of a note.
function settleAnswer(answer, onToken, lengthCut) {
  const { text, kind, finishReason } = answer;
  if (!String(text || '').trim()) throw emptyAnswerError(kind, finishReason);
  if (kind === 'clean') return text;
  if (lengthCut === 'ellipsis') return trimCut(text) + '…';
  const note = CUT_NOTES[kind];
  onToken(note);
  return text + note;
}

// Smart plans 1,400 tokens, cue's longest answer. A cut answer of that length
// is long enough: it keeps its note, and cue does not pay for it again. One
// token is about 3 characters or more, or one Chinese, Japanese or Korean one.
const LONG_ENOUGH_TOKENS = 1400;
function longEnough(text) {
  const wide = (text.match(/[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/g) || []).length;
  return wide + (text.length - wide) / 3 >= LONG_ENOUGH_TOKENS;
}

// A cut caption ends without a dangling space, comma, colon or dash.
function trimCut(text) {
  return String(text).replace(/[\s,;:\-\u2013\u2014]+$/u, '');
}

// One streamed chunk: its text (if any) and its finish reason (if any).
// Every chunk counts as activity, reasoning-only ones included, so a model
// that thinks for a while is not taken for a stalled stream. onActivity gets
// the chunk's kind: 'text', 'thinking' (reasoning only) or 'other'. The
// reasoning text itself never leaves this function.
function readChunk(part, onActivity) {
  const choice = part && part.choices && part.choices[0];
  const delta = (choice && choice.delta) || {};
  const text = delta.content || '';
  const thinking = !text && !!(delta.reasoning || delta.reasoning_content ||
    (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length));
  if (typeof onActivity === 'function') {
    try { onActivity(text ? 'text' : thinking ? 'thinking' : 'other'); } catch { /* a watchdog hook must never break the answer */ }
  }
  return { text, finish: (choice && choice.finish_reason) || '' };
}

// SDK request options that carry cue's cancel signal (none: SDK defaults).
function requestOptions(signal) {
  return signal ? { signal } : undefined;
}

// A request with room to think can meet a limit that the plain cap passes. The
// SDK answers a 429 by waiting and sending the same request two times more, so
// this fetch tells it not to: canAskAgain then asks with the plain cap at once.
async function refuseFast(input, init) {
  const res = await fetch(input, init);
  if (res.status !== 429) return res;
  const headers = new Headers(res.headers);
  headers.set('x-should-retry', 'false');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

// publik (OpenRouter behind it) always ends a stream with a finish reason and
// "data: [DONE]". The SDK hides [DONE], so this fetch passes the bytes
// through unchanged and notes whether it came. A stream that closed before
// [DONE] came was cut short.
function doneWatcher() {
  const seen = { done: false };
  const watchedFetch = async (input, init) => {
    const res = await fetch(input, init);
    if (!res.ok || !res.body || !/event-stream/i.test(res.headers.get('content-type') || '')) return res;
    const decoder = new TextDecoder();
    let tail = '\n'; // the stream starts at a line start
    const watch = new TransformStream({
      transform(chunk, controller) {
        const s = tail + decoder.decode(chunk, { stream: true });
        if (/\ndata: ?\[DONE\]/.test(s)) seen.done = true;
        tail = s.slice(-16);
        controller.enqueue(chunk);
      }
    });
    return new Response(res.body.pipeThrough(watch), { status: res.status, statusText: res.statusText, headers: res.headers });
  };
  return { seen, fetch: watchedFetch };
}

async function streamOpenAI({ apiKey, baseURL, model, system, turns, imageDataUrl, maxTokens, useMaxCompletionTokens, onToken, onActivity, onResponse, lengthCut, signal, watchDone, extraRoom }) {
  const OpenAI = require('openai');
  const watcher = watchDone ? doneWatcher() : null;
  const ownFetch = watcher ? watcher.fetch : extraRoom ? refuseFast : null;
  const client = new OpenAI({ apiKey, ...(baseURL ? { baseURL } : {}), ...(ownFetch ? { fetch: ownFetch } : {}) });
  const messages = [{ role: 'system', content: system }];
  turns.forEach((t, i) => {
    const last = i === turns.length - 1;
    if (last && imageDataUrl && t.role === 'user') {
      messages.push({
        role: 'user', content: [
          { type: 'text', text: t.text },
          { type: 'image_url', image_url: { url: imageDataUrl } }
        ]
      });
    } else {
      messages.push({ role: t.role, content: t.text });
    }
  });
  // signal: when cue stops waiting (watchdog, caption timer), the request is
  // cancelled too, so the provider stops generating and billing it.
  const tokenCap = useMaxCompletionTokens ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens };
  const pending = client.chat.completions.create({ model, messages, stream: true, ...tokenCap }, requestOptions(signal));
  let stream;
  if (typeof onResponse === 'function' && pending && typeof pending.withResponse === 'function') {
    // The gateway stamps x-publik-* headers at admission; hand the raw
    // Response to the caller so the balance line can move before settlement.
    const { data, response } = await pending.withResponse();
    try { onResponse(response); } catch { /* a display hook must never break the answer */ }
    stream = data;
  } else {
    stream = await pending;
  }
  const answer = answerText(onToken);
  let finish = '';
  for await (const part of stream) {
    const chunk = readChunk(part, onActivity);
    if (chunk.text) answer.add(chunk.text);
    if (chunk.finish) finish = chunk.finish;
  }
  const cutShort = !!(signal && signal.aborted) || !!(watcher && !watcher.seen.done);
  return settleAnswer(answer.finish(finish, { cutShort }), onToken, lengthCut);
}

// Azure AI Foundry Models API (cognitiveservices.azure.com hosts) lives under
// {endpoint}/openai/v1 and authenticates with the `api-key` header.
function normalizeAzureBaseURL(raw) {
  let u = String(raw || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  if (!u) return '';
  if (/cognitiveservices\.azure\.com/i.test(u) && !/\/openai\/v1$/i.test(u)) {
    u += '/openai/v1';
  }
  return u;
}

async function streamAzure({ apiKey, model, system, turns, imageDataUrl, maxTokens, onToken, onActivity, endpoint, lengthCut, signal, extraRoom }) {
  const url = normalizeAzureBaseURL(endpoint);
  if (!url) throw new Error('Missing Azure endpoint. Add your Azure AI Foundry or Azure OpenAI endpoint in Settings.');
  const messages = [{ role: 'system', content: system }];
  turns.forEach((t, i) => {
    const last = i === turns.length - 1;
    if (last && imageDataUrl && t.role === 'user') {
      messages.push({ role: 'user', content: [
        { type: 'text', text: t.text },
        { type: 'image_url', image_url: { url: imageDataUrl } }
      ] });
    } else {
      messages.push({ role: t.role, content: t.text });
    }
  });
  const OpenAI = require('openai');
  let client;
  if (/openai\.azure\.com/i.test(url)) {
    client = new OpenAI.AzureOpenAI({ endpoint: url.replace(/\/openai$/i, ''), apiKey, apiVersion: '2024-10-21', ...(extraRoom ? { fetch: refuseFast } : {}) });
  } else {
    // Foundry / OpenAI-compatible base: force the `api-key` header and drop the
    // Authorization header the SDK adds by default (those hosts don't take a Bearer key).
    const azureFetch = async (input, init) => {
      const headers = new Headers(init && init.headers);
      headers.set('api-key', apiKey);
      headers.delete('authorization');
      return (extraRoom ? refuseFast : fetch)(input, { ...init, headers });
    };
    client = new OpenAI({ baseURL: url, apiKey, fetch: azureFetch });
  }
  const stream = await client.chat.completions.create({ model, messages, stream: true, max_completion_tokens: maxTokens }, requestOptions(signal));
  const answer = answerText(onToken);
  let finish = '';
  for await (const part of stream) {
    const chunk = readChunk(part, onActivity);
    if (chunk.text) answer.add(chunk.text);
    if (chunk.finish) finish = chunk.finish;
  }
  return settleAnswer(answer.finish(finish, { cutShort: !!(signal && signal.aborted) }), onToken, lengthCut);
}

async function streamAnthropic({ apiKey, model, system, turns, imageDataUrl, maxTokens, onToken, onActivity, lengthCut, signal }) {
  const Anthropic = require('@anthropic-ai/sdk');
  // Claude 5 thinks and sends no text of it, only "ping" events, and the SDK
  // hides those. So every piece of the stream counts as a sign of life.
  let thinking = false;
  const alive = () => { try { if (typeof onActivity === 'function') onActivity(thinking ? 'thinking' : 'other'); } catch { /* a watchdog hook must never break the answer */ } };
  const watchedFetch = async (input, init) => {
    const res = await fetch(input, init);
    if (!res.ok || !res.body) return res;
    const watch = new TransformStream({ transform(piece, controller) { alive(); controller.enqueue(piece); } });
    return new Response(res.body.pipeThrough(watch), { status: res.status, statusText: res.statusText, headers: res.headers });
  };
  const client = new Anthropic({ apiKey, fetch: watchedFetch });
  const messages = turns.map((t, i) => {
    const last = i === turns.length - 1;
    if (last && imageDataUrl && t.role === 'user') {
      const img = stripDataUrl(imageDataUrl);
      const content = [];
      if (img) content.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.b64 } });
      content.push({ type: 'text', text: t.text });
      return { role: 'user', content };
    }
    return { role: t.role, content: t.text };
  });
  const stream = await client.messages.create({ model, max_tokens: maxTokens, system, messages, stream: true }, requestOptions(signal));
  // stop_reason comes in the message_delta event: end_turn, max_tokens,
  // refusal, ... The stream ends with message_stop: without it (and with no
  // stop_reason) it did not finish.
  const answer = answerText(onToken);
  let stop = '';
  let ended = false;
  for await (const ev of stream) {
    if (ev.type === 'content_block_start') { thinking = !!ev.content_block && ev.content_block.type === 'thinking'; alive(); }
    if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') answer.add(ev.delta.text);
    else if (ev.type === 'message_delta' && ev.delta && ev.delta.stop_reason) stop = ev.delta.stop_reason;
    else if (ev.type === 'message_stop') ended = true;
  }
  return settleAnswer(answer.finish(stop, { cutShort: !ended || !!(signal && signal.aborted) }), onToken, lengthCut);
}

// Gemini 3.x counts its internal "thinking" tokens against maxOutputTokens, so
// a 700-token cap was mostly eaten by reasoning and the visible answer came
// back truncated mid-sentence (measured: 3.8-flash spends ~390 thinking tokens
// on a short notes prompt by default). Fast tier: thinkingLevel "low", which
// on flash means no thinking at all (0 thought tokens, ~3x faster). Smart tier:
// leave the model's default reasoning alone. Either way, give the cap headroom
// for thoughts so the visible budget is what maxTokens says.
// (thinkingBudget: 0 is rejected by pro models and "minimal" by flash, so
// "low" is the one setting that works across the family.)
const GEMINI_THINKING_HEADROOM = { fast: 1024, smart: 4096 };
function geminiGenerationConfig({ system, maxTokens, thinking }) {
  const config = {
    systemInstruction: system,
    maxOutputTokens: maxTokens + (thinking ? GEMINI_THINKING_HEADROOM.smart : GEMINI_THINKING_HEADROOM.fast)
  };
  if (!thinking) config.thinkingConfig = { thinkingLevel: 'low' };
  return config;
}

async function streamGemini({ apiKey, model, system, turns, imageDataUrl, maxTokens, thinking, onToken, lengthCut, signal }) {
  const { GoogleGenAI } = require('@google/genai');
  const ai = new GoogleGenAI({ apiKey });
  const contents = turns.map((t, i) => {
    const last = i === turns.length - 1;
    const parts = [{ text: t.text }];
    if (last && imageDataUrl && t.role === 'user') {
      const img = stripDataUrl(imageDataUrl);
      if (img) parts.push({ inlineData: { mimeType: img.mime, data: img.b64 } });
    }
    return { role: t.role === 'assistant' ? 'model' : 'user', parts };
  });
  const config = geminiGenerationConfig({ system, maxTokens, thinking });
  if (signal) config.abortSignal = signal;
  let stream;
  try {
    stream = await ai.models.generateContentStream({ model, contents, config });
  } catch (e) {
    // A model that predates thinkingLevel (or a custom id that rejects it)
    // should still answer: retry once without the thinking setting.
    if (!config.thinkingConfig || !/thinking/i.test((e && e.message) || '')) throw e;
    delete config.thinkingConfig;
    stream = await ai.models.generateContentStream({ model, contents, config });
  }
  // finishReason comes on the last candidate: STOP, MAX_TOKENS, SAFETY,
  // RECITATION, ... A blocked prompt has no candidate, only
  // promptFeedback.blockReason: the safety filter stopped it.
  const answer = answerText(onToken);
  let stop = '';
  for await (const chunk of stream) {
    const t = chunk && chunk.text;
    if (t) answer.add(t);
    const candidate = chunk && Array.isArray(chunk.candidates) ? chunk.candidates[0] : null;
    if (candidate && candidate.finishReason) stop = candidate.finishReason;
    else if (!stop && chunk && chunk.promptFeedback && chunk.promptFeedback.blockReason) stop = 'SAFETY';
  }
  return settleAnswer(answer.finish(stop, { cutShort: !!(signal && signal.aborted) }), onToken, lengthCut);
}

async function streamOllama({ apiKey, model, system, turns, imageDataUrl, maxTokens, onToken, onActivity, signal }) {
  const baseUrl = apiKey || 'http://localhost:11434';
  const url = `${baseUrl.replace(/\/$/, '')}/api/chat`;

  const messages = [{ role: 'system', content: system }];
  turns.forEach((t, i) => {
    const last = i === turns.length - 1;
    if (last && imageDataUrl && t.role === 'user') {
      const img = stripDataUrl(imageDataUrl);
      if (img) {
        messages.push({ role: 'user', content: t.text, images: [img.b64] });
      } else {
        messages.push({ role: 'user', content: t.text });
      }
    } else {
      messages.push({ role: t.role, content: t.text });
    }
  });

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, stream: true }),
      ...(signal ? { signal } : {})
    });
  } catch (err) {
    throw new Error(`Ollama fetch failed: ${err.message}. Is Ollama running at ${baseUrl}?`);
  }

  if (!response.ok) {
    let detail = '';
    try { detail = await response.text(); } catch (_) { /* body unreadable */ }
    // A text-only model (qwen3:0.6b, llama3, ...) answers 400 "does not support
    // multimodal requests" when the screenshot is attached.
    if (response.status === 400 && messages.some((m) => m.images) && /multimodal|image|vision/i.test(detail)) throw unsupportedImageError('ollama', model);
    throw new Error(`Ollama API error: ${response.status} ${response.statusText}${detail ? ` - ${detail.slice(0, 300)}` : ''}`);
  }

  const decoder = new TextDecoder();
  let full = '';
  let buffer = '';
  const handleOllamaData = (data) => {
    if (data && data.message && data.message.content) {
      if (typeof onActivity === 'function') { try { onActivity('text'); } catch {} }
      full += data.message.content;
      onToken(data.message.content);
    } else if (data && data.message && data.message.thinking) {
      if (typeof onActivity === 'function') { try { onActivity('thinking'); } catch {} }
    }
  };
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop(); // keep incomplete line
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        handleOllamaData(JSON.parse(line));
      } catch (e) {
        // ignore
      }
    }
  }
  if (buffer.trim()) {
    try {
      handleOllamaData(JSON.parse(buffer));
    } catch (e) { }
  }
  return full;
}

// publik's tiers are reasoning models, and the thinking counts inside the
// output cap. A 700-token cap was often all thinking: 118 of 2,675 fast-tier
// answers came back empty (output 700, reasoning 700), and on 0.2.10 one
// screenshot answer in five was cut at 700 (prod audit 2026-11-04). As with
// Gemini above, the cap gets headroom for thoughts, so maxTokens stays the
// visible budget. Prod reasoning on these models: publik-fast p99 628 and max
// 960 tokens; publik-balanced p95 1,013 and p99 2,691. So publik-fast gets
// 2,048 tokens of room, and every other publik call (publik-balanced: Smart,
// and screenshot questions on the fast tier) gets 4,096. The user pays for
// the tokens used, not for the cap.
const PUBLIK_THINKING_HEADROOM = { fast: 2048, smart: 4096 };
function publikOutputCap(visibleTokens, model) {
  const room = model === publik.DEFAULT_MODELS.fast ? PUBLIK_THINKING_HEADROOM.fast : PUBLIK_THINKING_HEADROOM.smart;
  return visibleTokens + room;
}

// Own-key reasoning models count thinking tokens inside the output cap too:
// - openai / azure: o1, o3, o4, gpt-5+ count hidden reasoning tokens inside
//   max_completion_tokens (and OpenAI rejects legacy max_tokens on them).
// - deepseek, groq, cerebras, minimax, custom: thinking models count reasoning
//   and visible tokens together inside max_tokens. On OpenRouter most
//   Gemini 3 and 4, Claude 5 and Grok 4 models think when the request has no
//   reasoning field (openrouter.ai/api/v1/models, "reasoning", 2026-12-28).
//   Not grok-4.20 and not Gemini 2.5 Flash Lite and Image, or Gemini 1 and 2.0.
// - anthropic: up to Claude 4, thinking is off when no thinking object is sent.
//   Claude 5 models think without it, inside max_tokens.
// - gemini: already handled by geminiGenerationConfig (maxOutputTokens).
// - ollama: streamOllama omits num_predict, so cue does not cap local reasoning.
// Ordinary non-thinking models keep their exact visible cap so short answers
// do not become longer or cost more.
const OPENAI_COMPLETION_TOKENS_MODEL_RE = /^(?:o[134](?:[-.]|$)|gpt-[5-9](?:[-.]|$))/i;
const NON_THINKING_VARIANT_RE = /(?:^|[-_.])(?:chat|non-?thinking)(?:[-_.]|$)/i;
const INSTRUCT_VARIANT_RE = /(?:^|[-_.])instruct(?:[-_.]|$)/i;
const EXPLICIT_THINKING_TAG_RE = /(?:^|[-_.])(?:thinking|reasoner|reasoning|qwq|r1)(?:[-_.:]|$)/i;
const THINKING_FAMILY_RE = /^(?:o[134](?:[-.]|$)|gpt-[5-9](?:[-.]|$)|gpt-oss(?:[-.]|$)|deepseek-(?:v4-pro|r1|reasoner)(?:[-.]|$)|qwen-?3(?:\.\d+)?(?:[-.:]|$)|minimax-m[1-9](?:[.-]|$)|(?:zai-)?glm-(?:4\.[5-9]|[5-9])(?:[-.]|$)|mimo-v2(?:[-.]|$)|magistral(?:[-.]|$)|muse-spark(?:[-.]|$)|gemini(?!-(?:(?:flash-|pro-)?1\.[05]|2\.0|2\.5-flash-(?:lite|image)))(?:[-.]|$)|claude-(?:[a-z]+-)?(?:[5-9]|latest)(?:[-.]|$)|grok-(?!4\.20(?:-(?!multi)|$))(?:[4-9]|latest)(?:[-.]|$))/i;

// The name without its maker or path ("google/", "openrouter/google/") and
// without an OpenRouter preset ("openai/gpt-5-mini@preset/mail"). A
// suffix (":free", ":thinking", ":8b") counts as one more part of the name.
function bareModelId(model) {
  return String(model || '').trim().toLowerCase().replace(/(.)@.*$/, '$1').replace(/\/+$/, '').replace(/^.*\//, '').replace(/:/g, '-');
}

function usesMaxCompletionTokens(provider, model) {
  if (provider === 'azure') return true;
  if (provider !== 'openai') return false;
  return OPENAI_COMPLETION_TOKENS_MODEL_RE.test(bareModelId(model));
}

// Groq runs Qwen 3.8 without thinking unless reasoning_effort asks for it
// (console.groq.com/docs/reasoning), and cue never does.
const GROQ_QUIET_MODEL_RE = /^qwen-?3\.8/i;

function isThinkingModel(provider, model) {
  if (provider === PUBLIK_PROVIDER) return true;
  if (provider === 'gemini') return true;
  if (provider === 'ollama') return false;
  const bare = bareModelId(model);
  if (provider === 'anthropic') return /^claude-(?:[a-z]+-)?[5-9](?:[-.]|$)/.test(bare);
  if (!bare) return false;
  if (provider === 'groq' && GROQ_QUIET_MODEL_RE.test(bare)) return false;
  if (NON_THINKING_VARIANT_RE.test(bare)) return false;
  if (EXPLICIT_THINKING_TAG_RE.test(bare)) return true;
  if (INSTRUCT_VARIANT_RE.test(bare)) return false;
  return THINKING_FAMILY_RE.test(bare);
}

// A free Groq key has 8,000 tokens a minute on every thinking model
// (console.groq.com/docs/rate-limits): there the smaller room is used always.
function ownKeyOutputCap(visibleTokens, { provider, model, smart, hasImage, thinks }) {
  if (!thinks && !isThinkingModel(provider, model)) return visibleTokens;
  const room = (smart || hasImage) && provider !== 'groq' ? PUBLIK_THINKING_HEADROOM.smart : PUBLIK_THINKING_HEADROOM.fast;
  return visibleTokens + room;
}

// The server refused a request that the plain cap can pass. Every 429 counts:
// the next request gets the SDK's own waits again. The others name the cap:
// "Request too large for model ... on tokens per minute (TPM): Limit 8000, Requested 9120" (Groq, 413),
// "You requested up to 2748 tokens, but can only afford 2100" (OpenRouter, 402),
// "This model's maximum context length is 4096 tokens ..." (vLLM, 400; it can
// send that outside "error", and the SDK then says "status code (no body)").
const ROOM_REFUSED_RE = /tokens per minute|\bTPM\b|request too large|can only afford|max_(?:completion_)?tokens|context (?:length|window)|status code \(no body\)/i;
function isRoomRefusal(error, provider) {
  const status = error && (error.status || error.statusCode);
  if (status === 429) return provider !== 'anthropic'; // its SDK has waited and asked two times more already
  return [400, 402, 413, 422].includes(status) && ROOM_REFUSED_RE.test(error.message || '');
}

// A Custom server can be in front of a model that refuses max_tokens (gpt-5,
// o1, o3, o4: issue 63), or be an old one that knows only max_tokens. So cue
// sends max_tokens, and changes the field when the server's error names it. The
// answer is kept for this address and model until cue quits.
const customCompletionCap = new Map();
// An own name can hide a thinking model (gpt-5 as an Azure deployment or a
// server's alias). Once it shows itself it gets room to think until cue quits:
// its server asks for max_completion_tokens, or its answer is all thinking.
const learnedThinking = new Set();
const REFUSED_FIELD_RE = /unsupported|not supported|unrecognized|unknown|unexpected|not permitted|not allowed/i;
function isTokenFieldRefusal(error, field) {
  const status = error && (error.status || error.statusCode);
  const message = (error && error.message) || '';
  return [400, 422].includes(status) && new RegExp(`\\b${field}\\b`).test(message) && REFUSED_FIELD_RE.test(message);
}

// cue sends no reasoning_effort, so every publik tier thinks at the gateway's
// default (publik-fast "low", publik-balanced and publik-smart "medium"), as
// in 0.2.12. Live on publik-balanced (xiaomi/mimo-v2.6-pro), 2026-11-05:
// "low" thought as much as "medium" (1,183 vs 1,174 reasoning tokens on the
// same code question), and "none" answered fast but got multi-step questions
// wrong (9 of 16 right against 15 of 15: a stacked discount, a time-zone
// invite, a binary-search bug). Users say these answers out loud, so a
// screenshot question keeps its thinking.

// The publik model a screenshot question uses. On the smart tier that is the
// model already chosen. On the fast tier it is the smart alias (the user's
// Smart field, else the provisioning response's, else publik-balanced),
// unless the user typed their own Fast model: an explicit choice stands.
function publikVisionModel(settings, fastOrSmartModel) {
  if (settings.smart) return fastOrSmartModel;
  const tierModels = (settings.models || {})[PUBLIK_PROVIDER] || {};
  const fast = String(tierModels.fast || '').trim();
  if (fast && !publik.TIER_NAMES.includes(fast)) return fastOrSmartModel;
  return String(tierModels.smart || '').trim() || publik.DEFAULT_MODELS.smart;
}

// Gemini's SDK does not repeat a 429 by itself (the OpenAI and Anthropic SDKs
// do). Its error names the wait; a long one is told to the person instead.
const MAX_WAITS = 2;
const MAX_WAIT_SECONDS = 20; // under main.js's 25 s watchdog
function namedWaitSeconds(error) {
  // A used-up day also comes with a short wait, but no wait of this size helps.
  if ((error && error.status) !== 429 || /PerDay/i.test(error.message || '')) return 0;
  const seconds = extractRetryDelaySeconds(error.message);
  return seconds && seconds <= MAX_WAIT_SECONDS ? seconds : 0;
}
function pause(ms, signal) {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(done, ms);
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

function createLLM(settings) {
  const provider = settings.provider;
  const keys = settings.apiKeys || {};
  let apiKey = keys[provider];
  let baseURL = '';
  let configurationError = '';
  let missingKey = false;
  const tier = settings.smart ? 'smart' : 'fast';
  const models = settings.models || {};
  let model = (models[provider] || {})[tier];
  if (provider === 'gemini') {
    model = resolveGeminiModel(settings);
  }
  if (provider === PUBLIK_PROVIDER && !model) model = publik.DEFAULT_MODELS[tier];
  if (provider === 'anthropic' && DEAD_ANTHROPIC_MODEL_RE.test(model || '')) {
    model = tier === 'smart' ? CURRENT_ANTHROPIC_DEFAULT_SMART : CURRENT_ANTHROPIC_DEFAULT_FAST;
  }
  if (provider === 'deepseek' && DEAD_DEEPSEEK_MODEL_RE.test(model || '')) {
    model = /reasoner/i.test(model) ? CURRENT_DEEPSEEK_SMART_DEFAULT : CURRENT_DEEPSEEK_FAST_DEFAULT;
  }
  if (provider === 'groq' && DEAD_GROQ_MODEL_RE.test(model || '')) model = CURRENT_GROQ_DEFAULT;
  if (!model) model = DEFAULT_MODELS[provider] || '';
  const minimaxRegion = settings.minimaxRegion || 'global_en';
  const endpoint = settings.azureEndpoint || '';

  if (provider === PUBLIK_PROVIDER) {
    // The packaged-build default: an OpenAI-compatible endpoint with a fixed
    // base URL (the provisioning response's, else the build's) and the key the
    // install minted. Never settings.baseUrl — that is the user's Custom slot.
    const base = (settings.publik && settings.publik.baseUrl) || publik.DEFAULT_BASE_URL;
    try {
      baseURL = createCompatibleClientOptions(apiKey, base).baseURL;
    } catch (error) {
      configurationError = error.message;
    }
    if (!apiKey) configurationError = 'Sign in with publik to start. cue runs on your publik balance, so you need no API key.';
  } else if (provider === CUSTOM_PROVIDER) {
    try {
      const clientOptions = createCompatibleClientOptions(apiKey, settings.baseUrl);
      apiKey = clientOptions.apiKey;
      baseURL = clientOptions.baseURL;
    } catch (error) {
      configurationError = error.message;
    }
    if (!model && !configurationError) {
      configurationError = 'Set a Fast or Smart model for the Custom provider.';
    }
  } else if (provider !== 'ollama' && !apiKey) {
    // Ollama is a local server: the field holds a URL, and no key is required.
    configurationError = `Add your ${normalizeProviderName(provider)} key in Settings.`;
    missingKey = true;
  }

  // Azure needs a second credential: the resource endpoint.
  if (!configurationError && provider === 'azure' && !endpoint) {
    configurationError = 'Add your Azure AI Foundry endpoint in Settings.';
  }

  const ready = !configurationError && !!model;
  const maxTokens = settings.smart ? 1400 : 700;
  // publik's fast tier encodes a screenshot too coarsely to read a real
  // screen (smoke test 2026-11-02: it named "Jira" and "Itch.io" for a
  // LinkedIn page, from ~20-40 image tokens, while publik-balanced read it
  // right). A question that carries a screenshot goes to the smart alias;
  // text-only questions stay on the fast tier.
  const visionModel = provider === PUBLIK_PROVIDER ? publikVisionModel(settings, model) : model;

  return {
    provider, model, visionModel, apiKey, baseURL,
    ready,
    configurationError,
    missingKey,
    providerName: normalizeProviderName(provider),
    async stream(params) {
      if (!ready) throw new Error(configurationError || `Complete the ${provider} provider settings.`);
      const useModel = params && params.imageDataUrl ? visionModel : model;
      const args = { apiKey, baseURL, endpoint, model: useModel, maxTokens, thinking: !!settings.smart, ...params, turns: sanitizeTurns(params.turns) };
      // An explicit maxTokens: undefined (or any non-number) falls back to the
      // default cap; it must never reach the request as NaN.
      if (!(Number.isFinite(args.maxTokens) && args.maxTokens > 0)) args.maxTokens = maxTokens;
      const visibleTokens = args.maxTokens;
      const setCap = () => {
        if (provider === PUBLIK_PROVIDER) args.maxTokens = publikOutputCap(visibleTokens, useModel);
        else if (provider !== 'gemini') {
          args.maxTokens = ownKeyOutputCap(visibleTokens, { provider, model: useModel, smart: !!settings.smart, hasImage: !!args.imageDataUrl, thinks: learnedThinking.has(thinkKey) });
        }
      };
      // Own keys: the request carries no publik-only fields.
      if (provider === PUBLIK_PROVIDER) args.watchDone = true;
      else delete args.watchDone;
      if (provider === 'openai' && usesMaxCompletionTokens(provider, useModel)) args.useMaxCompletionTokens = true;
      const capKey = provider === CUSTOM_PROVIDER ? JSON.stringify([baseURL, useModel]) : '';
      const thinkKey = JSON.stringify([provider, baseURL || endpoint, useModel]);
      if (capKey) args.useMaxCompletionTokens = customCompletionCap.get(capKey) === true;
      let fieldChanged = false;
      const leavePictureOut = () => {
        args.imageDataUrl = null;
        args.system = (args.system || '') + NO_PICTURE_RULE;
        if (typeof args.onPictureDropped === 'function') {
          try { args.onPictureDropped({ message: pictureLeftOutMessage(provider, useModel) }); } catch { /* a notice must never break the answer */ }
        }
      };
      if (args.imageDataUrl && !modelAcceptsImages(provider, useModel)) {
        if (args.needsPicture) throw unsupportedImageError(provider, useModel);
        leavePictureOut();
      }
      setCap();
      let wrote = false;
      const { onToken } = args;
      args.onToken = (t) => { wrote = true; if (typeof onToken === 'function') onToken(t); };
      // An own-key server that refused the request before any text gets it once
      // more without the part that it named: the picture, or the room to think.
      // A Custom server that refused the name of the cap gets the other name.
      const canAskAgain = (error) => {
        if (provider === PUBLIK_PROVIDER || wrote || (args.signal && args.signal.aborted)) return false;
        if (args.imageDataUrl && !args.needsPicture && ((error && error.unsupportedImage) || isUnsupportedImageError(error))) {
          leavePictureOut();
          return true;
        }
        // Before the room check: that one matches "max_tokens" too.
        if (capKey && !fieldChanged && isTokenFieldRefusal(error, args.useMaxCompletionTokens ? 'max_completion_tokens' : 'max_tokens')) {
          fieldChanged = true;
          args.useMaxCompletionTokens = !args.useMaxCompletionTokens;
          customCompletionCap.set(capKey, args.useMaxCompletionTokens);
          if (args.useMaxCompletionTokens) { learnedThinking.add(thinkKey); setCap(); }
          return true;
        }
        const bothNamesRefused = fieldChanged && isTokenFieldRefusal(error, args.useMaxCompletionTokens ? 'max_completion_tokens' : 'max_tokens');
        if (!askedForMore && args.maxTokens > visibleTokens && !bothNamesRefused && isRoomRefusal(error, provider)) {
          args.maxTokens = visibleTokens;
          return true;
        }
        return false;
      };
      // publik branches return an Error carrying `.action`; the string
      // branches keep working unchanged.
      const wrap = (error, failedModel) => {
        const hasPicture = !!args.imageDataUrl;
        const wrapped = formatProviderErrorMessage(error, provider, failedModel, { hasPicture });
        const err = wrapped instanceof Error ? wrapped : new Error(wrapped);
        if (hasPicture && provider !== PUBLIK_PROVIDER && (error.unsupportedImage || isUnsupportedImageError(error))) err.unsupportedImage = true;
        // For the event log and a bug report: the kind of the error, never its text (main.js runFeature).
        const status = error && (error.status || error.statusCode);
        err.kind = status ? `http_${status}` : (error && (error.code || error.name)) || null;
        return err;
      };
      // Why the answer takes longer. A notice must never break the answer.
      const say = (message) => { try { if (typeof args.onAskAgain === 'function') args.onAskAgain({ message }); } catch { /* only a notice */ } };
      let waits = 0;
      let askedForMore = false; // the request with more room is the last one, whatever it brings
      const answer = async () => {
        for (;;) {
          try {
            return await streamWith(provider, { ...args, extraRoom: provider !== PUBLIK_PROVIDER && args.maxTokens > visibleTokens }, minimaxRegion);
          } catch (error) {
            if (canAskAgain(error)) continue;
            const seconds = provider === 'gemini' && !wrote && waits < MAX_WAITS ? namedWaitSeconds(error) : 0;
            if (!seconds) throw error;
            waits += 1;
            say(`${normalizeProviderName(provider)} asks cue to wait: too many requests. cue asks again in ${formatRetryWait(seconds)}.`);
            if (typeof args.onActivity === 'function') args.onActivity('thinking');
            await pause(seconds * 1000, args.signal);
            if (args.signal && args.signal.aborted) throw error;
            // The watchdog starts again: the wait is not the model's time.
            if (typeof args.onActivity === 'function') args.onActivity('thinking');
          }
        }
      };
      // An answer that reached the length limit is asked once more with more
      // room. Slide captions and meeting notes (lengthCut) are cut on purpose.
      const answerWithRoom = async () => {
        const canGrow = () => provider !== 'ollama' && !args.lengthCut && !(args.signal && args.signal.aborted);
        const grow = () => { askedForMore = true; args.maxTokens += PUBLIK_THINKING_HEADROOM.smart; };
        let first;
        try {
          first = await answer();
        } catch (error) {
          if (!(error && error.emptyAnswer && error.stopKind === 'length' && canGrow())) throw error;
          learnedThinking.add(thinkKey);
          grow();
          try { return await answer(); } catch (again) { throw again.emptyAnswer ? again : error; }
        }
        // Text is on the screen: only a caller that can clear it gets a second try.
        if (!String(first).endsWith(LENGTH_CUT_NOTE) || typeof args.onRestart !== 'function' || longEnough(first) || !canGrow()) return first;
        grow();
        say('The answer was cut at its length limit. cue asks one more time for the whole answer.');
        const { onToken: shown, onActivity } = args;
        args.onActivity = () => { if (typeof onActivity === 'function') onActivity('again'); };
        args.onToken = args.onActivity;
        try {
          const second = await answer();
          const cut = Object.values(CUT_NOTES).some((note) => second.endsWith(note));
          if (cut && second.length <= first.length) return first;
          args.onRestart();
          shown(second);
          return second;
        } catch {
          return first; // the first answer stays, with its note
        }
      };
      try {
        return await answerWithRoom();
      } catch (error) {
        const retryModel = provider === PUBLIK_PROVIDER && !askedForMore ? publikRefusalRetryModel(error, useModel, settings, !!args.imageDataUrl) : '';
        if (!retryModel || (args.signal && args.signal.aborted)) throw wrap(error, useModel);
        if (typeof args.onRetry === 'function') {
          try { args.onRetry({ from: useModel, to: retryModel, finishReason: error.finishReason || null }); } catch { /* a log hook must never break the answer */ }
        }
        try {
          return await streamOpenAI({ ...args, model: retryModel, maxTokens: publikOutputCap(visibleTokens, retryModel) });
        } catch (retryError) {
          // The retry's own empty or refused answer says what happened to it;
          // any other failure of the retry (no credit, a network error) leaves
          // the first, honest answer: the safety filter stopped it.
          if (retryError && retryError.emptyAnswer) throw wrap(retryError, retryModel);
          error.retryFailed = (retryError && retryError.message) || String(retryError);
          throw wrap(error, useModel);
        }
      }
    }
  };
}

function streamWith(provider, args, minimaxRegion) {
  if (provider === 'openai') return streamOpenAI(args);
  if (provider === CUSTOM_PROVIDER) return streamOpenAI(args);
  if (provider === PUBLIK_PROVIDER) return streamOpenAI(args);
  if (provider === 'ollama') return streamOllama(args);
  if (provider === 'groq') return streamOpenAI({ ...args, baseURL: GROQ_BASE_URL });
  if (provider === 'cerebras') return streamOpenAI({ ...args, baseURL: CEREBRAS_BASE_URL });
  if (provider === 'minimax') return streamOpenAI({ ...args, baseURL: MINIMAX_BASE_URLS[minimaxRegion] || MINIMAX_BASE_URLS.global_en });
  if (provider === 'deepseek') return streamOpenAI({ ...args, baseURL: DEEPSEEK_BASE_URL });
  if (provider === 'atlascloud') return streamOpenAI({ ...args, baseURL: ATLASCLOUD_BASE_URL });
  if (provider === 'anthropic') return streamAnthropic(args);
  if (provider === 'gemini') return streamGemini(args);
  if (provider === 'azure') return streamAzure(args);
  return Promise.reject(new Error('unknown provider: ' + provider));
}

// A publik-balanced answer that the safety filter stopped before any text
// showed is asked once more, on another publik tier, never in a loop. Every
// publik tier takes images (pricing/sheet.ts). publik-smart (openai/gpt-6-sol)
// reads a screenshot well, but only a linked install may use it (402
// model_requires_claim otherwise). publik-fast (z-ai/glm-5.3-flash) is open
// to every install, but it reads a screenshot too coarsely (smoke 2026-11-02),
// so an unlinked install's screenshot question is not asked again: its
// honest note stands. An answer that already showed text is not asked again
// either: the text stays, with the note.
const PUBLIK_BALANCED = 'publik-balanced';
function publikRefusalRetryModel(error, model, settings, hasImage) {
  if (!error || !error.filtered || !error.emptyAnswer) return '';
  if (model !== PUBLIK_BALANCED) return '';
  const p = (settings && settings.publik) || {};
  const claimed = ((p.wallet && p.wallet.claimState) || p.claimState) === 'claimed';
  if (claimed) return 'publik-smart';
  return hasImage ? '' : publik.DEFAULT_MODELS.fast;
}

module.exports = {
  createLLM,
  formatProviderErrorMessage,
  plainGoogleRefusal,
  isAuthError,
  normalizeProviderName,
  isQuotaError,
  isNotFoundError,
  isUnsupportedImageError,
  groqAcceptsImages,
  modelAcceptsImages,
  unsupportedImageMessage,
  pictureLeftOutMessage,
  geminiGenerationConfig,
  publikOutputCap,
  ownKeyOutputCap,
  isThinkingModel,
  usesMaxCompletionTokens,
  PUBLIK_THINKING_HEADROOM,
  LENGTH_EMPTY_MESSAGE,
  EMPTY_ANSWER_MESSAGE,
  LENGTH_CUT_NOTE,
  FILTER_EMPTY_MESSAGE,
  FILTER_CUT_NOTE,
  RECITATION_EMPTY_MESSAGE,
  RECITATION_CUT_NOTE,
  INCOMPLETE_CUT_NOTE,
  REFUSAL_SENTENCES,
  refusalFilter,
  stopKind,
  resolveGeminiModel,
  CURRENT_GEMINI_DEFAULT,
  GEMINI_TRANSCRIBE_MODEL,
  GEMINI_TRANSCRIBE_LIVE_MODEL,
  CURRENT_ANTHROPIC_DEFAULT_FAST,
  CURRENT_ANTHROPIC_DEFAULT_SMART,
  PUBLIK_PROVIDER,
  isRateLimitError
};
