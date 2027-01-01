const CONTEXT_HEARTBEAT_MS = 2000;
const QUESTION_MS = 8000;
const SILENCE_MS = 10000;
const BREATH_MS = 1500;

function createContext() {
  return { you: false, them: false, lastActivity: -Infinity, questionAt: -Infinity, youStoppedAt: -Infinity };
}

function isQuestion(text) {
  if (typeof text !== 'string') return false;
  const line = text.trim();
  return line.includes('?') || /^(?:who|what|where|when|why|how|which|(?:can|could|would|will|should|do|does|did|are|is|was|were|have|has) (?:you|your|it|its|there|this|that|these|those|the|we|our|they|i|he|she|any|anyone))\b/i.test(line);
}

function updateContext(previous, event, now) {
  if (event.type === 'reset') return createContext();
  if (event.type === 'vad' && (event.channel === 'you' || event.channel === 'them')) {
    const speaking = !!event.speaking;
    let { youStoppedAt } = previous;
    if (event.channel === 'you' && previous.you && !speaking) youStoppedAt = now;
    else if (speaking) youStoppedAt = -Infinity;
    return { ...previous, [event.channel]: speaking, lastActivity: now, youStoppedAt };
  }
  if (event.type === 'transcript' && event.channel === 'them') {
    return { ...previous, lastActivity: now, questionAt: isQuestion(event.text) ? now : previous.questionAt };
  }
  return previous;
}

function within(now, start, length) {
  return now >= start && now < start + length;
}

function contextAt(state, now) {
  if (state.you) return 'speaking';
  // A breath between sentences is still the same answer, unless the other person is talking.
  if (!state.them && within(now, state.youStoppedAt, BREATH_MS)) return 'speaking';
  if (within(now, state.questionAt, QUESTION_MS)) return 'asked';
  if (state.them || within(now, state.lastActivity, SILENCE_MS)) return 'listening';
  return 'idle';
}

module.exports = { CONTEXT_HEARTBEAT_MS, createContext, isQuestion, updateContext, contextAt };
