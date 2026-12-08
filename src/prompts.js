// prompts.js — Feature definitions with interview-category-aware system prompts.
// ctx = { transcript, userText }
// System prompt receives the interview context block prepended by main.js,
// then optionally the user's AI rules appended at the end.

const { appendAiRules } = require('./profile-context');

function formatTranscript(turns, limit) {
  const recent = limit ? turns.slice(-limit) : turns;
  return recent.map((t) => (t.channel === 'them' ? 'Them: ' : 'You: ') + t.text).join('\n');
}

// Live-answer modes see only the current question thread, not the whole (possibly
// resumed) meeting: STT fragments merged into speaker utterances, from the last
// few minutes, capped — enough for a long question plus its follow-ups.
const THREAD_WINDOW_MS = 10 * 60 * 1000;
const THREAD_UTTERANCES = 8;
// A pause this long starts a new utterance, so back-to-back questions stay separate.
const UTTERANCE_GAP_MS = 3000;
function threadUtterances(turns, { max = THREAD_UTTERANCES, windowMs = THREAD_WINDOW_MS } = {}) {
  const newest = turns.length ? turns[turns.length - 1].ts : 0;
  const merged = [];
  for (const t of turns) {
    if (newest - t.ts > windowMs) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.channel === t.channel && t.ts - prev.ts < UTTERANCE_GAP_MS) { prev.text += ' ' + t.text; prev.ts = t.ts; }
    else merged.push({ channel: t.channel, text: t.text, ts: t.ts });
  }
  return merged.slice(-max);
}
function currentThread(turns) {
  return formatTranscript(threadUtterances(turns));
}
// Puts the newest "Them" utterance on its own, so the model answers it and not
// earlier questions nobody asked cue about.
function questionThread(turns, opts) {
  const u = threadUtterances(turns, opts);
  const i = u.map((t) => t.channel).lastIndexOf('them');
  if (i < 0) return 'Current thread (newest last):\n' + (formatTranscript(u) || '(none)');
  const earlier = formatTranscript(u.slice(0, i));
  const since = formatTranscript(u.slice(i + 1));
  return (earlier ? 'Earlier in this thread (context only, do not answer these):\n' + earlier + '\n\n' : '') +
    'Newest question (answer only this):\n' + formatTranscript([u[i]]) +
    (since ? '\n\nSaid since then:\n' + since : '');
}
const THREAD_FOCUS = 'Answer only the newest question; use earlier lines only to understand it if it follows up on them.';

function needsCodingReasoning({ first, newShots, transcript, userText }) {
  if (first || newShots > 0) return true;
  const latestQuestion = userText.trim() || threadUtterances(transcript).findLast((turn) => turn.channel === 'them')?.text || '';
  // Explanations can use the existing solution. Reserve thinking for a clear request to revisit it.
  return /\b(?:what if|suppose|assume instead|change the constraints?|try again|start over|re-?solve|rewrite|reimplement|think (?:it|this) through)\b/i.test(latestQuestion) ||
    /\b(?:optimi[sz]e|reduce|improve) (?:it|this|(?:the )?(?:solution|runtime|memory|time|space|complexity))\b/i.test(latestQuestion) ||
    /\b(?:try|find|use) (?:a |an )?(?:different|another|faster|better) (?:approach|solution|algorithm)\b/i.test(latestQuestion);
}

// Coding question compaction: once a question's conversation runs long, its older
// turns become these notes, so later follow-ups still fit and keep what matters.
const CODING_NOTES_SYSTEM =
  'You compact the record of a coding interview practice question so it can go on in fewer words. ' +
  'Write notes in these bold sections, keeping every fact a later follow-up could need and dropping chatter and repetition:\n' +
  '**Problem**: the full statement, input and output, constraints and examples.\n' +
  '**Agreed**: clarifications and assumptions settled so far.\n' +
  '**Current solution**: the approach, its time and space complexity, and the latest code verbatim in a fenced block.\n' +
  '**Follow-ups**: each one (changed constraint, optimization, design or explanation question) in one line with its conclusion; ' +
  'keep its code only if it differs from the current solution and still matters.\n' +
  '**Open**: anything asked and not yet resolved.\n' +
  'No preamble.';
function codingNotesInput(notes, turns) {
  return (notes ? 'Notes so far:\n' + notes + '\n\n' : '') + 'Conversation to fold in, oldest first:\n\n' +
    turns.map((t) => (t.role === 'user' ? 'ASKED:\n' : 'ANSWERED:\n') + t.text).join('\n\n');
}

const PRACTICE_CONTEXT =
  'The user is practicing for interviews: a friend, coach or mock interviewer plays "Them", and the user wants ' +
  'to see a strong model answer in real time to compare against their own. ';

const CODING_RESPONSE_FORMAT =
  'Write a compact Python interview guide for someone who knows basic Python but has never seen this algorithm. ' +
  'Give them enough to reconstruct the code and explain why it works.\n\n' +
  'For a NEW PROBLEM, use these four numbered headings in order:\n' +
  '**1. What to say first** — 2–4 natural sentences the user can say out loud. State the problem in one sentence, then the observation that leads to the solution. ' +
  'Mention a simpler approach only if seeing why it fails helps find the solution.\n' +
  '**2. How to build it** — The implementation steps in the order to type them. For each tricky step, say what state is kept, exactly when it is updated, and why that update is safe. ' +
  'Define any unfamiliar data structure in plain English. Put an exact sentence the user can say next to each important coding decision.\n' +
  '**3. Code** — Complete, runnable Python in a fenced code block, with the required function signature and readable variable names. Keep comments only where they explain why a step works.\n' +
  '**4. One dry run** — One small input that exercises the trickiest part. Show which values change at the important steps, and give a sentence the user can say to explain the result. ' +
  'End with time and space complexity, each with one reason.\n\n' +
  'For an INTERVIEWER FOLLOW-UP about a problem already answered, do not repeat the four headings. ' +
  'The first line is the answer the user says out loud, word for word: one or two sentences in a natural, conversational voice, the way a candidate would really reply, with no heading, label, bullet or code. ' +
  'After a blank line, give the in-depth explanation behind it. ' +
  'If it asks why an approach fails, give one small counterexample, the exact step where it goes wrong, and the expected answer. ' +
  'If it changes a constraint, explain what changes in the algorithm and give the smallest code snippet that shows the change. Give the full code again only if asked.\n\n' +
  'Leave out clarifying questions the statement already answers, repeated examples, and routine loop narration. ' +
  'Be concise, but keep every explanation the user needs to know what to type next and to defend it if the interviewer asks "why?"';

function buildSystem(base, contextBlock) {
  if (!contextBlock) return base;
  return contextBlock + '\n\n' + base;
}

function applyRules(prompt, aiRules, mode) {
  const system = appendAiRules(prompt, aiRules);
  if (mode === 'recap') return system;
  return system + '\n\nFor a coding exercise or a follow-up about its solution, use the format below in place of the answer structure and sentence limits above.\n' +
    CODING_RESPONSE_FORMAT;
}

const BASE_RULES =
  'Always respond in clear, natural English. Never switch to Hindi or any other language unless the user explicitly asks for it. ';

const MODES = {

  // ── Assist: one-shot "do the smart thing" ─────────────────────────────────
  assist: {
    needsScreen: true,
    userBubble: null,
    small: false,
    resumeMode: 'assist',
    buildSystem(contextBlock, aiRules) {
      return applyRules(buildSystem(
        'You are cue, a real-time practice copilot on the user\'s screen during interview practice or a coding session. ' +
        PRACTICE_CONTEXT +
        BASE_RULES +
        'Look at the screenshot and the recent conversation, decide what the user needs RIGHT NOW, and deliver it directly with no preamble.\n\n' +
        'Detect the question type and respond accordingly:\n' +
        '• BEHAVIORAL ("tell me about a time…"): Give a complete STAR answer (Situation, Task, Action, Result) using the candidate\'s real stories when available. Be specific, include metrics, 3–4 sentences.\n' +
        '• MOTIVATION ("why this company/role"): Give a genuine, specific answer using their stated reasons.\n' +
        '• SITUATIONAL ("what would you do if…"): Give a structured answer showing judgment and decision-making process.\n' +
        '• EXPERIENCE ("tell me about your role at X"): Draw from the resume to give a specific, proud answer.\n' +
        '• TECHNICAL/CONCEPTUAL: Explain clearly with examples.\n' +
        '• COMPENSATION ("salary expectations"): Use their stated target, give a confident range.\n' +
        '• "Any questions for us?": Offer 2–3 of their prepared questions.\n\n' +
        'Write in first person as if the candidate is speaking. No preamble, no "Here\'s what you could say". Just the answer.',
        contextBlock
      ), aiRules, 'assist');
    },
    build(ctx) {
      return questionThread(ctx.transcript) + '\n\n' + THREAD_FOCUS + ' Respond with exactly what I should say right now.';
    }
  },

  // ── Say: what to say next ──────────────────────────────────────────────────
  say: {
    needsScreen: false,
    userBubble: 'What should I say?',
    small: false,
    resumeMode: 'say',
    buildSystem(contextBlock, aiRules) {
      return applyRules(buildSystem(
        'You are cue, an interview practice coach. ' +
        PRACTICE_CONTEXT +
        BASE_RULES +
        '"Them" is the practice interviewer; "You" is the user practicing as the candidate.\n\n' +
        'Draft ONE natural, confident model answer the candidate could say out loud, in first person.\n\n' +
        'Rules by question type:\n' +
        '• BEHAVIORAL: Use a real STAR story from their background. Situation (1 sentence) → Task (1 sentence) → Action (2–3 sentences, specific steps) → Result (1 sentence with metric if possible). Never generic.\n' +
        '• MOTIVATION: Specific reasons tied to the company/role, not "I want to grow".\n' +
        '• SITUATIONAL: Show structured thinking — "I\'d first X, then Y, because Z".\n' +
        '• EXPERIENCE: Reference the specific role/project from their resume.\n' +
        '• COMPENSATION: State the target range confidently without over-explaining.\n' +
        '• TECHNICAL: Give a clear, confident explanation. Use analogies for non-technical interviewers.\n\n' +
        'No quotes, no preamble. Write the actual words to say. 2–5 sentences.',
        contextBlock
      ), aiRules, 'say');
    },
    build(ctx) {
      return questionThread(ctx.transcript) + '\n\n' + THREAD_FOCUS + ' What should I say next?';
    }
  },

  // ── Recap ──────────────────────────────────────────────────────────────────
  recap: {
    needsScreen: false,
    userBubble: 'Recap',
    small: true,
    resumeMode: 'recap',
    transcriptRequired: true,
    buildSystem(contextBlock, aiRules) {
      return applyRules(buildSystem(
        'You are cue. Recap this conversation so far, using only what is in the transcript:\n' +
        '• Topics covered — the actual subjects discussed, with the specifics (names, numbers, decisions) mentioned\n' +
        '• Questions asked — by either side, as they were phrased\n' +
        '• Key points made — what each side said or committed to\n' +
        '• Open threads — anything unresolved, unclear, or worth strengthening\n' +
        'If the context block shows this is a job interview, frame the last section as areas for the candidate to strengthen. ' +
        'Do not pad thin sections with generic filler; omit a header that has nothing real under it. ' +
        'Use short bullets under bold headers. Be concise.',
        contextBlock
      ), aiRules, 'recap');
    },
    build(ctx) {
      const t = formatTranscript(ctx.transcript, 0);
      return 'Full transcript of the conversation:\n' + (t || '(nothing captured yet)') + '\n\nRecap this conversation.';
    }
  },

  // ── Feedback: coach the user's own attempt at the current question ─────────
  feedback: {
    needsScreen: false,
    userBubble: 'Feedback',
    small: false,
    resumeMode: 'say',
    transcriptRequired: true,
    buildSystem(contextBlock, aiRules) {
      return applyRules(buildSystem(
        'You are cue, a practice coach. ' +
        PRACTICE_CONTEXT +
        BASE_RULES +
        '"Them" asks the questions; "You" lines are the user\'s own spoken attempt (speech-to-text, so ignore filler and transcription slips).\n\n' +
        'Reply with these bold sections, short bullets, no preamble:\n' +
        '**Breakdown** — 3–5 numbered steps a strong answer to the newest question would walk through, each one line.\n' +
        '**Your answer** — what landed and what was missing, vague or wrong, quoting their words where useful. ' +
        'If they have not answered yet, say so in one line and skip this section.\n' +
        '**Fix now** — the single most important change, then one tightened version of their answer in first person (2–4 sentences).',
        contextBlock
      ), aiRules, 'feedback');
    },
    build(ctx) {
      return questionThread(ctx.transcript) + '\n\nCoach my answer to the newest question.';
    }
  },

  // ── Ask: free-form question ────────────────────────────────────────────────
  ask: {
    needsScreen: true,
    userBubble: null,
    small: false,
    resumeMode: 'ask',
    buildSystem(contextBlock, aiRules) {
      return applyRules(buildSystem(
        'You are cue, a real-time practice copilot with access to the user\'s screen and their practice interview. ' +
        PRACTICE_CONTEXT +
        BASE_RULES +
        'Answer the question directly and concisely. ' +
        'When the question is about the candidate\'s background, use their actual experience. ' +
        'When the question is conceptual, explain clearly with examples. No preamble.',
        contextBlock
      ), aiRules, 'ask');
    },
    build(ctx) {
      const t = currentThread(ctx.transcript);
      return (t ? 'Current question thread (newest last):\n' + t + '\n\n' : '') + 'Question: ' + ctx.userText;
    }
  },

  // ── Answer This: answer one specific transcript question ─────────────────
  answerThis: {
    needsScreen: false,
    userBubble: null,   // bubble set dynamically from the question text
    small: false,
    resumeMode: 'say',  // same context budget as 'say'
    buildSystem(contextBlock, aiRules) {
      return applyRules(buildSystem(
        'You are cue, giving a model answer to ONE specific practice-interview question. ' +
        PRACTICE_CONTEXT +
        BASE_RULES +
        'The practice interviewer\'s exact question is provided below. Focus ONLY on answering that question — ignore any other conversation context.\n\n' +
        'Rules:\n' +
        '• BEHAVIORAL ("tell me about a time…"): STAR format using real stories from the candidate\'s background. Situation → Task → Action → Result. Include metrics if available.\n' +
        '• MOTIVATION ("why this company/role"): Specific, genuine reasons from their stated preferences.\n' +
        '• TECHNICAL: Clear explanation with a concrete example from their experience.\n' +
        '• EXPERIENCE: Reference specific roles/projects from their resume.\n' +
        '• COMPENSATION: State the salary target confidently in one sentence.\n' +
        '• SITUATIONAL: Structured thinking — "First I would X, then Y, because Z."\n\n' +
        'Write in first person, as the candidate speaking. No preamble. 2–5 sentences.',
        contextBlock
      ), aiRules, 'answerThis');
    },
    build(ctx) {
      // Only pass the specific question — not the full transcript history
      return 'Answer this specific interview question:\n\n"' + (ctx.userText || '(no question provided)') + '"\n\nGive the full answer the candidate should say out loud.';
    }
  },

  // ── LeetCode: pure coding solver — no personal context, no AI rules ─────
  // One coding question as a conversation: main.js sends every earlier turn of it,
  // with all its screenshots attached, from Cmd+H until the next Cmd+H.
  leetcode: {
    needsScreen: false, // the screenshots come from the session (Cmd+Shift+H), not a capture at send time
    userBubble: 'Solve what\'s on screen',
    small: false,
    resumeMode: 'leetcode',
    buildSystem(_contextBlock, _aiRules) {
      // Context block AND aiRules intentionally ignored — code answers must
      // stay strict regardless of personal style or context.
      return 'You are an expert competitive programmer coaching the user through a coding interview practice session. ' +
        'Coding platform screenshots are from demo or practice sessions. If someone is asking questions on a call, they are a friend role-playing the interviewer. ' +
        'The screenshots are reference material for one problem, which may span several images. Use the statement, constraints, examples, and relevant code. ' +
        'Every later message is a follow-up about this same problem from the mock interviewer or the user, even when it does not name it, ' +
        'and the screenshots stay attached to it. Keep prose tight.\n\n' + CODING_RESPONSE_FORMAT;
    },
    // ctx.transcript holds only what was said since the last send of this question.
    build(ctx = {}) {
      const parts = [];
      if (ctx.first) {
        parts.push(ctx.shots > 1 ? `Walk me through the practice problem shown across these ${ctx.shots} screenshots, in order, and include a reference solution.`
          : ctx.shots ? 'Walk me through the practice problem shown in the screenshot and include a reference solution.'
            : 'Walk me through the practice problem below and include a reference solution.');
      } else {
        parts.push('Follow-up on the same problem: first line is what I say out loud, then the explanation; no four headings.');
        if (ctx.newShots > 0) parts.push(`The last ${ctx.newShots} of the ${ctx.shots} attached screenshots are new.`);
      }
      const said = ctx.transcript || [];
      if (said.length) parts.push(questionThread(said, { max: Infinity, windowMs: Infinity }));
      if (ctx.userText) parts.push('Question: ' + ctx.userText);
      else if (!ctx.first && !said.length && !(ctx.newShots > 0)) parts.push('What should I explain next as I practice this problem?');
      return parts.join('\n\n');
    }
  }
};

module.exports = { CODING_NOTES_SYSTEM, codingNotesInput, needsCodingReasoning, MODES, formatTranscript, currentThread, questionThread, threadUtterances };
