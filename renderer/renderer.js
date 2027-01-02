/* cue renderer — UI state, mic capture, IPC, streaming render. */
(function () {
  const { icon } = window.ICONS;
  const cue = window.cue; // exposed by preload
  const $ = (s) => document.querySelector(s);
  const isWindows = cue.platform === 'win32';
  const isMac = cue.platform === 'darwin';
  const isLinux = cue.platform === 'linux';
  // Shortcut hints: ⌘ on a Mac, Ctrl on Windows and Linux (blind test r2 #13: Linux showed ⌘ keys).
  const ctrlKeys = !isMac;
  document.documentElement.classList.add(`platform-${cue.platform}`);
  // While cue is hidden from screen shares, no native tooltip (a window of its own, which captures show).
  window.cueTips.install({ protect: !!cue.captureProtected, document, window, MutationObserver });
  // ... and the plain arrow everywhere (styles.css html.capture-protected): captures show the pointer.
  if (cue.captureProtected) document.documentElement.classList.add('capture-protected');

  // Exiting must work before settings or provider setup has completed.
  const quitButton = $('#quit-btn');
  quitButton.addEventListener('click', () => cue.quit());
  quitButton.title = isMac ? 'Quit cue (⌘⇧X)' : 'Quit cue (Ctrl+Shift+X)';

  // ---- paint icons -------------------------------------------------------
  $('#logo-btn').innerHTML = icon('badge-question-mark', { size: 16 });
  $('#tb-settings-btn').innerHTML = icon('settings', { size: 16 });
  $('.tb-hide .chev').innerHTML = icon('chevron-down', { size: 14 });
  $('#opacity-btn .ic').innerHTML = icon('eclipse', { size: 14 });
  $('#report-btn').innerHTML = icon('bug', { size: 16 });
  $('#quit-btn').innerHTML = icon('x', { size: 14 });
  document.querySelector('.act[data-mode="assist"] .ic').innerHTML = icon('monitor', { size: 16 });
  document.querySelector('.act[data-mode="say"] .ic').innerHTML = icon('wand-sparkles', { size: 16 });
  document.querySelector('.act[data-mode="recap"] .ic').innerHTML = icon('refresh-cw', { size: 16 });
  $('#smart-toggle .ic').innerHTML = icon('zap', { size: 14 });
  $('#more-btn').innerHTML = icon('more-horizontal', { size: 18 });
  $('#send-btn').innerHTML = icon('play', { size: 15 });
  const clearIC = document.querySelector('#clear-transcript-btn .ic');
  if (clearIC) clearIC.innerHTML = icon('trash-2', { size: 15 });

  function setSessionButton(active) {
    const btn = $('#stop-btn');
    const ic = btn.querySelector('.ic');
    const label = btn.querySelector('.tb-stop-label');
    btn.classList.toggle('active', active);
    if (ic) ic.innerHTML = active
      ? icon('square', { size: 14 })
      : icon('play', { size: 14, filled: false });
    if (label) label.textContent = active ? 'End session' : 'Start session';
    const title = active ? 'End session' : 'Start session';
    btn.title = title;
    btn.setAttribute('aria-label', title);
  }
  setSessionButton(false);

  // ---- state -------------------------------------------------------------
  let settings = null;
  // Redacted view of the publik API state (never the key), from main via
  // cue.publikState() at boot and the publik:state push thereafter.
  let publikState = null;
  let whisperOverview = null;
  let busy = false;
  let aiEl = null;       // current streaming <div class="ai-text">
  let caretEl = null;
  let responseCount = 0;
  const MAX_RESPONSES = 20;

  const messages = $('#messages');

  function esc(s) { return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  // minimal, safe markdown: fenced code, bullets, inline code, bold, paragraphs
  function renderMarkdown(text) {
    const lines = text.split('\n');
    let html = '', inCode = false, inList = false, buf = [], step = false;
    const flushP = () => { if (buf.length) { html += (step ? '<p class="md-step">' : '<p>') + inline(buf.join(' ')) + '</p>'; buf = []; } step = false; };
    // Bold, then italics (*a* or _a_), so no raw "*" marks show (blind test r2 #37, r2b #24).
    const inline = (s) => esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?![*\w])/g, '$1<em>$2</em>')
      .replace(/(^|[^_\w])_(?!\s)([^_\n]+?)_(?![_\w])/g, '$1<em>$2</em>');
    for (const raw of lines) {
      const line = raw;
      if (/^```/.test(line.trim())) {
        if (!inCode) { flushP(); if (inList) { html += '</ul>'; inList = false; } html += '<pre><code>'; inCode = true; }
        else { html += '</code></pre>'; inCode = false; }
        continue;
      }
      if (inCode) { html += esc(line) + '\n'; continue; }
      // "# Title" to "###### Title": a bold heading line, never raw "#" marks (blind test r2 #37, r2b #24).
      if (/^\s*#{1,6}\s+\S/.test(line)) { flushP(); if (inList) { html += '</ul>'; inList = false; } html += '<p class="md-h">' + inline(line.replace(/^\s*#{1,6}\s+/, '').replace(/\s+#+\s*$/, '')) + '</p>'; continue; }
      if (/^\s*[-*]\s+/.test(line)) { flushP(); if (!inList) { html += '<ul>'; inList = true; } html += '<li>' + inline(line.replace(/^\s*[-*]\s+/, '')) + '</li>'; continue; }
      // "1. " and "A) ": each step and each choice on its own line, with the number or the letter of the model.
      if (/^\s*(\d{1,2}|[A-H])[.)]\s+\S/.test(line)) { flushP(); if (inList) { html += '</ul>'; inList = false; } step = true; }
      if (line.trim() === '') { flushP(); if (inList) { html += '</ul>'; inList = false; } continue; }
      buf.push(line.trim());
    }
    flushP(); if (inList) html += '</ul>'; if (inCode) html += '</code></pre>';
    return html;
  }

  function clearMessages() { messages.innerHTML = ''; aiEl = null; caretEl = null; }

  function addUserBubble(text) {
    const b = document.createElement('div');
    b.className = 'user-bubble';
    b.textContent = text;
    messages.appendChild(b);
  }

  function startAi(small) {
    aiEl = document.createElement('div');
    aiEl.className = 'ai-text' + (small ? ' small' : '');
    aiEl.dataset.raw = '';
    caretEl = document.createElement('span');
    caretEl.className = 'ai-caret';
    aiEl.appendChild(caretEl);
    messages.appendChild(aiEl);
  }

  // "Thinking…" while a reasoning model thinks and no answer text has come
  // yet. Only this placeholder shows, never the reasoning itself. The first
  // answer token replaces it (appendToken), and so does the final message
  // (finalizeAi re-renders the bubble from its text).
  function showThinking() {
    if (!aiEl || aiEl.dataset.raw) return;
    if (aiEl.querySelector('.ai-thinking')) return;
    const el = document.createElement('span');
    el.className = 'ai-thinking';
    el.textContent = 'Thinking…';
    if (caretEl && caretEl.parentNode === aiEl) aiEl.insertBefore(el, caretEl);
    else aiEl.appendChild(el);
    keepAnswerStart();
  }

  function clearThinking() {
    const el = aiEl && aiEl.querySelector('.ai-thinking');
    if (el) el.remove();
  }

  function appendToken(t) {
    if (!aiEl) startAi(false);
    clearThinking();
    aiEl.dataset.raw += t;
    const span = document.createElement('span');
    span.className = 'w';
    span.textContent = t;
    // Guard: caretEl must be a child of aiEl
    if (caretEl && caretEl.parentNode === aiEl) {
      aiEl.insertBefore(span, caretEl);
    } else {
      aiEl.appendChild(span);
    }
    keepAnswerStart();
  }

  // Screen mode: three questions about the same picture, under the newest answer. Each press is one normal question.
  const FOLLOW_UPS = [['hint', 'Hint'], ['others', 'Why not the others'], ['similar', 'Similar question']];
  function addFollowUps(group) {
    const row = document.createElement('div');
    row.className = 'ai-next';
    const copy = group.querySelector('.ai-copy');
    if (copy) row.appendChild(copy);
    for (const [mode, label] of FOLLOW_UPS) {
      const b = document.createElement('button');
      b.className = 'ai-copy ai-ask';
      b.textContent = label;
      b.addEventListener('click', () => { if (busy) return; setBusy(true); cue.ask({ mode, text: '', followUp: true }); });
      row.appendChild(b);
    }
    group.appendChild(row);
  }
  function removeFollowUps() { messages.querySelectorAll('.ai-ask').forEach((b) => b.remove()); }

  function finalizeAi() {
    if (!aiEl) return;
    const raw = aiEl.dataset.raw || '';
    aiEl.innerHTML = renderMarkdown(raw);
    addCopyButton(aiEl);
    aiEl = null; caretEl = null;
    keepAnswerStart(); // the final text (or the honest message) can be taller
  }

  // ---- keep the start of the answer in view ----------------------------------
  // Owner D4 (Dec 12 2026): a live answer stays at its START while it streams;
  // the person scrolls down by themselves. #messages is at most 50vh tall. As
  // the text comes in, the view moves down only until the first line of the
  // new answer (its separator) is at the top of #messages, never further, so a
  // short answer shows whole and a long one shows its start. Any scroll by the
  // person (wheel, scrollbar drag, PageUp, a trackpad) stops this for that
  // answer. cue's own scrolls are told apart by the position they set.
  // llm:start turns it on for the new answer.
  let pinGroup = null;
  let pinFrame = 0;
  let ownScrollTop = -1;
  function answerStartTop(group) {
    return Math.max(0, group.offsetTop - messages.offsetTop);
  }
  function scrollMessagesTo(top) {
    const target = Math.max(0, Math.min(top, messages.scrollHeight - messages.clientHeight));
    ownScrollTop = target;
    messages.scrollTop = target;
    ownScrollTop = messages.scrollTop; // what the browser kept (it can round)
  }
  function keepAnswerStart() {
    if (!pinGroup || pinFrame) return;
    // One scroll per frame, after the DOM has the new text.
    pinFrame = requestAnimationFrame(() => {
      pinFrame = 0;
      if (!pinGroup) return;
      const top = answerStartTop(pinGroup);
      if (messages.scrollTop < top) scrollMessagesTo(top); // down to the answer's start, never past it
    });
  }
  messages.addEventListener('scroll', () => {
    if (Math.abs(messages.scrollTop - ownScrollTop) <= 2) return; // cue's own scroll
    ownScrollTop = -1;
    pinGroup = null; // the person scrolls: cue leaves the view where they put it
  }, { passive: true });

  let busyFailsafe = null;
  function setBusy(v) {
    busy = v;
    $('#send-btn').classList.toggle('busy', v);
    clearTimeout(busyFailsafe);
    if (v) armBusyFailsafe();
  }

  // Failsafe: main has a 25s stream watchdog that always sends llm:done/llm:error, but if a
  // terminal event is ever lost the whole UI stays frozen — self-clear after a generous window.
  // The window counts from the last sign of life (thinking or answer text), so a long answer
  // that is still streaming is never cleared under it.
  function armBusyFailsafe() {
    clearTimeout(busyFailsafe);
    busyFailsafe = setTimeout(() => { busy = false; $('#send-btn').classList.toggle('busy', false); }, 40000);
  }

  function onAnswerActivity() {
    if (busy) armBusyFailsafe();
  }

  // ---- transcript helpers ------------------------------------------------
  // NOTE: The old transcript-list element was renamed to ts-list.
  // These helpers are now deprecated but kept for compatibility.
  // The main sidebar uses appendTranscriptHistoryTurn() instead.
  let transcriptInterimEl = null;

  // FIX #1: Updated to use ts-list instead of non-existent transcript-list

  function clearTranscriptInterim() {
    if (transcriptInterimEl) {
      transcriptInterimEl.remove();
      transcriptInterimEl = null;
    }
  }

  // ---- toast helper ------------------------------------------------------
  // FIX #7: Toast queue system — ensures latest toast wins cleanly without stacking
  let toastTimer = null;
  let toastFadeTimer = null;
  function showToast(message, ms) {
    let el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      document.getElementById('panel-wrap').appendChild(el);
    }
    // Clear any pending timers to prevent overlap
    clearTimeout(toastTimer);
    clearTimeout(toastFadeTimer);
    // Immediately update content (no stacking)
    el.textContent = message;
    el.classList.add('show');
    toastTimer = setTimeout(() => {
      el.classList.remove('show');
    }, ms);
  }

  // ---- actions -----------------------------------------------------------
  function runMode(mode, text) {
    if (busy) return;
    setBusy(true);
    cue.ask({ mode, text: text || '' });
  }

  document.querySelectorAll('.act').forEach((btn) => {
    btn.addEventListener('click', () => runMode(btn.dataset.mode, ''));
  });

  const input = $('#input');
  const placeholder = $('#placeholder');
  const composer = $('#composer');

  // ========== SMART AUTO-FILL SYSTEM ==========
  // Track whether the current input text came from STT auto-fill (Them channel)
  let inputFromSTT = false;
  let sttFillTimer = null;
  let questionFinalizeTimer = null;
  let softClearTimer = null;
  let userSpeechStart = null;

  // Question history for undo (Ctrl+Z)
  const questionHistory = [];
  const MAX_QUESTION_HISTORY = 10;

  // ---- Question completeness detection ----
  function isLikelyCompleteQuestion(text) {
    const trimmed = (text || '').trim();
    
    // Must be substantial (not just filler words)
    if (trimmed.length < 12) return false;
    
    // High confidence: ends with question mark
    if (/\?$/.test(trimmed)) return true;
    
    // High confidence: behavioral interview patterns (these are complete even without ?)
    const behavioralPatterns = [
      /tell me about a time/i,
      /give me an example/i,
      /describe a (situation|time|project|challenge)/i,
      /walk me through/i,
      /can you (tell|describe|explain|share)/i,
      /what (was|were|is|are) your/i,
      /how (did|do|would) you/i,
      /why (did|do|are|should)/i,
      /what (did|do|would) you/i,
      /tell me about yourself/i,
      /tell me about your/i,
      /what.{1,30}(biggest|greatest|most|hardest|proudest)/i,
      /have you ever/i
    ];
    if (behavioralPatterns.some(p => p.test(trimmed))) return true;
    
    // Medium confidence: question starters with substantial content
    const questionStarters = /^(what|how|why|when|where|who|which|tell|describe|explain|can|could|would|should|have|did|do|is|are|was|were)/i;
    if (questionStarters.test(trimmed) && trimmed.length > 25) return true;
    
    // Medium confidence: ends with common question endings
    if (/(about that|for us|to us|with you|for you|about it|to share|you handle|you approach|your experience|your background)\s*$/i.test(trimmed)) return true;
    
    return false;
  }

  // ---- Get question confidence level ----
  function getQuestionConfidence(text) {
    const trimmed = (text || '').trim();
    if (trimmed.length < 8) return 'low';
    if (/\?$/.test(trimmed)) return 'high';
    if (isLikelyCompleteQuestion(trimmed)) return 'medium';
    if (trimmed.length > 20) return 'accumulating';
    return 'low';
  }

  // ---- Update visual state based on question readiness ----
  // FIX #8: Batch class updates to avoid flicker
  function updateQuestionReadyState() {
    const text = input.value;
    const confidence = getQuestionConfidence(text);
    
    // Batch the class changes to minimize repaints
    const shouldBeReady = confidence === 'high' || confidence === 'medium';
    const shouldBeAccumulating = confidence === 'accumulating';
    
    // Only update if state actually changed
    const isReady = composer.classList.contains('stt-ready');
    const isAccumulating = composer.classList.contains('stt-accumulating');
    
    if (shouldBeReady !== isReady || shouldBeAccumulating !== isAccumulating) {
      composer.classList.remove('stt-ready', 'stt-accumulating');
      if (shouldBeReady) {
        composer.classList.add('stt-ready');
      } else if (shouldBeAccumulating) {
        composer.classList.add('stt-accumulating');
      }
    }
    
    updateSendButtonState(); // FIX #9: Keep send button in sync
  }
  
  // FIX #9: Send button visual "ready" state
  function updateSendButtonState() {
    const sendBtn = document.getElementById('send-btn');
    if (!sendBtn) return;
    
    const hasText = input.value.trim().length > 0;
    const isReady = composer.classList.contains('stt-ready');
    
    sendBtn.classList.toggle('ready', hasText && isReady);
    sendBtn.classList.toggle('has-text', hasText);
  }

  // ---- Save question to history for undo ----
  function saveToQuestionHistory(text) {
    if (!text || text.trim().length < 5) return;
    
    // Don't save duplicates
    const last = questionHistory[questionHistory.length - 1];
    if (last && last.text === text.trim()) return;
    
    questionHistory.push({
      text: text.trim(),
      timestamp: Date.now()
    });
    
    // Keep only recent history
    while (questionHistory.length > MAX_QUESTION_HISTORY) {
      questionHistory.shift();
    }
  }

  // ---- Restore last question from history (Ctrl+Z) ----
  function restoreLastQuestion() {
    const last = questionHistory.pop();
    if (last) {
      input.value = last.text;
      inputFromSTT = true;
      lastSTTValue = last.text; // FIX #8: Track restored value for edit detection
      composer.classList.add('stt-filling');
      updateQuestionReadyState();
      syncPlaceholder();
      showToast('Question restored', 1500);
      return true;
    }
    showToast('No question to restore', 1500);
    return false;
  }

  // ---- Auto-fill the input box with transcribed speech from interviewer ----
  function autoFillInputFromSTT(text) {
    // If user has manually typed something different, don't overwrite
    if (!inputFromSTT && input.value.trim().length > 0) return;

    // Cancel any pending soft-clear (interviewer is still talking)
    clearTimeout(softClearTimer);
    composer.classList.remove('stt-dimmed');

    const current = input.value.trim();
    const newText = current ? current + ' ' + text : text;
    input.value = newText;
    inputFromSTT = true;
    lastSTTValue = newText; // FIX #6: Track the STT value for edit detection
    syncPlaceholder();

    // Show filling state
    composer.classList.add('stt-filling');
    updateQuestionReadyState();
    updateSendButtonState(); // FIX #9: Update send button state

    // Reset the idle timer — after 2s of silence, check if question is complete
    clearTimeout(questionFinalizeTimer);
    questionFinalizeTimer = setTimeout(() => {
      if (isLikelyCompleteQuestion(input.value)) {
        composer.classList.add('stt-ready');
        updateSendButtonState(); // FIX #9: Update send button when ready
        // Subtle notification that question is ready
        showToast('Press Enter to answer', 2500);
      }
    }, 1800);

    // After 8s of no new words, save to history and keep stable
    clearTimeout(sttFillTimer);
    sttFillTimer = setTimeout(() => {
      saveToQuestionHistory(input.value);
      composer.classList.remove('stt-filling');
      // Keep stt-ready if applicable
      updateQuestionReadyState();
      updateSendButtonState(); // FIX #9
    }, 8000);
  }

  // ---- Soft clear: don't immediately wipe question when user speaks ----
  function softClearSTTFill() {
    // When the user speaks (You channel), don't immediately clear
    // Instead, dim the input and wait — they might just be acknowledging
    if (!inputFromSTT) return;
    
    // FIX #3: Reset userSpeechStart at the beginning before setting new timestamp
    // This ensures we always track from fresh when a new soft-clear cycle begins
    const now = Date.now();
    if (!userSpeechStart) {
      userSpeechStart = now;
    }

    // Dim the input to show it's in "pending clear" state
    composer.classList.add('stt-dimmed');
    
    // Clear the finalization timer (user is responding)
    clearTimeout(questionFinalizeTimer);

    // Re-armed on every 'you' final, so this fires ~800ms after the user stops.
    // The 2s test below is measured from the FIRST final of this cycle, so a brief
    // acknowledgement ("mm-hm") leaves the question on screen while a sustained
    // answer clears it. Firing at 2.5s instead would make that test always true.
    clearTimeout(softClearTimer);
    softClearTimer = setTimeout(() => {
      const speechDuration = userSpeechStart ? Date.now() - userSpeechStart : 0;
      if (speechDuration > 2000) {
        // User has been speaking for a while — they're answering, clear the box
        saveToQuestionHistory(input.value);
        input.value = '';
        inputFromSTT = false;
        composer.classList.remove('stt-filling', 'stt-dimmed', 'stt-ready', 'stt-accumulating');
        syncPlaceholder();
        updateSendButtonState(); // FIX #9: Update send button state
        userSpeechStart = null;
      }
    }, 800);
  }

  // ---- Hard clear (called when user explicitly clears or types) ----
  // FIX #10: Add option to show toast when clearing
  function hardClearSTTFill(showUndoHint = false) {
    const hadContent = input.value.trim().length > 0;
    saveToQuestionHistory(input.value);
    input.value = '';
    inputFromSTT = false;
    lastSTTValue = ''; // FIX #6: Clear the tracked STT value
    userSpeechStart = null;
    composer.classList.remove('stt-filling', 'stt-dimmed', 'stt-ready', 'stt-accumulating');
    clearTimeout(softClearTimer);
    clearTimeout(questionFinalizeTimer);
    clearTimeout(sttFillTimer);
    clearInputInterim(); // FIX #5: Clear interim when clearing input
    syncPlaceholder();
    updateSendButtonState(); // FIX #9
    
    // FIX #10: Show undo hint when explicitly cleared
    if (showUndoHint && hadContent) {
      const undoHint = ctrlKeys ? 'Ctrl+Z to undo' : '⌘Z to undo';
      showToast(`Cleared · ${undoHint}`, 2000);
    }
  }

  // ---- Reset soft-clear state (interviewer spoke again) ----
  // FIX #16: Reset userSpeechStart properly when cancelSoftClear is called
  function cancelSoftClear() {
    userSpeechStart = null; // Reset timestamp so next soft-clear starts fresh
    clearTimeout(softClearTimer);
    composer.classList.remove('stt-dimmed');
  }

  function syncPlaceholder() {
    placeholder.classList.toggle('hidden', input.value.length > 0 || document.activeElement === input);
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 140) + 'px';
  }
  
  // FIX #6: Track last STT value to detect substantial edits vs minor corrections
  let lastSTTValue = '';
  
  input.addEventListener('input', () => {
    const currentValue = input.value;
    
    // FIX #5: Clear interim text when user starts typing
    clearInputInterim();
    
    // FIX #6: Only detach from STT mode if edit is substantial
    // Minor corrections (typo fixes, small additions) should keep STT mode
    if (inputFromSTT && lastSTTValue) {
      const lengthDiff = Math.abs(currentValue.length - lastSTTValue.length);
      const isCleared = currentValue.trim().length === 0;
      const isSubstantialChange = lengthDiff > lastSTTValue.length * 0.3 || isCleared;
      
      if (isSubstantialChange) {
        // User made a major change — detach from STT mode
        saveToQuestionHistory(lastSTTValue);
        inputFromSTT = false;
        lastSTTValue = '';
        composer.classList.remove('stt-filling', 'stt-dimmed', 'stt-ready', 'stt-accumulating');
        clearTimeout(softClearTimer);
        clearTimeout(questionFinalizeTimer);
      }
      // Minor edits: keep inputFromSTT = true, just update visual state
    } else if (!inputFromSTT) {
      // User typing from scratch — standard behavior
      composer.classList.remove('stt-filling', 'stt-dimmed', 'stt-ready', 'stt-accumulating');
    }
    
    syncPlaceholder();
    updateSendButtonState(); // FIX #9: Update send button on input change
  });
  input.addEventListener('focus', () => { composer.classList.add('focused'); placeholder.classList.add('hidden'); });
  input.addEventListener('blur', () => { composer.classList.remove('focused'); syncPlaceholder(); });
  $('#input-area').addEventListener('click', () => input.focus());

  function send() {
    const text = input.value.trim();
    if (!text) { runMode('assist', ''); return; }
    const wasFromSTT = inputFromSTT;
    
    // Save to history before clearing (in case user wants to redo)
    saveToQuestionHistory(text);
    
    input.value = '';
    inputFromSTT = false;
    lastSTTValue = ''; // FIX #6: Clear tracked STT value
    userSpeechStart = null;
    composer.classList.remove('stt-filling', 'stt-dimmed', 'stt-ready', 'stt-accumulating');
    clearTimeout(softClearTimer);
    clearTimeout(questionFinalizeTimer);
    clearTimeout(sttFillTimer);
    syncPlaceholder();
    updateSendButtonState(); // FIX #9
    
    // If text came from STT (interviewer question), use answerThis mode
    // Otherwise use ask mode (user typed their own question)
    runMode(wasFromSTT ? 'answerThis' : 'ask', text);
  }
  $('#send-btn').addEventListener('click', send);
  // Screen mode: a hint before the answer. A question in the box stays there, so that Send gives its answer next.
  $('#hint-btn').addEventListener('click', () => runMode('hint', input.value.trim()));
  input.addEventListener('keydown', (e) => {
    // Ctrl+Z / Cmd+Z: restore last question if input is empty
    if ((e.metaKey || e.ctrlKey) && e.key === 'z' && !input.value.trim()) {
      e.preventDefault();
      restoreLastQuestion();
      return;
    }
    // Escape: clear the input (with undo hint)
    if (e.key === 'Escape' && input.value.trim()) {
      e.preventDefault();
      hardClearSTTFill(true); // FIX #10: Show undo hint
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey) { e.preventDefault(); send(); }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      runMode(e.shiftKey ? 'assist' : 'say', '');
    }
  });
  
  // FIX #13: Global keyboard shortcut for force-answer (Ctrl+Shift+A / Cmd+Shift+A)
  document.addEventListener('keydown', (e) => {
    // Ctrl+Shift+A / Cmd+Shift+A: Force answer current question immediately
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      if (input.value.trim()) {
        send();
      } else if (inputFromSTT || composer.classList.contains('stt-filling')) {
        // Even if question seems incomplete, force send
        send();
      } else {
        showToast('No question to answer', 1500);
      }
    }
  });
  
  // FIX #4: Add tooltip with keyboard shortcuts to send button
  const sendBtn = document.getElementById('send-btn');
  if (sendBtn) {
    const forceKey = ctrlKeys ? 'Ctrl+Shift+A' : '⌘⇧A';
    sendBtn.title = `Send · ${forceKey} to force answer`;
  }

  // Smart toggle
  const smartBtn = $('#smart-toggle');
  smartBtn.addEventListener('click', async () => {
    settings.smart = !settings.smart;
    smartBtn.classList.toggle('on', settings.smart);
    await cue.settingsSet({ smart: settings.smart });
  });

  // Hide / collapse
  let reopenSidebarOnExpand = false;
  function toggleHide() {
    const collapsed = $('#panel-wrap').classList.toggle('collapsed');
    const btn = $('#hide-btn');
    btn.classList.toggle('collapsed', collapsed);
    const label = btn.querySelector('.tb-hide-label');
    const text = collapsed ? 'Show' : 'Hide';
    if (label) label.textContent = text;
    btn.title = text;
    btn.setAttribute('aria-label', text);
    if (collapsed) {
      reopenSidebarOnExpand = sidebarOpen;
      if (sidebarOpen) hideSidebar();
    } else if (reopenSidebarOnExpand) {
      showSidebar();
    }
  }
  $('#hide-btn').addEventListener('click', toggleHide);
  cue.on('hide:toggle', toggleHide);
  // The tray's Show (owner D1): open the panel if Hide had collapsed it.
  cue.on('panel:show', () => { if ($('#panel-wrap').classList.contains('collapsed')) toggleHide(); });

  const OPACITY_MIN = 0.2;
  function clampOpacity(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 1;
    return Math.min(1, Math.max(OPACITY_MIN, Math.round(n * 100) / 100));
  }
  function opacityToPercent(value) { return Math.round(clampOpacity(value) * 100); }
  function persistOpacitySoon() {
    clearTimeout(persistOpacitySoon.timer);
    persistOpacitySoon.timer = setTimeout(() => {
      if (!settings) return;
      cue.settingsSet({ opacity: settings.opacity }).then((next) => { if (next) settings = next; }).catch(() => {});
    }, 400);
  }
  function applyOpacity(value, persist) {
    const opacity = clampOpacity(value);
    const percent = opacityToPercent(opacity);
    if (settings) settings.opacity = opacity;
    document.documentElement.style.setProperty('--cue-opacity', String(opacity));
    const tb = $('#tb-opacity-slider');
    const tbVal = $('#tb-opacity-value');
    const s = $('#s-opacity-slider');
    const sVal = $('#s-opacity-value');
    if (tb) tb.value = String(percent);
    if (tbVal) tbVal.textContent = percent + '%';
    if (s) s.value = String(percent);
    if (sVal) sVal.textContent = percent + '%';
    if (persist) persistOpacitySoon();
  }
  function toggleOpacityPopover(force) {
    const pop = $('#opacity-popover');
    const btn = $('#opacity-btn');
    if (!pop || !btn) return;
    const open = force != null ? force : pop.classList.contains('hidden');
    pop.classList.toggle('hidden', !open);
    btn.classList.toggle('on', open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    document.getElementById('app').classList.toggle('opacity-open', open);
  }
  $('#opacity-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleOpacityPopover();
  });
  document.addEventListener('click', (e) => {
    const wrap = document.querySelector('.tb-opacity-wrap');
    if (wrap && !wrap.contains(e.target)) toggleOpacityPopover(false);
  });
  ['tb-opacity-slider', 's-opacity-slider'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener('input', () => applyOpacity(Number(el.value) / 100, true));
    el.addEventListener('change', () => applyOpacity(Number(el.value) / 100, true));
  });

  // Stop = start/stop listening. Kick off system-audio capture straight from the click so
  // the user-gesture is fresh for getDisplayMedia (loopback capture needs it).
  $('#stop-btn').addEventListener('click', async () => {
    const turningOn = !$('#stop-btn').classList.contains('active');
    if (turningOn) {
      // startSystemAudio may fail (user cancels, no permission) — that's OK,
      // mic will still work and capture will toggle regardless
      try { await startSystemAudio(); } catch (_) { /* handled inside startSystemAudio */ }
    }
    const active = await cue.captureToggle();
    if (turningOn && !active) stopSystemAudio();
  });

  // Transcript toggle removed — sidebar now auto-opens with listening

  // Clear transcript
  const clearTranscriptBtn = document.getElementById('clear-transcript-btn');
  if (clearTranscriptBtn) {
    clearTranscriptBtn.addEventListener('click', async () => {
      await cue.clearTranscript();
      // Also clear the floating interim bar
      if (interimEl) { interimEl.textContent = ''; interimEl.classList.remove('show'); }
      transcriptInterimEl = null;
      clearTranscriptSidebar();
      // Only a question auto-filled from the transcript goes; anything the user typed stays.
      if (inputFromSTT) hardClearSTTFill();
      showToast('Transcript cleared.', 2500);
    });
  }

  // ---- capture: mic (renderer side) — uses AudioWorklet (modern, off-main-thread) ----
  let audioCtx = null, micStream = null, micWorklet = null;
  // Generation counter: startMic() awaits getUserMedia, so a second call (or a
  // stopMic()) can land mid-flight. Each start bumps the generation and bails
  // if it is no longer current, otherwise two capture pipelines end up feeding
  // the "you" channel at once — every slice of speech arrives twice, which the
  // transcriber can't make sense of — and the orphaned one keeps the mic hot.
  let micGen = 0;
  async function startMic() {
    if (micStream) return;
    const gen = ++micGen;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 16000
        }
      });
      if (gen !== micGen || micStream) {
        // Superseded while we were waiting: another start won, or a stop came in.
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      micStream = stream;
      // getUserMedia can resolve with a stream that has no usable audio track
      // (e.g. a virtual/placeholder device, or a device that was unplugged
      // between permission grant and capture start). Fail loudly here instead
      // of silently wiring up an AudioWorklet to nothing — that produces the
      // "cue never hears me, no error shown" symptom with no diagnostic at all.
      const [track] = micStream.getAudioTracks();
      if (!track) {
        micStream.getTracks().forEach((t) => t.stop());
        micStream = null;
        showStatus('No microphone audio track was available. Check Windows Sound settings for a working default input device, then try again.');
        return;
      }
      cue.log('mic stream started: track=' + (track.label || '(no label — permission may be stale)') + ' muted=' + track.muted);
      audioCtx = new AudioContext({ sampleRate: 16000 });

      // Use AudioWorklet for low-latency, off-main-thread processing
      try {
        await audioCtx.audioWorklet.addModule('audio-worklet-processor.js');
        const source = audioCtx.createMediaStreamSource(micStream);
        micWorklet = new AudioWorkletNode(audioCtx, 'cue-audio-processor');
        micWorklet.port.onmessage = (e) => {
          cue.micPcm(e.data);
        };
        source.connect(micWorklet);
        // Don't connect to destination — we just capture, don't play
        cue.log('mic AudioWorklet processor attached');
      } catch (workletErr) {
        // Fallback to ScriptProcessor if AudioWorklet fails (shouldn't happen in Electron 33+)
        cue.log('AudioWorklet failed, falling back to ScriptProcessor: ' + workletErr.message);
        const micNode = audioCtx.createMediaStreamSource(micStream);
        const micProc = audioCtx.createScriptProcessor(4096, 1, 1);
        const sink = audioCtx.createGain(); sink.gain.value = 0;
        micNode.connect(micProc); micProc.connect(sink); sink.connect(audioCtx.destination);
        micProc.onaudioprocess = (e) => {
          const f = e.inputBuffer.getChannelData(0);
          const out = new Int16Array(f.length);
          for (let i = 0; i < f.length; i++) { const s = Math.max(-1, Math.min(1, f[i])); out[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
          cue.micPcm(out.buffer);
        };
        micWorklet = { _legacy: true, proc: micProc, node: micNode, sink };
      }
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      const name = err && err.name;
      cue.log('mic error: ' + name + ' — ' + message);
      // getUserMedia's DOMException.name is the reliable signal here — the
      // .message text varies by Chromium version and isn't meant for users.
      // Distinguishing "no device" from "denied" from "in use elsewhere"
      // turns one generic dead end into three different next actions.
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        showStatus('No microphone was found. Plug one in, or pick a default input device in your OS sound settings, then try again.');
      } else if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
        showStatus(isWindows
          ? 'Microphone permission was denied. Settings → Privacy & security → Microphone → allow cue, then try again.'
          : 'Microphone permission was denied. System Settings → Privacy & Security → Microphone → allow cue, then try again.');
      } else if (name === 'NotReadableError' || name === 'TrackStartError') {
        showStatus('The microphone could not be started — another application may be using it exclusively. Close other apps using the mic and try again.');
      } else {
        showStatus('Microphone capture could not be started. Check your mic permissions and try again.');
      }
    }
  }
  function stopMic() {
    micGen++; // invalidate any startMic() still waiting on getUserMedia
    if (micWorklet) {
      if (micWorklet._legacy) {
        micWorklet.proc.disconnect(); micWorklet.proc.onaudioprocess = null;
        micWorklet.node.disconnect(); micWorklet.sink.disconnect();
      } else {
        micWorklet.disconnect();
      }
      micWorklet = null;
    }
    if (audioCtx) { audioCtx.close(); audioCtx = null; }
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
  }

  // ---- capture: system/meeting audio (getDisplayMedia loopback, in cue's process) ----
  let sysStream = null, sysCtx = null, sysWorklet = null, sysStarting = false;
  async function startSystemAudio() {
    // Called both from the stop-btn click (fresh user gesture for getDisplayMedia) and from the
    // capture:state handler. getDisplayMedia is async, so `if (sysStream) return` alone loses the
    // race and can open a second loopback stream that is then orphaned.
    if (sysStream || sysStarting) return;
    // macOS: asking for meeting audio means asking for a display-capture session, and
    // that session puts the OS screen-recording indicator on the menu bar for the whole
    // call. Default to staying invisible; the user opts in in Settings > Audio.
    if (isMac && !(settings && settings.meetingAudio)) {
      cue.log('system audio: meeting audio is off on macOS -- no display-capture session opened');
      // With a button, the note stays 30 s (and while the pointer is on the panel), and one click turns it on
      // (blind test r2b #5: the note was gone in 4 to 8 s and most people never turned it on).
      const turnOn = document.createElement('button');
      turnOn.textContent = 'Turn Meeting audio on';
      turnOn.dataset.kind = 'meeting-audio';
      turnOn.addEventListener('click', () => { setMeetingAudio(true); const el = document.getElementById('cue-status'); if (el) el.classList.remove('show'); });
      showStatus('Meeting audio is off: cue hears only your microphone, not the other people in the call. While it is on, macOS shows its screen-recording indicator.', turnOn);
      return;
    }
    // Linux gets no sound of the call this way, so do not ask for a screen share (issue 58).
    if (isLinux) {
      showStatus('On Linux, cue hears your microphone only. It does not get the sound of the other people in the call.');
      return;
    }
    sysStarting = true;
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
      cue.log('system audio unavailable: getDisplayMedia not supported');
      showStatus('Meeting audio capture is not available on this device build.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });

      stream.getVideoTracks().forEach((t) => t.stop()); // we only want the audio
      const tracks = stream.getAudioTracks();
      if (!tracks.length) {
        cue.log('system audio: no loopback track on this platform');
        stream.getTracks().forEach((t) => t.stop());
        showStatus(cue.platform === 'win32'
          ? 'No system-audio loopback track detected. Make sure "Share audio" is checked in the screen share dialog, and that your audio device is not in exclusive mode.'
          : cue.platform === 'linux'
            ? 'On Linux, cue hears your microphone only. It does not get the sound of the other people in the call.'
            : 'No system-audio loopback track detected. Meeting audio needs macOS 14.4+ — your screen and microphone still work.');
        return;
      }
      sysStream = stream;
      sysCtx = new AudioContext({ sampleRate: 16000 });

      // Use AudioWorklet for system audio too
      try {
        await sysCtx.audioWorklet.addModule('audio-worklet-processor.js');
        const source = sysCtx.createMediaStreamSource(new MediaStream(tracks));
        sysWorklet = new AudioWorkletNode(sysCtx, 'cue-audio-processor');
        sysWorklet.port.onmessage = (e) => {
          cue.systemPcm(e.data);
        };
        source.connect(sysWorklet);
        cue.log('system audio: AudioWorklet capturing loopback');
      } catch (workletErr) {
        // Fallback to ScriptProcessor
        cue.log('system audio AudioWorklet failed, using ScriptProcessor: ' + workletErr.message);
        const sysNode = sysCtx.createMediaStreamSource(new MediaStream(tracks));
        const sysProc = sysCtx.createScriptProcessor(4096, 1, 1);
        const sink = sysCtx.createGain(); sink.gain.value = 0;
        sysNode.connect(sysProc); sysProc.connect(sink); sink.connect(sysCtx.destination);
        sysProc.onaudioprocess = (e) => {
          const f = e.inputBuffer.getChannelData(0);
          const out = new Int16Array(f.length);
          for (let i = 0; i < f.length; i++) { const s = Math.max(-1, Math.min(1, f[i])); out[i] = s < 0 ? s * 0x8000 : s * 0x7fff; }
          cue.systemPcm(out.buffer);
        };
        sysWorklet = { _legacy: true, proc: sysProc, node: sysNode, sink };
      }
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      cue.log('system audio error: ' + message);
      showStatus('Meeting audio could not be started. Grant screen/audio access to cue and try again.');
    } finally {
      sysStarting = false;
    }
  }
  // Meeting audio on or off. It is saved at once, and during a session it starts or stops at once (blind test
  // r2b #10: it changed only at the next Start session, so the call's other side was never captured). Called
  // from a click: getDisplayMedia needs that gesture.
  async function setMeetingAudio(on) {
    settings.meetingAudio = !!on;
    try { await cue.settingsSet({ meetingAudio: !!on }); } catch (_) { /* the Settings sheet saves it again */ }
    if (!$('#stop-btn').classList.contains('active')) return;
    if (on) { try { await startSystemAudio(); } catch (_) { /* startSystemAudio says why */ } } else stopSystemAudio();
  }
  function stopSystemAudio() {
    if (sysWorklet) {
      if (sysWorklet._legacy) {
        sysWorklet.proc.disconnect(); sysWorklet.proc.onaudioprocess = null;
        sysWorklet.node.disconnect(); sysWorklet.sink.disconnect();
      } else {
        sysWorklet.disconnect();
      }
      sysWorklet = null;
    }
    if (sysCtx) { sysCtx.close(); sysCtx = null; }
    if (sysStream) { sysStream.getTracks().forEach((t) => t.stop()); sysStream = null; }
  }

  // ---- STT / VAD status helpers ------------------------------------------
  // Live dot states: 'off' | 'idle' | 'speaking' | 'transcribing'
  function setLiveDotState(dotState) {
    const dot = document.getElementById('live-dot');
    if (!dot) return;
    dot.classList.remove('off', 'idle', 'speaking', 'transcribing');
    dot.classList.add(dotState);
    const labels = {
      off:          'Not listening',
      idle:         'Listening — silence detected',
      speaking:     'Speech detected',
      transcribing: 'Transcribing…'
    };
    dot.title = labels[dotState] || '';
  }

  let sttState = 'disconnected';

  const STT_LABELS = {
    disconnected: 'Transcription off',
    connecting: 'Starting transcription…',
    loading: 'Starting transcription…',
    streaming: 'Transcription running',
    batch: 'Transcription running',
    local: 'Transcription running',
    stopping: 'Stopping transcription…',
    stopped: 'Transcription stopped',
    error: 'Transcription error'
  };

  function setSttState(state) {
    sttState = state;
    const label = document.getElementById('stt-status');
    if (!label) return;
    label.textContent = STT_LABELS[state];
    label.className = 'stt-status stt-' + state;
  }

  function updateSttStatus({ active, streaming } = {}) {
    if (active === false) setSttState('disconnected');
    else if (active === true) setSttState(streaming ? 'connecting' : 'batch');
  }

  // ---- transcript history sidebar (hidden by default, manual toggle) ----
  let tsSidebarInterimEl = null;
  let sidebarOpen = false;
  // Track last committed row per channel — all chunks from same speaker go in one row
  const tsLastRow = { you: null, them: null };
  const tsRowTimer = { you: null, them: null };
  const TS_SENTENCE_GAP_MS = 10000; // 10s silence = new row

  const SIDEBAR_GAP = 12; // matches the 12px offset in .transcript-sidebar

  function placeSidebar(sidebar) {
    const panel = $('#panel').getBoundingClientRect();
    const needed = sidebar.offsetWidth + SIDEBAR_GAP;
    const areaLeft = screen.availLeft;
    const areaRight = screen.availLeft + screen.availWidth;
    const fitsRight = window.screenX + panel.right + needed <= areaRight;
    const fitsLeft = window.screenX + panel.left - needed >= areaLeft;
    const onLeft = !fitsRight && fitsLeft;
    const over = !fitsRight && !fitsLeft; // a wide panel, or a small screen: on the panel itself
    if (sidebar.classList.contains('left') === onLeft && sidebar.classList.contains('over') === over) return;
    // Switch sides without animating, so the open transition starts from the new side's tucked position.
    sidebar.classList.add('ts-instant');
    sidebar.classList.toggle('left', onLeft);
    sidebar.classList.toggle('over', over);
    void sidebar.offsetWidth;
    sidebar.classList.remove('ts-instant');
  }

  function showSidebar() {
    const sidebar = document.getElementById('transcript-sidebar');
    const historyBtn = document.getElementById('history-btn');
    if (sidebar) {
      placeSidebar(sidebar);
      sidebar.classList.add('open');
    }
    if (historyBtn) historyBtn.classList.add('active');
    sidebarOpen = true;
  }

  function hideSidebar() {
    const sidebar = document.getElementById('transcript-sidebar');
    const historyBtn = document.getElementById('history-btn');
    if (sidebar) sidebar.classList.remove('open');
    if (historyBtn) historyBtn.classList.remove('active');
    sidebarOpen = false;
  }

  function toggleSidebar() {
    if (sidebarOpen) {
      hideSidebar();
    } else {
      showSidebar();
      // FIX #7: Scroll to bottom when opening sidebar
      const list = document.getElementById('ts-list');
      if (list) {
        requestAnimationFrame(() => {
          list.scrollTop = list.scrollHeight;
        });
      }
    }
  }

  // History button toggle
  const historyBtn = document.getElementById('history-btn');
  if (historyBtn) {
    historyBtn.querySelector('.ic').innerHTML = icon('message-square-text', { size: 14 });
    historyBtn.addEventListener('click', toggleSidebar);
  }

  // Close sidebar button
  const closeSidebarBtn = document.getElementById('close-sidebar-btn');
  if (closeSidebarBtn) {
    closeSidebarBtn.addEventListener('click', hideSidebar);
  }

  function appendTranscriptHistoryTurn(channel, text, isInterim) {
    const list = document.getElementById('ts-list');
    if (!list) return;

    // Remove placeholder on first real turn
    const ph = list.querySelector('.ts-placeholder');
    if (ph) ph.remove();

    if (isInterim) {
      // Update the single floating interim row
      if (!tsSidebarInterimEl) {
        tsSidebarInterimEl = document.createElement('div');
        tsSidebarInterimEl.className = 'ts-turn ts-' + channel + ' ts-interim-row';
        const chLabel = document.createElement('span');
        chLabel.className = 'ts-channel';
        chLabel.textContent = channel === 'them' ? 'Them' : 'You';
        const txt = document.createElement('span');
        txt.className = 'ts-text ts-interim';
        tsSidebarInterimEl.appendChild(chLabel);
        tsSidebarInterimEl.appendChild(txt);
        list.appendChild(tsSidebarInterimEl);
      }
      tsSidebarInterimEl.querySelector('.ts-text').textContent = text;
    } else {
      // Remove interim row
      if (tsSidebarInterimEl) { tsSidebarInterimEl.remove(); tsSidebarInterimEl = null; }

      const existingRow = tsLastRow[channel];
      const useExisting = existingRow && existingRow.isConnected;

      if (useExisting) {
        // Append to existing row — accumulates sentence fragments
        const txt = existingRow.querySelector('.ts-text');
        if (txt) {
          txt.textContent = txt.textContent ? txt.textContent + ' ' + text : text;
        }
      } else {
        // Start a new row (no buttons — just clean history view)
        const row = document.createElement('div');
        row.className = 'ts-turn ts-' + channel;

        const chLabel = document.createElement('span');
        chLabel.className = 'ts-channel';
        chLabel.textContent = channel === 'them' ? 'Them' : 'You';

        const txt = document.createElement('span');
        txt.className = 'ts-text';
        txt.textContent = text;

        row.appendChild(chLabel);
        row.appendChild(txt);
        list.appendChild(row);
        tsLastRow[channel] = row;
      }

      // Reset silence timer
      clearTimeout(tsRowTimer[channel]);
      tsRowTimer[channel] = setTimeout(() => { tsLastRow[channel] = null; }, TS_SENTENCE_GAP_MS);

      // When THIS channel speaks, reset the OTHER channel's row
      const other = channel === 'you' ? 'them' : 'you';
      clearTimeout(tsRowTimer[other]);
      tsLastRow[other] = null;

      list.scrollTop = list.scrollHeight;
    }
  }

  function clearTranscriptSidebar() {
    const list = document.getElementById('ts-list');
    if (list) list.innerHTML = '<div class="ts-placeholder">Conversation history will appear here when listening.</div>';
    tsSidebarInterimEl = null;
    tsLastRow.you = null; tsLastRow.them = null;
    clearTimeout(tsRowTimer.you); clearTimeout(tsRowTimer.them);
  }

  // ---- events from main --------------------------------------------------
  cue.on('capture:state', ({ active, streaming, mode }) => {
    setLiveDotState(active ? 'idle' : 'off');
    setSessionButton(active);
    // FIX #4: Add .listening class to composer when capture is active
    composer.classList.toggle('listening', active);
    // startSystemAudio() is called directly from the stop-button click handler
    // so that the getDisplayMedia request has a fresh user gesture.
    // Here we only start the mic (no gesture required) and stop everything on deactivate.
    if (active) {
      startMic();
      // Don't auto-open sidebar — user can toggle it manually
    } else {
      stopMic();
      stopSystemAudio();
      // FIX #2: Clear interim element when capture stops
      if (interimEl) {
        interimEl.textContent = '';
        interimEl.classList.remove('show');
      }
      // Don't auto-close sidebar — let user keep it open if they want
    }
    if (active && mode === 'local') setSttState('local');
    else updateSttStatus({ active, streaming });
  });

  // ---- real-time transcript display (interim + final) ----
  let interimEl = null;
  function getOrCreateInterimEl() {
    if (!interimEl) {
      interimEl = document.createElement('div');
      interimEl.className = 'interim-transcript';
      // Insert into panel-main (the left column), before the action row
      const panelMain = document.getElementById('panel-main');
      const actionRow = document.getElementById('action-row');
      if (panelMain && actionRow && actionRow.parentNode === panelMain) {
        panelMain.insertBefore(interimEl, actionRow);
      } else if (panelMain) {
        panelMain.appendChild(interimEl);
      } else {
        document.getElementById('panel').appendChild(interimEl);
      }
    }
    return interimEl;
  }
  // FIX #12: Show interim text in input box (grayed/italic) before final arrives
  let inputInterimEl = null;
  function showInterimInInput(text) {
    if (!inputInterimEl) {
      inputInterimEl = document.createElement('span');
      inputInterimEl.className = 'input-interim';
      // FIX #2: Insert into composer (not input-area) for correct positioning
      composer.appendChild(inputInterimEl);
    }
    inputInterimEl.textContent = text;
    inputInterimEl.style.display = text ? 'block' : 'none';
  }
  function clearInputInterim() {
    if (inputInterimEl) {
      inputInterimEl.textContent = '';
      inputInterimEl.style.display = 'none';
    }
  }
  
  // The last line cue heard stays in the panel during a session (blind test r2 #43: with batch transcription
  // the panel showed nothing from the call; the words were only behind "Transcription history").
  function showHeardLine(channel, text) {
    if (!$('#stop-btn').classList.contains('active')) return;
    const el = getOrCreateInterimEl();
    el.textContent = `${channel === 'them' ? 'Them' : 'You'}: ${text}`;
    el.classList.add('show', 'heard');
  }
  cue.on('stt:interim', ({ channel, text }) => {
    setLiveDotState('transcribing');
    const el = getOrCreateInterimEl();
    el.classList.remove('heard');
    const label = channel === 'them' ? 'Them' : 'You';
    el.textContent = `${label}: ${text}`;
    el.classList.add('show');
    appendTranscriptHistoryTurn(channel, text, true); // update sidebar interim
    
    // FIX #12: Show interviewer's interim speech in input area
    if (channel === 'them' && !screenMode && !input.value.trim()) {
      showInterimInInput(text);
    }
  });
  cue.on('stt:final', ({ channel, text }) => {
    setLiveDotState('idle');
    // The final line replaces the interim one and stays until the next line
    if (text) showHeardLine(channel, text);
    else if (interimEl) { interimEl.textContent = ''; interimEl.classList.remove('show'); }
    clearTranscriptInterim();
    clearInputInterim(); // FIX #12: Clear interim text from input area
    // sidebar: the final turn is added via the 'transcript' event below
  });
  cue.on('stt:status', ({ channel, status, provider }) => {
    cue.log(`[stt] ${provider || channel || 'unknown'} ${status}`);
    if (provider === 'local') {
      const localStates = {
        loading: 'loading',
        ready: 'local',
        transcribing: 'local',
        stopping: 'stopping',
        off: 'disconnected',
        error: 'error'
      };
      if (localStates[status]) setSttState(localStates[status]);
      if (status === 'loading') setSessionButton(true);
      if (status === 'off' || status === 'error') setSessionButton(false);
      if (status === 'loading' || status === 'transcribing' || status === 'stopping') setLiveDotState('transcribing');
      if (status === 'ready') setLiveDotState('idle');
      if (status === 'off') setLiveDotState('off');
      return;
    }
    if (status === 'connected') setSttState('streaming');
    // Transcription stopped for good (balance, key, provider): the session goes on, the words do not.
    if (status === 'stopped') { setSttState('stopped'); setLiveDotState('off'); }
    if (status === 'resumed' && sttState === 'stopped') { setSttState('batch'); setLiveDotState('idle'); }
  });
  cue.on('vad:state', ({ channel, speaking }) => {
    setLiveDotState(speaking ? 'speaking' : 'idle');
  });
  cue.on('slides:update', ({ count, last }) => {
    if (!count) return;
    const title = last && last.caption ? last.caption.split('\n')[0].slice(0, 80) : 'Slide ' + count;
    showToast(`Slide ${count} captured · ${title}`, 3000);
  });
  // A "Copy" button under each finished answer (blind test r2b #25: no way to copy an answer, the recap or
  // the email). It copies the answer's own text through main (the clipboard needs no page permission there).
  function addCopyButton(el) {
    const group = el && el.parentNode;
    if (!group || !(el.dataset.raw || '').trim()) return;
    const btn = document.createElement('button');
    btn.className = 'ai-copy';
    btn.textContent = 'Copy';
    btn.title = 'Copy this answer';
    btn.addEventListener('click', () => {
      // The text as shown (no "#" or "*" marks), so it pastes cleanly into an email.
      cue.copyText(((typeof el.innerText === 'string' && el.innerText) || el.dataset.raw || '').trim());
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1500);
    });
    group.appendChild(btn);
  }
  // One answer block: time, the question bubble, the category pill. The oldest block goes past MAX_RESPONSES.
  function newResponseGroup({ userBubble, category, ts }) {
    responseCount++;
    if (responseCount > MAX_RESPONSES) {
      const oldest = messages.querySelector('.response-group');
      if (oldest) oldest.remove();
      responseCount = MAX_RESPONSES;
    }
    const group = document.createElement('div');
    group.className = 'response-group';
    const sep = document.createElement('div');
    sep.className = 'response-sep';
    sep.textContent = new Date(ts || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    group.appendChild(sep);
    if (userBubble) {
      const b = document.createElement('div');
      b.className = 'user-bubble';
      b.textContent = userBubble;
      group.appendChild(b);
    }
    if (category) {
      const pill = document.createElement('div');
      pill.className = 'category-pill';
      pill.textContent = category.charAt(0).toUpperCase() + category.slice(1);
      group.appendChild(pill);
    }
    return group;
  }
  // The answers of a meeting resumed at launch (blind test r2 #10: they were lost while cue said "Resumed").
  cue.on('answers:restore', ({ answers }) => {
    const list = (answers || []).filter((a) => a && typeof a.text === 'string' && a.text.trim());
    if (!list.length) return;
    clearExample();
    for (const a of list) {
      const group = newResponseGroup(a);
      const el = document.createElement('div');
      el.className = 'ai-text' + (a.small ? ' small' : '');
      el.dataset.raw = a.text;
      el.innerHTML = renderMarkdown(a.text);
      group.appendChild(el);
      messages.appendChild(group);
      addCopyButton(el);
    }
    // The start of the last answer in view, not its end (blind test r2 #34).
    const last = messages.lastElementChild;
    messages.scrollTop = last ? Math.max(0, last.offsetTop - messages.offsetTop) : messages.scrollHeight;
  });
  cue.on('llm:start', ({ userBubble, small, category }) => {
    clearExample(); // the first real answer takes the example's place
    removeFollowUps(); // they are about the newest picture only
    const group = newResponseGroup({ userBubble, category });
    aiEl = document.createElement('div');
    aiEl.className = 'ai-text' + (small ? ' small' : '');
    aiEl.dataset.raw = '';
    caretEl = document.createElement('span');
    caretEl.className = 'ai-caret';
    aiEl.appendChild(caretEl);
    group.appendChild(aiEl);
    messages.appendChild(group);
    pinGroup = group; // the tokens keep the START of this answer in view (owner D4)
    // Scroll #messages directly rather than calling sep.scrollIntoView(): that
    // scrolls *every* scrollable ancestor, and once the panel is tall enough it
    // scrolls the document too, aligning the separator to the top of the window
    // and pushing #toolbar out of view. html/body are overflow:hidden, so there
    // is no scrollbar or wheel gesture to undo it — the Stop/Hide/Quit controls
    // just never come back. One step: the steps of a smooth scroll would read
    // as the person scrolling away.
    scrollMessagesTo(answerStartTop(group));
    setBusy(true);
  });
  cue.on('llm:thinking', () => {
    showThinking();
    onAnswerActivity(); // a long think is not a lost answer: keep the failsafe away
  });
  // A cut answer is asked again with more room: the whole one takes its place.
  cue.on('llm:restart', () => {
    if (!aiEl) return;
    aiEl.dataset.raw = '';
    aiEl.querySelectorAll('.w').forEach((word) => word.remove());
  });
  cue.on('llm:token', ({ text }) => {
    appendToken(text);
    onAnswerActivity(); // nor is a long answer that is still streaming
  });
  cue.on('llm:done', ({ followUps } = {}) => {
    const group = aiEl && aiEl.parentNode;
    finalizeAi(); setBusy(false);
    if (followUps && screenMode && group) { addFollowUps(group); keepAnswerStart(); }
  });
  cue.on('llm:error', ({ message, action, secondary }) => {
    if (!aiEl) startAi(true);
    const answerEl = aiEl;
    aiEl.dataset.raw = message; finalizeAi(); setBusy(false);
    // publik errors carry one action: the renderer's markdown emits no anchors,
    // so a link needs a real button (same pattern as the mic banner).
    if (action && action.kind === 'card') { showPublikCard(); return; }
    // A bad own key carries two: "Switch to publik" (blue) and "Fix my key".
    if (action && action.kind) showStatus(message, [publikActionButton(action), publikActionButton(secondary, true)]);
    // The answer's words point to "the link below": the link stays right under them, in the answer itself
    // (the notice above goes after 30 s; 0.2.23 draft check: "at the link below" with no link).
    if (action && action.kind === 'link' && answerEl) {
      const link = publikActionButton(action);
      if (link) { link.classList.add('answer-action'); answerEl.appendChild(link); keepAnswerStart(); }
    }
  });
  cue.on('transcript', ({ channel, text }) => {
    if (!text || text.trim().length < 2 || /^[?!.,;:\-…]+$/.test(text.trim())) return;
    appendTranscriptHistoryTurn(channel, text, false);
    showHeardLine(channel, text.trim());
    if (screenMode) return; // the last words of the session that ended: for the history, not for the question box
    // Auto-fill the input box with Them (interviewer) speech
    if (channel === 'them') {
      cancelSoftClear(); // Interviewer is speaking, cancel any pending clear
      autoFillInputFromSTT(text);
    } else {
      // User spoke — soft clear (don't immediately wipe, wait to see if they're really answering)
      softClearSTTFill();
    }
  });
  // Transcript of a meeting resumed at launch: sidebar rows only — no
  // auto-fill of the input box, which is for live speech.
  cue.on('transcript:restore', ({ turns }) => {
    for (const t of turns || []) {
      if (!t || !t.text || t.text.trim().length < 2) continue;
      appendTranscriptHistoryTurn(t.channel, t.text, false);
    }
  });
  let statusTimer = null;
  function showStatus(message, button, { persist = false } = {}) {
    let el = document.getElementById('cue-status');
    if (!el) {
      el = document.createElement('div');
      el.id = 'cue-status';
      // Insert into panel-main before the action row
      const panelMain = document.getElementById('panel-main');
      const actionRow = document.getElementById('action-row');
      if (panelMain && actionRow && actionRow.parentNode === panelMain) {
        panelMain.insertBefore(el, actionRow);
      } else if (panelMain) {
        panelMain.appendChild(el);
      } else {
        document.getElementById('panel').appendChild(el);
      }
    }
    el.textContent = message;
    const buttons = (Array.isArray(button) ? button : [button]).filter(Boolean);
    buttons.forEach((b) => el.appendChild(b));
    // What the toast asks for, so a later state can tell it is stale.
    el.dataset.actions = buttons.map((b) => b.dataset.kind || '').join(' ');
    el.classList.add('show');
    clearTimeout(statusTimer);
    // It never closes under the pointer: closing moves the buttons below it up, so a click meant for one
    // landed on another (blind test r2 #45, r2b #20). While the pointer is over the panel it stays.
    const hide = () => {
      if (document.querySelector('#panel:hover')) { statusTimer = setTimeout(hide, 1500); return; }
      el.classList.remove('show');
    };
    // `persist`: the line stays until the next status replaces it (the plan page's line, while the page is open).
    if (!persist) statusTimer = setTimeout(hide, buttons.length ? 30000 : 11000);
  }
  // A toast that asked for Reconnect, a sign-in or a switch is stale once
  // publik is selected and its key is live again (smoke test v0.2.8: the old
  // "disconnected [Reconnect]" toast stayed up to 30 s after Reconnect worked).
  const PUBLIK_FIX_KINDS = ['reconnect', 'disclosure', 'switch', 'fix-key'];
  function clearStalePublikToast(p) {
    if (!p || !p.connected || p.revoked || !settings || settings.provider !== 'publik') return false;
    const el = document.getElementById('cue-status');
    if (!el || !el.classList.contains('show')) return false;
    const kinds = (el.dataset.actions || '').split(' ');
    if (!kinds.some((k) => PUBLIK_FIX_KINDS.includes(k))) return false;
    el.classList.remove('show');
    el.dataset.actions = '';
    clearTimeout(statusTimer);
    return true;
  }
  cue.on('status', ({ message, action, persist }) => {
    cue.log('[status] ' + message);
    // A publik transcription failure carries one button (Reconnect, or a
    // publikhq.com link), the same as a failed question.
    showStatus(message, action && action.kind ? publikActionButton(action) : undefined, { persist: !!persist });
    if (sttState !== 'disconnected') {
      const lower = message.toLowerCase();
      if (lower.includes('error') || lower.includes(' off')) setSttState('error');
    }
  });

  // ---- prep status & smart tooltip helpers -------------------------------


  // ---- AI rules: live char counter + soft cap ---------------------------
  function updateAiRulesCounter() {
    const el = document.getElementById('ai-rules');
    const counter = document.getElementById('ai-rules-count');
    if (!el || !counter) return;
    const n = el.value.length;
    const cap = 2000;
    counter.textContent = String(n);
    counter.classList.toggle('over', n >= cap);
    counter.parentElement.classList.toggle('s-counter-warn', n >= cap - 100);
  }
  const uploadResumeBtn = document.getElementById('upload-resume-btn');
  if (uploadResumeBtn) uploadResumeBtn.addEventListener('click', async () => {
    const res = await cue.pickProfileDocument();
    if (!res || res.canceled) return;
    if (res.error) { showStatus('Résumé import failed: ' + res.error); return; }
    $('#resume-text').value = res.text || '';
    $('#resume-filename').textContent = res.fileName || '';
    showStatus('Imported ' + res.fileName + '. Press Done to keep it.');
  });
  const aiRulesEl = document.getElementById('ai-rules');
  if (aiRulesEl) aiRulesEl.addEventListener('input', updateAiRulesCounter);
  function updateSmartTooltip() {
    if (!settings) return;
    const m = settings.models[settings.provider] || { fast: '', smart: '' };
    const fast = (m.fast || '').trim();
    const smart = (m.smart || '').trim();
    const btn = document.getElementById('smart-toggle');
    if (!btn) return;
    const same = fast.toLowerCase() === smart.toLowerCase();
    btn.classList.toggle('hidden', same);
    if (same) return;
    btn.title = 'Fast: ' + (fast || 'fast model') + ' · Smart: ' + (smart || 'smart model') + ' (higher quality, ~2× slower)';
  }

  // ---- microphone permission banner --------------------------------------
  function showMicPermissionBanner() {
    let banner = document.getElementById('mic-perm-banner');
    if (banner) { banner.classList.add('show'); return; }
    banner = document.createElement('div');
    banner.id = 'mic-perm-banner';
    banner.className = 'show';
    banner.innerHTML =
      '<div class="mic-perm-text">' +
        '<strong>🎙️ Microphone access required</strong><br>' +
        'cue needs microphone permission to hear you during calls. Grant access in System Settings, then restart cue.' +
      '</div>' +
      '<div class="mic-perm-actions"></div>';
    const actions = banner.querySelector('.mic-perm-actions');
    if (cue.platform === 'darwin') {
      const openBtn = document.createElement('button');
      openBtn.textContent = 'Open Microphone Settings';
      openBtn.addEventListener('click', () => cue.openPane('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'));
      actions.appendChild(openBtn);
    }
    const dismissBtn = document.createElement('button');
    dismissBtn.textContent = 'Dismiss';
    dismissBtn.className = 'dismiss';
    dismissBtn.addEventListener('click', () => banner.classList.remove('show'));
    actions.appendChild(dismissBtn);
    const panel = document.getElementById('panel');
    panel.insertBefore(banner, document.getElementById('action-row'));
  }

  // ---- settings ----------------------------------------------------------
  const scrim = $('#settings-scrim');
  function showSettingsTab(name) {
    document.querySelectorAll('.s-tab').forEach((t) => t.classList.toggle('on', t.dataset.tab === name));
    document.querySelectorAll('.s-tab-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== name));
  }
  // Settings always opens on the first tab (publik), with the own-key section
  // closed unless this build has no publik at all.
  function openSettings() {
    fillSettings();
    showSettingsTab('keys');
    const byo = $('#byo-section');
    if (byo) byo.open = !(publikState && publikState.available);
    scrim.classList.remove('hidden');
    refreshWhisperModels();
    // A sign-in finished in the browser shows up here without a restart.
    if (publikState && publikState.connected && !publikState.revoked && cue.publikRefresh) {
      cue.publikRefresh().then((state) => { if (state) { publikState = state; renderPublikBlock(); renderSetupCta(); } }).catch(() => {});
    }
  }
  // Only hide after a successful save. A second closeSettings used to shadow
  // this one and always dismiss the modal, so validation errors (and any
  // settings:set throw) vanished with the panel — keys, models, and résumé
  // looked saved and then came back empty on the next launch.
  let closingSettings = false;
  async function closeSettings() {
    if (closingSettings) return;
    closingSettings = true;
    try {
      if (await saveSettings()) scrim.classList.add('hidden');
      // A save can change what answers, so the first-run prompt follows it.
      renderSetupCta();
    } finally {
      closingSettings = false;
    }
  }
  $('#more-btn').addEventListener('click', openSettings);
  $('#tb-settings-btn').addEventListener('click', openSettings);
  $('#s-close').addEventListener('click', () => { void closeSettings(); });
  scrim.addEventListener('click', (e) => { if (e.target === scrim) void closeSettings(); });

  // Tab switching
  document.querySelectorAll('.s-tab').forEach((tab) => {
    tab.addEventListener('click', async () => {
      if (tab.classList.contains('on')) return;
      if (!(await saveSettings())) return;
      document.querySelectorAll('.s-tab').forEach(t => t.classList.remove('on'));
      document.querySelectorAll('.s-tab-pane').forEach(p => p.classList.add('hidden'));
      tab.classList.add('on');
      const pane = document.querySelector(`.s-tab-pane[data-pane="${tab.dataset.tab}"]`);
      if (pane) pane.classList.remove('hidden');
    });
  });

  function updateCustomProviderFields() {
    const provider = settings.provider;
    document.querySelectorAll('[data-key-for]').forEach((el) => {
      el.classList.toggle('hidden', el.dataset.keyFor !== provider);
    });
    $('#custom-endpoint-settings').classList.toggle('hidden', provider !== 'custom');
    const minimaxRegionSettings = $('#minimax-region-settings');
    if (minimaxRegionSettings) minimaxRegionSettings.classList.toggle('hidden', provider !== 'minimax');
    const azureEndpointSettings = $('#azure-endpoint-settings');
    if (azureEndpointSettings) azureEndpointSettings.classList.toggle('hidden', provider !== 'azure');
    // The closed "Use your own API key instead" section says which own
    // provider is in use, so nobody has to open it to find out.
    const current = $('#byo-current');
    if (current) {
      const names = window.cuePublikCard.PROVIDER_NAMES;
      current.textContent = provider && provider !== 'publik' ? `· using ${names[provider] || provider} now` : '';
    }
    renderPublikBlock();
  }

  // ---- publik API (packaged-build default) --------------------------------
  function publikActionButton(action, secondary) {
    if (!action || !action.kind) return null;
    const btn = document.createElement('button');
    btn.dataset.kind = action.kind;
    if (secondary) btn.classList.add('secondary');
    if (action.kind === 'link' && action.url) {
      btn.textContent = action.label || 'Open publikhq.com';
      btn.addEventListener('click', () => openPublikLink(action.url));
    } else if (action.kind === 'reconnect') {
      btn.textContent = action.label || 'Reconnect';
      // The same path as the overlay Reconnect: a new key, the claim page,
      // the link poll. Only when no claim page opens (already linked, or the
      // mint failed) does the toast say what happened.
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        if (!(await reconnectPublik())) showReconnectResult(publikState);
        renderSetupCta();
      });
    } else if (action.kind === 'disclosure') {
      btn.textContent = 'Sign in with publik';
      btn.addEventListener('click', () => signInWithPublik());
    } else if (action.kind === 'switch') {
      btn.textContent = 'Switch to publik';
      btn.addEventListener('click', () => switchToPublik());
    } else if (action.kind === 'card') {
      btn.textContent = 'Show the publik card';
      btn.addEventListener('click', () => showPublikCard());
    } else if (action.kind === 'fix-key') {
      btn.textContent = action.label || 'Fix my key';
      btn.addEventListener('click', () => fixOwnKey());
    } else {
      return null;
    }
    return btn;
  }

  // What a Reconnect press did, said in the overlay: before, the button only
  // went grey and the person could not tell whether anything happened.
  function showReconnectResult(p) {
    if (!p) return;
    if (p.connected && !p.revoked) {
      const cta = p.settingsCta;
      const linkBtn = cta ? publikActionButton({ kind: 'link', label: cta.label, url: cta.url }) : null;
      showStatus(`publik API is connected again · key ${p.keyId}.${p.claimState !== 'claimed' ? ' Link this computer to your publik account to use your balance.' : ''}`, linkBtn || undefined);
      return;
    }
    const status = p.status && p.status.text ? p.status.text : 'publik API could not reconnect. Open Settings to try again.';
    showStatus(status, publikActionButton({ kind: 'reconnect', label: 'Try again' }));
  }

  // Low starter (CONTRACT §12 / task 3): one non-blocking banner with one
  // link, once per key while it sits below the 20% line — not on every push.
  let lowStarterNoticedFor = null;
  function maybeShowLowStarter(p) {
    if (!p || !p.lowStarter) { lowStarterNoticedFor = null; return; }
    if (lowStarterNoticedFor === p.keyId) return;
    lowStarterNoticedFor = p.keyId;
    showStatus(p.lowStarter.message, publikActionButton(p.lowStarter.action));
  }

  // A button that opens a field to type in: cue gets the keyboard with it, or a key that the person pastes at once
  // goes to the app below (src/panel-keyboard.js).
  function typeIn(field) { cue.panelPressed(true); field.focus(); }

  // "Fix my key": Settings with the own-key section open on the provider in
  // use and its key field selected, so a pasted key replaces the bad one.
  function fixOwnKey() {
    openSettings();
    const section = $('#byo-section');
    if (section) section.open = true;
    const input = document.getElementById(`key-${settings.provider}`);
    if (input) { typeIn(input); if (input.select) input.select(); }
    if (section && section.scrollIntoView) section.scrollIntoView({ block: 'nearest' });
  }

  // "Use my own key": open the closed section at the bottom of the first tab
  // and pick OpenAI, the most common own key.
  function selectByoProvider() {
    const section = $('#byo-section');
    if (section) section.open = true;
    const openaiBtn = document.querySelector('#provider-seg button[data-provider="openai"]');
    if (openaiBtn) openaiBtn.click();
    typeIn($('#key-openai'));
    if (section && section.scrollIntoView) section.scrollIntoView({ block: 'nearest' });
  }

  // Main may write models.publik (aliases from the mint) and the provider;
  // take just those from disk so unsaved edits in Settings survive.
  async function adoptPublikSelection() {
    settings.provider = 'publik';
    try {
      const fresh = await cue.settingsGet();
      if (fresh && fresh.models && fresh.models.publik) settings.models.publik = fresh.models.publik;
    } catch (_) { /* keep the local copy */ }
    document.querySelectorAll('#provider-seg button').forEach((b) => b.classList.remove('on'));
    const m = settings.models.publik || { fast: '', smart: '' };
    $('#model-fast').value = m.fast || ''; $('#model-smart').value = m.smart || '';
    updateCustomProviderFields();
    $('#s-status').textContent = statusText();
    updateSmartTooltip();
    renderSetupCta();
  }

  // After the key is minted: open the claim link (sign in on publikhq.com and
  // link this computer) and watch the wallet until the link lands.
  async function openClaimLink() {
    const view = window.cuePublikCard.cardView(publikState, 'publik');
    if (!view.primary || view.primary.kind !== 'link') return false;
    cue.publikOpen(view.primary.url);
    if (publikState.card && !publikState.cardShown) publikState = await cue.publikCardSeen();
    renderPublikBlock();
    startLinkPoll();
    return true;
  }

  // Every Reconnect button (the overlay prompt, the Settings card, a toast
  // or a failed question): a new key, then the claim page, then the link
  // poll. True when the claim page opened. Before 0.2.10 the toast Reconnect
  // only made the key: the person had to press a second button, and cue did
  // not see the sign-in until the next answer (smoke test v0.2.9).
  async function reconnectPublik() {
    publikState = await cue.publikReconnect();
    renderPublikBlock();
    return openClaimLink();
  }

  // A publikhq.com link from a toast or the first-run card (the claim page,
  // "Link this computer & pick a plan", "Link now"): cue watches the wallet
  // after it opens, so a sign-in there shows here without another answer.
  function openPublikLink(url) {
    cue.publikOpen(url);
    startLinkPoll();
  }

  // The browser does the sign-in; cue learns about it from GET /wallet.
  let linkPollTimer = null;
  function startLinkPoll() {
    clearInterval(linkPollTimer);
    const until = Date.now() + 5 * 60 * 1000;
    linkPollTimer = setInterval(async () => {
      if (Date.now() > until || !publikState || !publikState.connected || publikState.claimState === 'claimed') { clearInterval(linkPollTimer); return; }
      try {
        publikState = await cue.publikRefresh(); renderPublikBlock(); renderSetupCta();
        // Not linked a tick ago (see the check above): say it when it lands.
        showLinkedNotice(publikState);
      } catch (_) { /* next tick */ }
    }, 4000);
  }

  // The moment the sign-in lands: the overlay says so with the balance,
  // in place of any toast that still asked for the link or a Reconnect.
  function showLinkedNotice(p) {
    if (!p || !p.connected || p.revoked || p.claimState !== 'claimed') return false;
    const view = window.cuePublikCard.cardView(p, 'publik');
    if (!view.status) return false;
    showStatus(/[.!?]$/.test(view.status) ? view.status : `${view.status}.`);
    return true;
  }

  // "Sign in with publik": consent first (the disclosure dialog states the
  // cost and the data path; only its button mints a key), then the claim link.
  async function signInWithPublik() {
    if (!publikState || !publikState.available) return;
    if (!publikState.disclosureAccepted) { showPublikDisclosure(); return; }
    if (!publikState.connected || publikState.revoked) {
      publikState = await cue.publikReconnect();
      renderPublikBlock();
    }
    if (settings.provider !== 'publik') { publikState = await cue.publikAcceptDisclosure(); await adoptPublikSelection(); }
    await openClaimLink();
  }

  // "Switch to publik" from an own key. Nothing else changes: the own keys
  // stay saved in the closed section.
  async function switchToPublik() {
    if (!publikState || !publikState.available) return;
    if (!publikState.disclosureAccepted) { showPublikDisclosure(); return; }
    publikState = await cue.publikAcceptDisclosure();
    await adoptPublikSelection();
    if (!(await openClaimLink())) renderPublikBlock();
    // The toast's own "Switch to publik" button lands here too: the overlay
    // prompt and any stale "key did not work" toast follow the new state.
    renderSetupCta();
  }

  async function onPublikPrimary() {
    const view = window.cuePublikCard.cardView(publikState, settings.provider);
    const primary = view.primary;
    if (!primary) return;
    const btn = $('#publik-primary');
    btn.disabled = true;
    try {
      if (primary.kind === 'switch') await switchToPublik();
      else if (primary.kind === 'signin') await signInWithPublik();
      else if (primary.kind === 'link' || primary.kind === 'credit' || primary.kind === 'plan') openPublikLink(primary.url);
      else if (primary.kind === 'reconnect') await reconnectPublik();
    } finally {
      btn.disabled = false;
      renderPublikBlock();
      renderSetupCta();
    }
  }

  function renderPublikBlock() {
    const p = publikState;
    const block = $('#publik-settings');
    if (!block || !p || !settings) return;
    const show = (id, on) => $(id).classList.toggle('hidden', !on);
    const view = window.cuePublikCard.cardView(p, settings.provider);
    block.classList.toggle('hidden', !view.show);
    if (!view.show) return;
    $('#publik-lede').textContent = view.lede;
    $('#publik-cost-note').textContent = p.copy.cost;
    $('#publik-data-note').textContent = p.copy.dataPath;
    // The status sentence: the card view decides it from publik:state, and
    // keeps the gateway's last answer (lastError) when there is one.
    const note = $('#publik-status-note');
    note.classList.toggle('warn', !!view.warn);
    note.textContent = view.status;
    // Low starter: the same sentence the banner used, kept on the card.
    const low = $('#publik-low-note');
    const lowText = settings.provider === 'publik' && p.lowStarter ? p.lowStarter.message : '';
    low.textContent = lowText;
    low.classList.toggle('hidden', !lowText);
    // "Why it costs money" — the one justification sentence (CONTRACT §12).
    $('#publik-why-summary').textContent = p.copy.whyItCostsToggle;
    $('#publik-why-text').textContent = p.copy.whyItCosts;
    // Exactly one primary button, chosen by state (renderer/publik-card.js).
    const primary = $('#publik-primary');
    primary.textContent = view.primary ? view.primary.label : '';
    show('#publik-primary', !!view.primary);
    $('#publik-manage').textContent = view.manage ? view.manage.label : '';
    show('#publik-manage', !!view.manage);
    $('#publik-add-credit').textContent = view.credit ? view.credit.label : '';
    show('#publik-add-credit', !!view.credit);
    show('#publik-disconnect', view.disconnect);
    if (settings.provider === 'publik') $('#s-status').textContent = statusText();
  }
  $('#publik-primary').addEventListener('click', () => { void onPublikPrimary(); });
  $('#publik-manage').addEventListener('click', () => { const v = window.cuePublikCard.cardView(publikState, settings.provider); if (v.manage) cue.publikOpen(v.manage.url); });
  $('#publik-add-credit').addEventListener('click', () => { const v = window.cuePublikCard.cardView(publikState, settings.provider); if (v.credit) { cue.publikOpen(v.credit.url); startLinkPoll(); } });
  $('#publik-pricing').addEventListener('click', () => cue.publikOpen(publikState ? publikState.links.pricingPage : ''));
  $('#publik-disconnect').addEventListener('click', async () => { publikState = await cue.publikDisconnect(); renderPublikBlock(); renderSetupCta(); });
  cue.on('publik:state', (state) => { publikState = state; renderPublikBlock(); renderSetupCta(); maybeShowLowStarter(state); });

  // ---- first-run prompt in the overlay ------------------------------------
  // While nothing can answer, the top of the panel says how to start. With
  // publik in the build that is always "Sign in with publik", never "add a key".
  function renderSetupCta() {
    if (!settings || !publikState) return false;
    clearStalePublikToast(publikState);
    const prompt = window.cuePublikCard.setupPrompt(settings, publikState);
    let el = document.getElementById('setup-cta');
    if (!prompt) {
      if (el) { el.remove(); if (!messages.children.length) showExample(); }
      return false;
    }
    // The example conversation never sits under the prompt: it would read as
    // if cue were already answering.
    messages.querySelectorAll('.is-example').forEach((node) => node.remove());
    if (!el) {
      el = document.createElement('div');
      el.id = 'setup-cta';
      el.className = 'setup-cta';
      const panelMain = document.getElementById('panel-main');
      panelMain.insertBefore(el, panelMain.firstChild);
    }
    el.innerHTML = '';
    const title = document.createElement('div'); title.className = 'setup-title'; title.textContent = prompt.title;
    const body = document.createElement('div'); body.className = 'setup-body'; body.textContent = prompt.body;
    const row = document.createElement('div'); row.className = 'setup-actions';
    const primary = document.createElement('button'); primary.className = 'setup-primary'; primary.id = 'setup-primary'; primary.textContent = prompt.primary.label;
    primary.addEventListener('click', () => { void runSetupAction(prompt.primary.kind); });
    row.appendChild(primary);
    if (prompt.secondary) {
      const secondary = document.createElement('button'); secondary.className = 'setup-secondary'; secondary.textContent = prompt.secondary.label;
      secondary.addEventListener('click', () => { void runSetupAction(prompt.secondary.kind); });
      row.appendChild(secondary);
    }
    el.append(title, body, row);
    return true;
  }
  async function runSetupAction(kind) {
    if (kind === 'signin') await signInWithPublik();
    else if (kind === 'link') await openClaimLink();
    else if (kind === 'switch') await switchToPublik();
    else if (kind === 'reconnect') await reconnectPublik();
    else if (kind === 'byo') { openSettings(); selectByoProvider(); }
    else if (kind === 'fix-key') fixOwnKey();
    else if (kind === 'settings') openSettings();
    renderPublikBlock();
    renderSetupCta();
  }

  // Keys as they were when Settings opened: saveSettings only follows a key
  // the person typed in this visit (see there).
  let keysAtOpen = {};
  function fillSettings() {
    keysAtOpen = { ...(settings.apiKeys || {}) };
    // Keys tab
    document.querySelectorAll('#provider-seg button').forEach((b) => b.classList.toggle('on', b.dataset.provider === settings.provider));
    $('#key-cerebras').value = settings.apiKeys.cerebras || '';
    $('#key-openai').value = settings.apiKeys.openai || '';
    $('#key-anthropic').value = settings.apiKeys.anthropic || '';
    $('#key-groq').value = settings.apiKeys.groq || '';
    $('#key-custom').value = settings.apiKeys.custom || '';
    $('#base-url').value = settings.baseUrl || '';
    updateCustomProviderFields();
    $('#key-gemini').value = settings.apiKeys.gemini || '';
    $('#key-deepgram').value = settings.apiKeys.deepgram || '';
    $('#key-ollama').value = settings.apiKeys.ollama || '';
    $('#key-minimax').value = settings.apiKeys.minimax || '';
    $('#key-deepseek').value = settings.apiKeys.deepseek || '';
    $('#key-atlascloud').value = settings.apiKeys.atlascloud || '';
    document.querySelectorAll('#minimax-region-seg button').forEach((b) => b.classList.toggle('on', b.dataset.region === (settings.minimaxRegion || 'global_en')));
    $('#key-azure').value = settings.apiKeys.azure || '';
    $('#azure-endpoint').value = settings.azureEndpoint || '';
    const m = settings.models[settings.provider] || { fast: '', smart: '' };
    $('#model-fast').value = m.fast; $('#model-smart').value = m.smart;
    fillAppLinkCallers();
    $('#s-status').textContent = statusText();
    // Transcription tab
    document.querySelectorAll('#meeting-audio-seg button').forEach((button) => {
      button.classList.toggle('on', (button.dataset.meetingAudio === 'on') === !!settings.meetingAudio);
    });
    const meetingAudioNote = $('#meeting-audio-note');
    if (meetingAudioNote) {
      meetingAudioNote.textContent = isMac
        ? 'macOS can only capture system audio through a screen-capture session. While this is on, the menu bar shows the screen-recording indicator and Control Center lists cue under \u201cCurrently Sharing\u201d \u2014 visible to everyone you screen-share with. Off by default; your microphone, screen capture and answers are unaffected.'
        : isLinux
          ? 'On Linux, cue hears your microphone only. It does not get the sound of the other people in the call.'
          : 'cue also transcribes the other people in the call, not only your microphone. No recording indicator shows for it.';
    }
    if (isLinux) $('#meeting-audio-hint').textContent = 'not available on Linux';
    document.querySelectorAll('#stt-provider-seg button').forEach((button) => {
      button.classList.toggle('on', button.dataset.sttProvider === (settings.sttProvider || 'auto'));
    });
    const localWhisper = settings.localWhisper || { modelId: 'base.en', language: 'auto', threads: 0 };
    $('#whisper-language').value = localWhisper.language || 'auto';
    $('#whisper-threads').value = Number(localWhisper.threads) || 0;
    // Slides tab (inside Transcription pane)
    const slidesCfg = settings.slides || { enabled: false, intervalMs: 3000 };
    const slidesEnabled = $('#slides-enabled');
    if (slidesEnabled) slidesEnabled.checked = !!slidesCfg.enabled;
    const slidesInterval = $('#slides-interval');
    if (slidesInterval) slidesInterval.value = slidesCfg.intervalMs || 3000;
    // Style tab
    // Résumé tab
    $('#resume-text').value = settings.resumeText || '';
    $('#ai-rules').value = settings.aiRules || '';
    updateAiRulesCounter();
    // Appearance tab
    applyOpacity(settings.opacity, false);
  }

  // Whoever cue has been told it may answer questions for. Empty is the normal
  // state — nothing appears here until something has asked and been allowed.
  async function fillAppLinkCallers() {
    const host = $('#applink-callers');
    if (!host || !cue.appLinkState) return;
    let state;
    try { state = await cue.appLinkState(); } catch (_) { return; }
    const callers = Object.entries((state && state.callers) || {});
    if (!callers.length) {
      host.innerHTML = '<div class="s-caller-empty">Nothing has asked yet.</div>';
      return;
    }
    host.innerHTML = '';
    for (const [id, scopes] of callers) {
      const allowed = Object.entries(scopes)
        .filter(([, record]) => record && record.decision === 'granted')
        .map(([scope]) => (scope === 'action' ? 'control' : 'read'));
      const name = (scopes.read && scopes.read.callerName) || (scopes.action && scopes.action.callerName) || id;

      const row = document.createElement('div');
      row.className = 's-caller';
      const label = document.createElement('span');
      label.textContent = name + ' — ' + (allowed.length ? allowed.join(' + ') : 'denied');
      label.title = id;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Forget';
      button.addEventListener('click', async () => {
        await cue.appLinkRevoke(id);
        fillAppLinkCallers();
      });
      row.append(label, button);
      host.append(row);
    }
  }

  function statusText() {
    const k = settings.apiKeys;
    const labels = { publik: 'publik', cerebras: 'Cerebras', openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Gemini', deepgram: 'Deepgram', custom: 'Custom', ollama: 'Ollama', groq: 'Groq', minimax: 'MiniMax', deepseek: 'DeepSeek', atlascloud: 'Atlas Cloud', azure: 'Azure AI Foundry' };
    const has = Object.keys(labels).filter((p) => k[p]).map((p) => labels[p]);
    const publikPart = settings.provider === 'publik' && publikState
      ? ` · ${publikState.footLabel}`
      : '';
    // 'auto' walks the same fallback chain src/stt.js builds; an explicit choice
    // is reported as-is so the status line matches what will actually be used.
    const selectedSttProvider = settings.sttProvider || 'auto';
    const publikStt = settings.provider === 'publik' && publikState && publikState.connected && !publikState.revoked;
    // With publik as the provider, Auto means publik API only (src/stt.js
    // publikOwnsAutoAudio); own keys count only for another provider.
    const automaticStt = settings.provider === 'publik'
      ? (publikStt ? 'publik API' : 'none')
      : (k.openai ? 'OpenAI Realtime' : (k.groq ? 'Groq Whisper' : (k.gemini ? 'Gemini' : 'none')));
    const stt = selectedSttProvider === 'auto' ? automaticStt : selectedSttProvider;
    return `${labels[settings.provider] || settings.provider}${publikPart} · STT: ${stt}`;
  }

  document.querySelectorAll('#provider-seg button').forEach((b) => b.addEventListener('click', () => {
    settings.provider = b.dataset.provider;
    document.querySelectorAll('#provider-seg button').forEach((x) => x.classList.toggle('on', x === b));
    updateCustomProviderFields();
    const m = settings.models[settings.provider] || { fast: '', smart: '' };
    $('#model-fast').value = m.fast; $('#model-smart').value = m.smart;
    $('#s-status').textContent = statusText();
    updateSmartTooltip();
  }));
  document.querySelectorAll('#minimax-region-seg button').forEach((b) => b.addEventListener('click', () => {
    settings.minimaxRegion = b.dataset.region;
    document.querySelectorAll('#minimax-region-seg button').forEach((x) => x.classList.toggle('on', x === b));
  }));
  document.querySelectorAll('#meeting-audio-seg button').forEach((button) => button.addEventListener('click', () => {
    const on = button.dataset.meetingAudio === 'on';
    document.querySelectorAll('#meeting-audio-seg button').forEach((candidate) => {
      candidate.classList.toggle('on', candidate === button);
    });
    if (on !== !!settings.meetingAudio) setMeetingAudio(on);
  }));

  document.querySelectorAll('#stt-provider-seg button').forEach((button) => button.addEventListener('click', () => {
    settings.sttProvider = button.dataset.sttProvider;
    document.querySelectorAll('#stt-provider-seg button').forEach((candidate) => {
      candidate.classList.toggle('on', candidate === button);
    });
    $('#s-status').textContent = statusText();
  }));

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
    const units = ['B', 'KB', 'MB', 'GB'];
    const unitIndex = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const value = bytes / (1024 ** unitIndex);
    return `${value >= 10 || unitIndex < 2 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
  }

  function getSelectedWhisperModel() {
    if (!whisperOverview) return null;
    return whisperOverview.models.find((model) => model.id === $('#whisper-model').value) || null;
  }

  function renderWhisperModelState() {
    const model = getSelectedWhisperModel();
    if (!model) return;
    const language = model.englishOnly ? 'English only' : 'Multilingual';
    const recommendation = model.recommended ? ' · recommended default' : '';
    const partial = model.partialBytes > 0 && !model.installed
      ? ` · ${formatBytes(model.partialBytes)} ready to resume`
      : '';
    $('#whisper-model-detail').textContent = `${formatBytes(model.bytes)} · ${language} · ${model.quantization} · ${model.hardwareTier}${recommendation}${partial}`;

    const progressWrap = $('#whisper-progress-wrap');
    const progressPercent = model.bytes > 0 ? Math.floor((model.partialBytes / model.bytes) * 100) : 0;
    progressWrap.classList.toggle('hidden', !model.downloading);
    $('#whisper-progress').value = progressPercent;
    $('#whisper-progress-label').textContent = `${progressPercent}%`;
    $('#whisper-download').disabled = model.installed || model.downloading;
    $('#whisper-download').textContent = model.installed ? 'Installed' : (model.partialBytes ? 'Resume' : 'Download');
    $('#whisper-cancel').classList.toggle('hidden', !model.downloading);
    $('#whisper-import').disabled = model.downloading;
    $('#whisper-delete').disabled = (model.installedBytes === 0 && model.partialBytes === 0) || model.downloading;
  }

  async function refreshWhisperModels() {
    const status = $('#whisper-status');
    try {
      const previousSelection = $('#whisper-model').value || settings.localWhisper?.modelId || 'base.en';
      whisperOverview = await cue.whisperModels();
      const runtimeBadge = $('#whisper-runtime-status');
      runtimeBadge.classList.toggle('ready', whisperOverview.runtime.available);
      runtimeBadge.classList.toggle('error', !whisperOverview.runtime.available);
      // Plain words (blind test r2 #41, r2b #28): the version and the platform stay in the tooltip.
      runtimeBadge.textContent = whisperOverview.runtime.available ? 'Ready' : 'Not in this download';
      runtimeBadge.title = whisperOverview.runtime.available
        ? `whisper.cpp v${whisperOverview.runtime.version} · ${whisperOverview.runtime.target}`
        : (whisperOverview.runtime.message || '');

      const select = $('#whisper-model');
      select.innerHTML = '';
      for (const model of whisperOverview.models) {
        const option = document.createElement('option');
        option.value = model.id;
        option.textContent = `${model.label} — ${formatBytes(model.bytes)}${model.recommended ? ' (recommended)' : ''}${model.installed ? ' ✓' : ''}`;
        select.appendChild(option);
      }
      const selectionExists = whisperOverview.models.some((model) => model.id === previousSelection);
      select.value = selectionExists ? previousSelection : 'base.en';
      if (!settings.localWhisper) settings.localWhisper = {};
      settings.localWhisper.modelId = select.value;
      status.textContent = whisperOverview.runtime.available
        ? 'Model files are verified before they can be loaded.'
        : 'Local transcription is not part of this download. Auto, OpenAI and Custom work without it.';
      renderWhisperModelState();
    } catch (error) {
      status.textContent = `Could not load local model information: ${error.message}`;
    }
  }

  $('#whisper-model').addEventListener('change', () => {
    if (!settings.localWhisper) settings.localWhisper = {};
    settings.localWhisper.modelId = $('#whisper-model').value;
    renderWhisperModelState();
  });

  $('#whisper-download').addEventListener('click', async () => {
    const model = getSelectedWhisperModel();
    if (!model) return;
    model.downloading = true;
    renderWhisperModelState();
    $('#whisper-status').textContent = `Downloading ${model.id}. You can cancel and resume later.`;
    try {
      await cue.whisperModelDownload(model.id);
      $('#whisper-status').textContent = `${model.id} downloaded and verified.`;
    } catch (error) {
      $('#whisper-status').textContent = error.message.includes('cancelled')
        ? `${model.id} download paused. Progress was kept.`
        : `Download failed: ${error.message}`;
    } finally {
      await refreshWhisperModels();
    }
  });

  $('#whisper-cancel').addEventListener('click', async () => {
    const model = getSelectedWhisperModel();
    if (model) await cue.whisperModelCancel(model.id);
  });

  $('#whisper-import').addEventListener('click', async () => {
    const model = getSelectedWhisperModel();
    if (!model) return;
    $('#whisper-status').textContent = `Verifying imported ${model.id}…`;
    try {
      const result = await cue.whisperModelImport(model.id);
      $('#whisper-status').textContent = result.cancelled ? 'Import cancelled.' : `${model.id} imported and verified.`;
    } catch (error) {
      $('#whisper-status').textContent = `Import failed: ${error.message}`;
    } finally {
      await refreshWhisperModels();
    }
  });

  $('#whisper-delete').addEventListener('click', async () => {
    const model = getSelectedWhisperModel();
    if (!model || !window.confirm(`Delete the ${model.id} model (${formatBytes(model.bytes)}) from this computer?`)) return;
    try {
      await cue.whisperModelDelete(model.id);
      $('#whisper-status').textContent = `${model.id} deleted.`;
    } catch (error) {
      $('#whisper-status').textContent = `Delete failed: ${error.message}`;
    } finally {
      await refreshWhisperModels();
    }
  });

  cue.on('whisper:download-progress', (progress) => {
    if (!whisperOverview) return;
    const model = whisperOverview.models.find((candidate) => candidate.id === progress.modelId);
    if (!model) return;
    model.partialBytes = progress.receivedBytes;
    model.downloading = true;
    if ($('#whisper-model').value === progress.modelId) {
      $('#whisper-progress-wrap').classList.remove('hidden');
      $('#whisper-progress').value = progress.percent;
      $('#whisper-progress-label').textContent = `${progress.percent}%`;
      $('#whisper-model-detail').textContent = `${formatBytes(progress.receivedBytes)} of ${formatBytes(progress.totalBytes)}`;
    }
  });
  cue.on('whisper:models-changed', () => refreshWhisperModels());

  async function saveSettings() {
    // Keys
    settings.apiKeys.cerebras = $('#key-cerebras').value.trim();
    settings.apiKeys.openai = $('#key-openai').value.trim();
    settings.apiKeys.anthropic = $('#key-anthropic').value.trim();
    settings.apiKeys.groq = $('#key-groq').value.trim();
    settings.apiKeys.custom = $('#key-custom').value.trim();
    settings.baseUrl = $('#base-url').value.trim();
    settings.apiKeys.gemini = $('#key-gemini').value.trim();
    settings.apiKeys.deepgram = $('#key-deepgram').value.trim();
    settings.apiKeys.ollama = $('#key-ollama').value.trim();
    settings.apiKeys.minimax = $('#key-minimax').value.trim();
    settings.apiKeys.deepseek = $('#key-deepseek').value.trim();
    settings.apiKeys.atlascloud = $('#key-atlascloud').value.trim();
    settings.apiKeys.azure = $('#key-azure').value.trim();
    settings.azureEndpoint = $('#azure-endpoint').value.trim();
    if (!settings.models[settings.provider]) settings.models[settings.provider] = {};
    settings.models[settings.provider].fast = $('#model-fast').value.trim();
    settings.models[settings.provider].smart = $('#model-smart').value.trim();
    // If the active provider still has no key, but the user just filled in a
    // key for a different provider (without touching the Provider selector —
    // the flow both bug reports describe), switch to that provider. Without
    // this, `settings.provider` stays on its default ('openai') forever and
    // cue keeps reporting itself unconfigured even though a valid key was
    // saved for the provider the user actually meant to use.
    // The renderer never sees the publik key (apiKeys.publik is always ''),
    // so "the active provider has no key" was always true for publik: every
    // Settings close sent a person who had just picked publik back to an old
    // own key (smoke test 2026-11-02, a 0.2.4 file with an OpenAI key). Two
    // rules now: a connected publik stays selected, and only a key typed in
    // this visit can move the provider.
    const publikLive = settings.provider === 'publik' && !!(publikState && publikState.connected && !publikState.revoked);
    if (!publikLive && !settings.apiKeys[settings.provider]) {
      const keyedProviders = ['cerebras', 'openai', 'anthropic', 'gemini', 'groq', 'minimax', 'deepseek', 'atlascloud', 'azure'];
      const justFilled = keyedProviders.find((p) => settings.apiKeys[p] && settings.apiKeys[p] !== (keysAtOpen[p] || ''));
      if (justFilled) settings.provider = justFilled;
    }
    // Transcription
    if (!settings.localWhisper) settings.localWhisper = {};
    settings.localWhisper.modelId = $('#whisper-model').value || settings.localWhisper.modelId || 'base.en';
    settings.localWhisper.language = $('#whisper-language').value || 'auto';
    settings.localWhisper.threads = Math.max(0, Math.min(64, Number.parseInt($('#whisper-threads').value, 10) || 0));
    // Slides (opt-in, memory-only)
    if (!settings.slides) settings.slides = {};
    const slidesEnabledEl = $('#slides-enabled');
    const slidesIntervalEl = $('#slides-interval');
    if (slidesEnabledEl) settings.slides.enabled = !!slidesEnabledEl.checked;
    if (slidesIntervalEl) {
      const v = Number.parseInt(slidesIntervalEl.value, 10) || 3000;
      settings.slides.intervalMs = Math.max(1500, Math.min(15000, v));
    }
    // Style tab
    // Résumé tab
    settings.resumeText = $('#resume-text').value.trim();
    settings.aiRules = $('#ai-rules').value.trim();
    // Appearance tab
    const opacitySlider = $('#s-opacity-slider');
    if (opacitySlider) settings.opacity = clampOpacity(Number(opacitySlider.value) / 100);
    try {
      settings = await cue.settingsSet(settings);
      keysAtOpen = { ...(settings.apiKeys || {}) };
      $('#s-status').textContent = statusText();
      updateSmartTooltip();
      return true;
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      $('#s-status').textContent = message;
      typeIn($('#base-url'));
      return false;
    }
  }

  // ---- meeting or screen mode (report faf240dd) --------------------------
  // Main keeps the mode and tells it with the panel's size (panel:size), before the window shows the first time.
  // styles.css html.screen-mode hides what belongs to a meeting.
  let screenMode = false;
  function paintPlaceholder() {
    const keys = (list) => list.map((k) => `<span class="keycap">${k}</span>`).join('');
    placeholder.innerHTML = screenMode
      ? `Ask, or press ${keys(['⏎'])} for the answer`
      : `Ask about your screen or conversation, or ${keys([ctrlKeys ? 'Ctrl' : '⌘', '⇧', '⏎'])} for Smart assist`;
  }
  // A note of the session that ended ("cue hears only your microphone …") is not true in screen mode.
  function hideListeningNotes() {
    const note = document.getElementById('cue-status'), banner = document.getElementById('mic-perm-banner');
    if (note && /microphone|meeting audio|loopback/i.test(note.textContent)) note.classList.remove('show');
    if (banner) banner.classList.remove('show');
  }
  function applyMode(mode) {
    screenMode = mode === 'screen';
    document.documentElement.classList.toggle('screen-mode', screenMode);
    document.querySelectorAll('[data-panel-mode]').forEach((b) => {
      const on = (b.dataset.panelMode === 'screen') === screenMode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    if (settings) settings.panelMode = mode;
    if (screenMode) {
      if (inputFromSTT) hardClearSTTFill(); // words from the call, never what the person typed
      hideListeningNotes();
    }
    if (!screenMode) removeFollowUps();
    paintPlaceholder();
    if (messages.querySelector('.is-example')) showExample();
  }
  // The answer is main's: a running session asks first, and the person can keep it.
  async function setMode(mode) { await cue.panelModeSet(mode).catch(() => {}); }
  document.querySelectorAll('[data-panel-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.panelMode)));

  // ---- example conversation (matches the reference screenshot) ------------
  function showExample() {
    // Real answers (a resumed meeting's) are never wiped for the example.
    if (messages.querySelector('.response-group')) return;
    clearMessages();
    // Labelled, so nobody reads it as an answer about their own call (blind test r2 #29, r2b #19).
    const label = document.createElement('div');
    label.className = 'example-label';
    label.textContent = 'Example — your answers show here';
    messages.appendChild(label);
    addUserBubble(screenMode ? 'What is 15% of 80?' : 'What should I say?');
    const ai = document.createElement('div');
    ai.className = 'ai-text';
    if (screenMode) ai.innerHTML = renderMarkdown('**12**\n\n1. 10% of 80 is 8.\n2. 5% is half of that, 4.\n3. 8 + 4 = 12.');
    else ai.textContent = '“A discounted cash flow model values a company by projecting future free cash flows and discounting them to present value using the weighted average cost of capital.”';
    messages.appendChild(ai);
    // Marked so the sign-in prompt can take its place (renderSetupCta).
    messages.querySelectorAll('.example-label, .user-bubble, .ai-text').forEach((el) => el.classList.add('is-example'));
  }
  function clearExample() { messages.querySelectorAll('.is-example').forEach((node) => node.remove()); }

  // ---- global keys -------------------------------------------------------
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !scrim.classList.contains('hidden')) void closeSettings();
    if ((e.metaKey || e.ctrlKey) && e.key === ',') { e.preventDefault(); openSettings(); }
  });

  // Safety net for the same class of bug: html/body are overflow:hidden, so any
  // stray programmatic scroll of the document is invisible to the user and
  // unrecoverable by mouse. Snap it back so the toolbar cannot be stranded.
  window.addEventListener('scroll', () => {
    if (window.scrollY || window.scrollX) window.scrollTo(0, 0);
  }, { passive: true });

  // ---- click-through: only the UI blocks the mouse; empty gaps pass to your screen ----
  let ignoring = null;
  let draggingWindow = false;
  let lostKeyboard = false;
  function setIgnore(v) { if (v !== ignoring || lostKeyboard) { ignoring = v; lostKeyboard = false; cue.setIgnoreMouse(v); } }
  function pointerAt(x, y) {
    // The window trails the cursor while dragging; going click-through then would drop the release.
    if (draggingWindow) return;
    const el = document.elementFromPoint(x, y);
    const overUI = !!(el && el.closest && el.closest('#toolbar, #panel-wrap, #transcript-sidebar, #settings-scrim, #onboard-scrim, #consent-scrim, #update-scrim'));
    setIgnore(!overUI);
  }
  document.addEventListener('mousemove', (e) => pointerAt(e.clientX, e.clientY));
  // While the window ignores the mouse, main reports the pointer (main.js startCursorWatch): Linux forwards no
  // mouse moves to a click-through window, and Windows stopped forwarding them after a relaunch.
  cue.on('cursor:point', (p) => { if (p && ignoring) pointerAt(p.x, p.y); });
  setIgnore(true); // start fully click-through; hovering the panel re-enables it
  // The keyboard left cue while the pointer stays on it: the next move tells main again (panelKeyboard.settle).
  window.addEventListener('blur', () => { lostKeyboard = true; });

  // ---- keyboard: a press on cue leaves it with the app below; a press into a text box gives it to cue
  // (src/panel-keyboard.js). Text that the person selects in an answer does too: Copy by keyboard works then. ----
  const TEXT_BOX = '#input-area, textarea, input:not([type="range"]):not([type="checkbox"])';
  let selecting = false; // this press changed the selection: an older one that still shows does not count
  document.addEventListener('mousedown', (e) => { selecting = false; cue.panelPressed(!!e.target.closest(TEXT_BOX)); }, true);
  document.addEventListener('selectionchange', () => { selecting = true; });
  document.addEventListener('mouseup', () => { if (selecting && !window.getSelection().isCollapsed) cue.panelPressed(true); });

  // Linux: the window is shaped to cue's own UI (main.js window:shape), so the screen behind gets every click
  // outside it. The shape follows the UI: panels that open or close, the sidebar, the setup and settings sheets.
  if (cue.platform === 'linux') {
    const SHAPE_PARTS = '#toolbar, #opacity-popover, #panel-wrap, #transcript-sidebar, #settings-scrim, #onboard-scrim, #consent-scrim, #update-scrim';
    let lastShape = '';
    const updateShape = () => {
      const rects = [];
      for (const el of document.querySelectorAll(SHAPE_PARTS)) {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        const x = Math.max(0, Math.floor(r.left) - 2), y = Math.max(0, Math.floor(r.top) - 2);
        rects.push({ x, y, width: Math.ceil(r.right) + 2 - x, height: Math.ceil(r.bottom) + 2 - y });
      }
      const key = JSON.stringify(rects);
      if (key !== lastShape) { lastShape = key; cue.setWindowShape(rects); }
    };
    updateShape();
    cue.on('panel:size', updateShape);
    setInterval(updateShape, 150);
    window.addEventListener('resize', updateShape);
  }

  // ---- "Report a Bug": the page opens in a window of its own (src/report.js) ----
  $('#report-btn').addEventListener('click', () => cue.reportOpen());
  // The name of cue's open page goes into a report, never what is on it.
  function openPage() {
    if (!$('#onboard-scrim').classList.contains('hidden')) return 'setup';
    if (!$('#settings-scrim').classList.contains('hidden')) return `settings ${$('.s-tab.on').dataset.tab}`;
    if ($('#panel-wrap').classList.contains('collapsed')) return 'bar';
    return $('#transcript-sidebar').classList.contains('open') ? 'transcript' : 'answers';
  }
  const pageWatch = new MutationObserver(() => cue.reportPage(openPage()));
  for (const el of document.querySelectorAll('#onboard-scrim, #settings-scrim, #panel-wrap, #transcript-sidebar, .s-tab')) pageWatch.observe(el, { attributes: true, attributeFilter: ['class'] });
  cue.reportPage(openPage());

  // ---- window drag: press anywhere on the toolbar that isn't a control ----
  const toolbar = $('#toolbar');
  toolbar.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button, input, .tb-opacity-wrap')) return;
    e.preventDefault();
    toolbar.setPointerCapture(e.pointerId);
    draggingWindow = true;
    setIgnore(false);
    toolbar.classList.add('dragging');
    cue.windowDragStart();
  });
  // Fires on release, cancel, or anything else that ends the press.
  toolbar.addEventListener('lostpointercapture', () => {
    if (!draggingWindow) return;
    draggingWindow = false;
    toolbar.classList.remove('dragging');
    cue.windowDragEnd();
    placeSheets();
  });

  // ---- panel size: a press and a drag at an edge or a lower corner (main.js panel:resize-start) ----
  document.querySelectorAll('.grip').forEach((grip) => {
    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      grip.setPointerCapture(e.pointerId);
      draggingWindow = true; // no click-through while the panel trails the pointer
      setIgnore(false);
      grip.classList.add('on');
      cue.panelResizeStart(grip.dataset.edge, $('#panel').getBoundingClientRect().height);
    });
    grip.addEventListener('lostpointercapture', () => {
      if (!grip.classList.contains('on')) return;
      draggingWindow = false;
      grip.classList.remove('on');
      cue.panelResizeEnd();
    });
    grip.addEventListener('dblclick', () => cue.panelNormalSize());
  });
  $('#s-normal-size').addEventListener('click', () => cue.panelNormalSize());
  // The width is the window's (styles.css --main-w); the height comes from main, null = as high as the answer.
  cue.on('panel:size', ({ h, normal, mode }) => {
    const root = document.documentElement;
    if (mode && (mode === 'screen') !== screenMode) applyMode(mode);
    root.classList.toggle('own-height', h !== null);
    root.classList.toggle('low-panel', h !== null && h < 460);
    root.style.setProperty('--panel-h', `${h || 0}px`);
    $('#s-normal-size').disabled = normal;
    followPanel();
  });
  function followPanel() {
    if (sidebarOpen) placeSidebar($('#transcript-sidebar'));
    placeSheets();
  }
  window.addEventListener('resize', followPanel);

  // The sheets (settings, first steps, access request, update message) keep their own width over a small panel and
  // stay on the screen when the panel stands in a corner: the window goes past the screen there.
  const SHEETS = '#settings-scrim, #onboard-scrim, #consent-scrim, #update-scrim';
  const SHEET_W = 520, SHEET_H = 300; // the widest sheet with its gaps, and the least height that is of use
  function placeSheets() {
    const from = Math.max(0, screen.availLeft - window.screenX);
    const to = Math.min(innerWidth, screen.availLeft + screen.availWidth - window.screenX);
    const width = Math.max($('#app').offsetWidth, SHEET_W);
    const left = Math.max(from, Math.min((innerWidth - width) / 2, to - width));
    const top = Math.min(innerHeight - SHEET_H, Math.max(0, screen.availTop - window.screenY));
    const height = Math.max(SHEET_H, Math.min(innerHeight, screen.availTop + screen.availHeight - window.screenY) - top);
    for (const [name, v] of Object.entries({ left, top, width, height })) {
      document.documentElement.style.setProperty(`--sheet-${name}`, `${Math.round(v)}px`);
    }
  }
  const sheetWatch = new MutationObserver(placeSheets);
  for (const el of document.querySelectorAll(SHEETS)) sheetWatch.observe(el, { attributes: true, attributeFilter: ['class'] });
  placeSheets();

  // ---- assistant access request ------------------------------------------
  // Shown here rather than as a native dialog because cue hides its dock icon:
  // an OS panel from an accessory app never comes forward and cannot be
  // clicked. Note the scrim is registered in the click-through selector above
  // and in styles.css — without both, this window stays transparent to the
  // mouse and the buttons do nothing.
  const consentScrim = $('#consent-scrim');
  let pendingConsentId = null;

  function answerConsent(allowed) {
    if (!pendingConsentId) return;
    cue.appLinkConsentRespond(pendingConsentId, allowed);
    pendingConsentId = null;
    consentScrim.classList.add('hidden');
  }

  cue.on('applink:consent-request', (request) => {
    pendingConsentId = request.id;
    $('#cs-title').textContent = request.message;
    $('#cs-body').textContent = request.detail;
    $('#cs-allow').textContent = request.allowLabel;
    consentScrim.classList.remove('hidden');
    // Do not wait for a mousemove to turn the mouse back on: the pointer may
    // already be still, and the sheet would be unclickable until it moved.
    setIgnore(false);
    $('#cs-deny').focus();
  });

  $('#cs-allow').addEventListener('click', () => answerConsent(true));
  $('#cs-deny').addEventListener('click', () => answerConsent(false));
  // Anything other than a deliberate Allow is a no, including Escape and
  // clicking away.
  consentScrim.addEventListener('click', (e) => { if (e.target === consentScrim) answerConsent(false); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pendingConsentId) { e.preventDefault(); answerConsent(false); }
  });

  // ---- updates (publik-updater.cjs) --------------------------------------
  // "Check for Updates…" in Settings, and the updater's messages ("cue X is
  // ready to install." Restart Now / Later). In this window for the same
  // reason as the access request above; #update-scrim is in the click-through
  // selector and in styles.css for the same reason too. One message at a time.
  const updateScrim = $('#update-scrim');
  const updateQueue = [];
  let shownUpdate = null;

  function answerUpdate(response) {
    if (!shownUpdate) return;
    cue.updatesRespond(shownUpdate.id, response);
    shownUpdate = null;
    updateScrim.classList.add('hidden');
    showNextUpdate();
  }

  function showNextUpdate() {
    if (shownUpdate || !updateQueue.length) return;
    shownUpdate = updateQueue.shift();
    $('#up-title').textContent = shownUpdate.message;
    $('#up-body').textContent = shownUpdate.detail;
    const actions = $('#up-actions');
    actions.textContent = '';
    shownUpdate.buttons.forEach((label, i) => {
      const button = document.createElement('button');
      button.className = i === shownUpdate.defaultId ? 'ob-primary' : 'ob-ghost';
      button.textContent = label;
      button.addEventListener('click', () => answerUpdate(i));
      actions.appendChild(button);
    });
    updateScrim.classList.remove('hidden');
    setIgnore(false);
    const first = actions.children[shownUpdate.defaultId];
    if (first) first.focus();
  }

  cue.on('updates:message', (message) => { updateQueue.push(message); showNextUpdate(); });
  // Escape and clicking away answer with the cancel button ("Later" or "OK").
  updateScrim.addEventListener('click', (e) => { if (e.target === updateScrim && shownUpdate) answerUpdate(shownUpdate.cancelId); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && shownUpdate) { e.preventDefault(); answerUpdate(shownUpdate.cancelId); }
  });
  const checkUpdatesButton = $('#s-check-updates');
  if (!isMac && !isWindows) checkUpdatesButton.classList.add('hidden'); // Linux: manual download
  checkUpdatesButton.addEventListener('click', () => cue.updatesCheck());

  // ---- onboarding / first-run tutorial -----------------------------------
  const obScrim = $('#onboard-scrim');
  const permissionHelp = isWindows
    ? 'cue needs permission to see and hear. Open Windows Privacy & security settings, allow <strong>Microphone</strong> and <strong>Screen recording</strong> for cue, then come back here.'
    : 'cue needs two macOS permissions. Click each button, turn <strong>cue</strong> ON in the window that opens, then come back here.';
  const permissionButtons = isWindows
    ? [
        { label: 'Open Microphone settings', action: () => cue.openPane('ms-settings:privacy-microphone') },
        { label: 'Open Screen recording settings', action: () => cue.openPane('ms-settings:privacy-screenrecorder') }
      ]
    : [
        { label: 'Open Microphone settings', action: () => cue.openPane('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone') },
        { label: 'Open Screen Recording settings', action: () => cue.openPane('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture') }
      ];
  const assistShortcut = ctrlKeys ? '<span class="kbd">Ctrl</span><span class="kbd">⇧</span><span class="kbd">↵</span>' : '<span class="kbd">⌘</span><span class="kbd">⇧</span><span class="kbd">↵</span>';
  const sayShortcut = ctrlKeys ? '<span class="kbd">Ctrl</span> <span class="kbd">↵</span>' : '<span class="kbd">⌘</span> <span class="kbd">↵</span>';
  const hideShortcut = ctrlKeys ? '<span class="kbd">Ctrl</span><span class="kbd">⇧</span><span class="kbd">/</span>' : '<span class="kbd">⌘</span><span class="kbd">⇧</span><span class="kbd">/</span>';
  const quitShortcut = ctrlKeys ? '<span class="kbd">Ctrl</span><span class="kbd">⇧</span><span class="kbd">X</span>' : '<span class="kbd">⌘</span><span class="kbd">⇧</span><span class="kbd">X</span>';
  // The macOS setup step (see boot). Each button says its result on itself.
  // Who uses cue only for the screen chooses it here and gets no step about the microphone or the call.
  const screenOnlyButton = {
    label: 'I only use cue for my screen, not in meetings',
    link: true,
    action: async () => { await setMode('screen'); renderOnboard(); }
  };
  function macSetupStep() {
    const screenCheck = '<strong>Screen check.</strong> The first time cue looks at your screen, macOS can ask once more: ' +
      '“cue is requesting to bypass the system private window picker…”. That is the same screen access. ' +
      'Click <strong>Check screen access</strong> to get that question now, not during a call, and press Allow.';
    const meeting = {
      body: 'cue has the Microphone and Screen Recording permissions.' +
        '<ul><li>' + screenCheck + '</li>' +
        '<li><strong>Meeting audio</strong> lets cue hear the other people in a call. While it is on, macOS shows its ' +
        'screen-recording indicator in the menu bar, and people who see your shared screen can see it. ' +
        'With it off, cue hears only your microphone.</li></ul>',
      buttons: [
        { label: 'Check screen access', action: async (e) => {
          const btn = e.currentTarget; btn.disabled = true; btn.textContent = 'Checking…';
          const r = await cue.checkScreen().catch(() => ({ ok: false }));
          btn.disabled = false;
          btn.textContent = r && r.ok ? 'Screen access works ✓' : 'No screen access yet. Check again';
        } },
        { get label() { return settings && settings.meetingAudio ? 'Meeting audio is on ✓' : 'Turn Meeting audio on'; }, action: async (e) => {
          const btn = e.currentTarget;
          const on = !(settings && settings.meetingAudio);
          await setMeetingAudio(on);
          btn.textContent = on ? 'Meeting audio is on ✓' : 'Turn Meeting audio on';
        } },
        screenOnlyButton
      ]
    };
    return {
      icon: '🔐',
      permissions: true,
      title: () => (screenMode ? 'Screen check' : 'Screen check and meeting audio'),
      body: () => (screenMode ? 'Screen mode does not use the microphone.<ul><li>' + screenCheck.replace('not during a call', 'not later') + '</li></ul>' : meeting.body),
      buttons: () => (screenMode ? [meeting.buttons[0]] : meeting.buttons)
    };
  }
  const OB_STEPS = [
    {
      icon: '👋',
      title: 'Welcome to cue',
      body: isLinux
        ? 'cue is a private AI copilot that floats over your screen. It can see your screen, hear your microphone, and help you answer questions. On Linux, cue hears only your microphone, not the other people in a call, and screen shares show cue.'
        : 'cue is a private AI copilot that floats over your screen. It can see your screen, hear your meetings, and help you answer questions – while staying hidden from screen shares.',
      welcome: true
    },
    {
      icon: '🔐',
      title: 'Allow cue to see & hear',
      body: permissionHelp + '<ul><li><strong>Microphone</strong> – to hear you</li><li><strong>Screen recording</strong> – to see your screen and hear your meeting</li></ul>' +
        `<span class="ob-fine">You can also do this later in ${isWindows ? 'Windows Settings' : 'System Settings'}.</span>`,
      buttons: permissionButtons,
      permissions: true
    },
    {
      icon: '⚙️',
      connectModel: true,
      title: 'Connect an AI model',
      body: 'cue needs an AI model to answer. Add an API key for any provider in Settings.',
      buttons: [{ label: 'Open Settings', action: () => { finishOnboard(); openSettings(); } }]
    },
    {
      icon: '✨',
      title: 'You’re all set',
      body: () => 'How to use cue:<ul>' + (screenMode
        ? '<li>Press <span class="kbd">↵</span> in the empty box: the answer to what is on your screen</li><li>' + assistShortcut + ': the same, from any app</li><li>Type a question and press <span class="kbd">↵</span></li><li><strong>Hint</strong> gives you a hint first</li>'
        : '<li>' + sayShortcut + ' — <strong>What should I say?</strong> from the conversation</li><li>' + assistShortcut + ' — <strong>Smart assist</strong> with whatever\'s on screen or being said</li><li>Click <strong>Start session</strong> in the top bar to start listening to a meeting</li><li>Type a question and press <span class="kbd">↵</span></li>') +
        '</ul><strong>Meeting</strong> and <strong>Screen</strong> at the top of the panel change what cue shows. In Screen mode cue does not listen.<br>Reopen this guide anytime by clicking the <strong>help</strong> icon in the top bar.<br>To quit, click <strong>✕</strong> at the right end of the top bar or press ' + quitShortcut + '. To hide or show the panel, click <strong>Hide</strong> / <strong>Show</strong> or press ' + hideShortcut + '.'
    }
  ];
  // First-run disclosure (R21 §4.3): two disclosures — cost and data path —
  // and a visible "use my own key" branch. Copy comes from main (one source).
  // Only "Continue" mints a key; Next/Skip never provision.
  // A failed setup keeps the person on this step with the reason in plain
  // words and "Try again", instead of moving on to "You're all set".
  let obPublikError = '';
  // In onboarding this is step 1, "Welcome to cue": one line that cue runs on
  // the publik balance with no key, the blue "Sign in with publik", a small
  // "Use my own key instead" link, and the cost and data-path fine print
  // under the buttons (smoke test v0.2.8: at 3 s a new user saw only a
  // welcome card, and the sign-in was on step 3 of 4). Opened as a dialog
  // (Settings, the overlay) it keeps its own title and full text.
  // Linux has no way to keep a window out of a screen share (main.js skips setContentProtection), so the line
  // says what is true there (blind test r2 #12).
  const WELCOME_SUB = isLinux
    ? 'A private AI copilot over your screen. It sees your screen and hears your microphone only, not the other people in a call. On Linux, screen shares show cue.'
    : 'A private AI copilot over your screen. It sees your screen, hears your meetings, and stays hidden from screen shares.';
  function publikStep() {
    const c = publikState.copy.disclosure;
    // Already signed in (the guide reopened from the help icon): nothing to press.
    const live = () => !!(publikState.connected && !publikState.revoked && settings && settings.provider === 'publik');
    const step = {
      icon: () => (obDialog ? '🪙' : '👋'),
      title: () => (obDialog ? c.title : 'Welcome to cue'),
      body: () => (obDialog
        ? `${esc(c.intro)}<br><br><strong>Cost.</strong> ${esc(c.cost)} <a id="ob-publik-pricing">Pricing page</a><br><br><strong>Where your prompts go.</strong> ${esc(c.dataPath)}` +
          `<span class="ob-fine">${esc(c.terms)} <a id="ob-publik-terms">publik API terms</a></span>`
        : `<div class="ob-lede">${esc(live() ? 'cue runs on your publik balance. This computer is signed in.' : window.cuePublikCard.COPY.lede)}</div>` +
          `<div class="ob-sub">${esc(screenMode ? 'A private AI copilot over your screen. In screen mode it sees your screen and does not listen.' : WELCOME_SUB)}</div>`),
      after: () => (obDialog || live() ? ''
        : `<p><strong>Cost.</strong> ${esc(c.cost)} <a id="ob-publik-pricing">Pricing page</a></p><p><strong>Where your prompts go.</strong> ${esc(c.dataPath)}</p>` +
          `<p>${esc(c.terms)} <a id="ob-publik-terms">publik API terms</a></p>`),
      hideButtons: () => !obDialog && live(),
      error: () => (obPublikError ? `<strong>Setup did not finish.</strong> ${esc(obPublikError)}` : ''),
      buttons: [
        { label: c.accept, primary: true, action: async () => {
          const btns = $('#ob-buttons').querySelectorAll('button'); btns.forEach((b) => { b.disabled = true; });
          publikState = await cue.publikAcceptDisclosure(); await adoptPublikSelection();
          if (!publikState.connected || publikState.revoked) {
            obPublikError = publikState.problem || 'Setup did not finish.';
            step.buttons[0].label = 'Try again';
            renderOnboard();
            return;
          }
          obPublikError = '';
          step.buttons[0].label = c.accept;
          // "Sign in with publik": straight to the claim link on publikhq.com,
          // which links this computer to the account. The card is marked seen
          // there, as its own primary button does.
          if (await openClaimLink()) { if (obDialog) hideOnboardDialog(); else { obIndex++; renderOnboard(); } return; }
          // CONTRACT §12.1: the card comes right after POST /installs succeeds,
          // with the real balance on it. Nothing is spent before it is seen.
          if (publikState.card) { showPublikCard(); return; }
          if (obDialog) { hideOnboardDialog(); } else { obIndex++; renderOnboard(); }
        } },
        { label: c.decline, link: true, action: () => { if (obDialog) hideOnboardDialog(); else finishOnboard(); openSettings(); selectByoProvider(); } }
      ]
    };
    return step;
  }
  // The first-run card (CONTRACT §12.1), in this order: (a) the balance line
  // from the mint response, (b) the one-sentence justification, (c) the
  // primary button that opens claim_url — and "Later", which keeps the key
  // and the balance. Everything is painted from publikState.card (src/publik.js
  // ctaView), so the copy has one source and the link rule is tested there.
  function publikCardStep() {
    const card = publikState.card;
    const done = async () => {
      publikState = await cue.publikCardSeen(); renderPublikBlock();
      const idx = OB_STEPS.findIndex((st) => st.publikCard);
      if (idx >= 0) OB_STEPS.splice(idx, 1);
      if (obDialog) { hideOnboardDialog(); return; }
      if (obIndex >= OB_STEPS.length) finishOnboard(); else renderOnboard();
    };
    const buttons = [];
    if (card.primary) {
      buttons.push({ label: card.primary.label, primary: true, action: async () => { openPublikLink(card.primary.url); await done(); } });
    }
    buttons.push({ label: card.secondary.label, action: done });
    return {
      icon: '✅',
      title: card.title,
      body: () => `<div class="publik-card-balance">${esc(card.balance)}</div><div class="publik-card-why">${esc(card.why)}</div>`,
      buttons,
      publikCard: true
    };
  }
  function esc(text) { const d = document.createElement('div'); d.textContent = text; return d.innerHTML; }
  let obDialog = false; // true while the publik card is shown alone, after onboarding
  function showPublikDisclosure() {
    if (!publikState || !publikState.available) return;
    const idx = OB_STEPS.findIndex((st) => st.publik);
    if (idx < 0) return;
    obDialog = true;
    $('#onboard').classList.add('dialog');
    obIndex = idx; renderOnboard();
    obScrim.classList.remove('hidden'); setIgnore(false);
  }
  // Show the card: inside onboarding it becomes the next step; afterwards it
  // is a dialog of its own (also reached from the "never a silent starter"
  // gate in main.js runFeature).
  function showPublikCard() {
    if (!publikState || !publikState.card) return;
    const existing = OB_STEPS.findIndex((st) => st.publikCard);
    if (existing >= 0) OB_STEPS.splice(existing, 1);
    const inOnboarding = !obScrim.classList.contains('hidden') && !obDialog;
    if (inOnboarding) {
      const idx = OB_STEPS.findIndex((st) => st.publik);
      OB_STEPS.splice(idx + 1, 0, publikCardStep());
      obIndex = idx + 1; renderOnboard();
      return;
    }
    OB_STEPS.push(publikCardStep());
    obDialog = true;
    $('#onboard').classList.add('dialog');
    obIndex = OB_STEPS.length - 1; renderOnboard();
    obScrim.classList.remove('hidden'); setIgnore(false);
  }
  function hideOnboardDialog() { obDialog = false; $('#onboard').classList.remove('dialog'); obScrim.classList.add('hidden'); }

  let obIndex = 0;
  function renderOnboard() {
    const step = OB_STEPS[obIndex];
    const val = (x) => (typeof x === 'function' ? x() : x);
    $('#ob-icon').textContent = val(step.icon);
    if (step.feedback) $('#ob-icon').innerHTML = '<span class="ob-bug"></span>';
    if (step.feedback) $('.ob-bug').append(PublikReport.icon(32));
    for (const [name, value] of [['role', 'dialog'], ['aria-modal', 'true'], ['aria-labelledby', 'ob-title'], ['aria-describedby', 'ob-body']]) {
      if (step.feedback) $('#onboard').setAttribute(name, value); else $('#onboard').removeAttribute(name);
    }
    $('#ob-title').textContent = val(step.title);
    $('#ob-body').innerHTML = val(step.body);
    const stepError = typeof step.error === 'function' ? step.error() : '';
    $('#ob-error').innerHTML = stepError;
    $('#ob-error').classList.toggle('hidden', !stepError);
    const after = val(step.after) || '';
    $('#ob-after').innerHTML = after;
    $('#ob-after').classList.toggle('hidden', !after);
    const termsLink = $('#ob-publik-terms');
    if (termsLink) termsLink.addEventListener('click', () => cue.publikOpen(publikState.links.terms));
    // Owner D7 (Dec 12 2026): the app names no price; this link opens publik's Pricing page.
    for (const el of document.querySelectorAll('#ob-publik-pricing')) el.addEventListener('click', () => cue.publikOpen(publikState.links.pricingPage));
    const btns = $('#ob-buttons'); btns.innerHTML = '';
    const noButtons = typeof step.hideButtons === 'function' && step.hideButtons();
    (noButtons ? [] : val(step.buttons || [])).forEach((b) => { const el = document.createElement('button'); el.textContent = b.label; if (b.primary) el.classList.add('ob-cta'); if (b.link) el.classList.add('ob-link'); el.addEventListener('click', b.action); btns.appendChild(el); });
    // The publik card has its own two buttons and no Next/Skip: leaving it any
    // other way would spend the starter without the card being acknowledged.
    $('#onboard').classList.toggle('card', !!step.publikCard);
    const dots = $('#ob-dots'); dots.innerHTML = '';
    OB_STEPS.forEach((_, i) => { const d = document.createElement('span'); if (i === obIndex) d.className = 'on'; dots.appendChild(d); });
    $('#ob-back').style.visibility = obIndex === 0 ? 'hidden' : 'visible';
    $('#ob-next').textContent = obIndex === OB_STEPS.length - 1 ? 'Done' : 'Next';
    // On the publik step the one blue button is "Sign in with publik"; Next stays quiet.
    $('#ob-next').classList.toggle('quiet', !!step.publik && !noButtons);
    $('#ob-skip').style.visibility = obIndex === OB_STEPS.length - 1 ? 'hidden' : 'visible';
    if (step.feedback) btns.lastElementChild.focus({ preventScroll: true }); // "Got It"
  }

  // ---- "Found a bug? Have an idea?" --------------------------------------
  // The last page of the guide. Who has cue already (or skipped the guide) gets it one time, alone, on a quiet
  // bar. The words and the bug come from renderer/publik-report.js; its page opens in a window of its own.
  function feedbackStep() {
    PublikReport.mount({ app: 'cue', target: null }); // the name for the words; no button from the module
    const w = PublikReport.stepWords('in the bar');
    return {
      feedback: true,
      publikCard: true, // only its two buttons: no Back, Skip or Done
      icon: '',
      title: w.title,
      body: () => `<div class="ob-sub">${esc(w.text)}</div><div class="ob-lede">${esc(w.reply)}</div>`,
      buttons: [
        { label: w.send, action: () => { leaveFeedback(); cue.reportOpen(); } },
        { label: w.ok, primary: true, action: () => leaveFeedback() }
      ]
    };
  }
  const feedbackOpen = () => !obScrim.classList.contains('hidden') && !!(OB_STEPS[obIndex] && OB_STEPS[obIndex].feedback);
  function leaveFeedback() {
    const at = OB_STEPS.findIndex((st) => st.feedback);
    finishOnboard();
    if (at >= 0) OB_STEPS.splice(at, 1); // seen: the guide of the help icon ends at "You're all set" again
    settings.feedbackStepSeen = true;
    void cue.settingsSet({ feedbackStepSeen: true });
  }
  obScrim.addEventListener('click', (e) => { if (e.target === obScrim && feedbackOpen()) leaveFeedback(); });
  document.addEventListener('keydown', (e) => {
    if (!feedbackOpen() || !consentScrim.classList.contains('hidden') || !updateScrim.classList.contains('hidden')) return;
    if (e.key === 'Escape') { e.preventDefault(); leaveFeedback(); }
    if (e.key === 'Tab') {
      e.preventDefault();
      const [send, ok] = $('#ob-buttons').children;
      (document.activeElement === ok ? send : ok).focus();
    }
  });
  // Quiet: the guide is done, nothing else is open, no session, no answer, and the person does nothing.
  function showFeedbackWhenQuiet() {
    let touched = Date.now();
    let quiet = 0;
    for (const type of ['keydown', 'pointerdown', 'wheel']) document.addEventListener(type, () => { touched = Date.now(); }, { capture: true, passive: true });
    const timer = setInterval(() => {
      if (settings.feedbackStepSeen) { clearInterval(timer); return; }
      const free = settings.onboarded && !busy && !input.value && document.visibilityState === 'visible' && Date.now() - touched > 1000 &&
        !$('#stop-btn').classList.contains('active') && !$('#panel-wrap').classList.contains('collapsed') &&
        ['#onboard-scrim', '#settings-scrim', '#consent-scrim', '#update-scrim'].every((s) => $(s).classList.contains('hidden'));
      quiet = free ? quiet + 1 : 0;
      if (quiet < 3) return;
      clearInterval(timer);
      obDialog = true;
      $('#onboard').classList.add('dialog');
      obIndex = OB_STEPS.findIndex((st) => st.feedback);
      obScrim.classList.remove('hidden'); setIgnore(false);
      renderOnboard();
    }, 400);
  }
  function showOnboard() { obDialog = false; $('#onboard').classList.remove('dialog'); obIndex = 0; renderOnboard(); obScrim.classList.remove('hidden'); setIgnore(false); }
  async function finishOnboard() {
    if (obDialog) { hideOnboardDialog(); return; }
    obScrim.classList.add('hidden');
    if (settings && !settings.onboarded) { settings.onboarded = true; await cue.settingsSet({ onboarded: true }); }
  }
  $('#ob-next').addEventListener('click', () => { if (obIndex === OB_STEPS.length - 1) finishOnboard(); else { obIndex++; renderOnboard(); } });
  $('#ob-back').addEventListener('click', () => { if (obIndex > 0) { obIndex--; renderOnboard(); } });
  $('#ob-skip').addEventListener('click', finishOnboard);
  $('#logo-btn').addEventListener('click', showOnboard);

  // ---- boot --------------------------------------------------------------
  (async function boot() {
    settings = await cue.settingsGet();
    const platformInfo = await cue.platformInfo();
    publikState = await cue.publikState();
    // A build with no app token never shows the option, and keeps the BYO
    // onboarding card. With one, the "Connect an AI provider" card becomes the
    // publik disclosure; the BYO branch stays one tap away on that card.
    // Settings opens on the publik tab; a build without publik names that tab
    // for keys, since keys are all it can offer.
    if (!publikState.available) {
      $('#s-tab-main').textContent = '🔑 API Keys';
      $('#byo-title').textContent = 'API keys';
    }
    // publik first: with publik in the build, step 1 is the sign-in (it
    // replaces the plain welcome), the permissions step comes after it, and
    // the "Connect an AI model" step goes.
    if (publikState.available) {
      OB_STEPS.splice(OB_STEPS.findIndex((st) => st.connectModel), 1);
      OB_STEPS.splice(OB_STEPS.findIndex((st) => st.welcome), 1, { ...publikStep(), publik: true });
    }

    // R4: shortcut hints
    const sayHintEl = document.getElementById('say-shortcut-hint');
    const assistHintEl = document.getElementById('assist-shortcut-hint');
    if (sayHintEl) sayHintEl.textContent = ctrlKeys ? 'Ctrl+↵' : '⌘↵';
    if (assistHintEl) assistHintEl.textContent = ctrlKeys ? 'Ctrl+Shift+↵' : '⌘⇧↵';
    const sayBtn = document.querySelector('.act[data-mode="say"]');
    const assistBtn = document.querySelector('.act[data-mode="assist"]');
    if (sayBtn) sayBtn.title = ctrlKeys
      ? 'Suggests what to say next based on the conversation (Ctrl+Enter)'
      : 'Suggests what to say next based on the conversation (⌘↵)';
    if (assistBtn) assistBtn.title = ctrlKeys
      ? 'Scans your screen and conversation to decide what you need (Ctrl+Shift+Enter)'
      : 'Scans your screen and conversation to decide what you need (⌘⇧↵)';

    // R6: smart tooltip
    updateSmartTooltip();
    // Fix 3: Adjust permission buttons based on actual Windows version.
    // ms-settings:privacy-screenrecorder only exists on Windows 11.
    // On Windows 10, screen capture needs no permission — so replace the button
    // with a more helpful note instead of an invalid settings link.
    // Windows has no screen recording switch for a desktop app (blind test r2 #19: the button did nothing on
    // Windows 11 too), so the step asks only for the microphone.
    if (isWindows) {
      const ob = OB_STEPS.find((st) => st.permissions);
      const micButtons = [...ob.buttons.filter((b) => !b.label.toLowerCase().includes('screen')), screenOnlyButton];
      ob.buttons = () => (screenMode ? [] : micButtons);
      ob.title = () => (screenMode ? 'Nothing to allow' : 'Allow cue to see & hear');
      ob.body = () => (screenMode ? 'Screen capture works automatically on Windows, and screen mode does not use the microphone.' : 'cue needs microphone permission to hear you. Click the button below to open Windows microphone settings and allow cue.<br><br><strong>Screen capture works automatically on Windows</strong> — no additional permission needed.<ul><li><strong>Microphone</strong> — to hear you</li><li><strong>Screen</strong> — works automatically</li></ul><span class="ob-fine">You can also do this later in Windows Settings.</span>');
    }
    // Linux has no permission switches for the microphone or the screen, and the macOS step had dead buttons
    // there (blind test r2 #13): no permission step on Linux.
    if (isLinux) OB_STEPS.splice(OB_STEPS.findIndex((st) => st.permissions), 1);
    // macOS: cue opens only after both permissions are on (the permission window before it), so asking for them
    // again had no use (blind test r2b #27). The step now asks the two things that were missing: the macOS
    // "private window picker" box, which came in the middle of a call (r2b #9), and Meeting audio, which was off
    // with no question (r2b #5).
    if (isMac) OB_STEPS.splice(OB_STEPS.findIndex((st) => st.permissions), 1, macSetupStep());

    if (!settings.feedbackStepSeen) OB_STEPS.push(feedbackStep());

    smartBtn.classList.toggle('on', !!settings.smart);
    applyMode(settings.panelMode);
    // Nothing can answer yet → the "Sign in with publik" prompt instead of the
    // example conversation.
    if (!renderSetupCta()) showExample();
    syncPlaceholder();
    updateSendButtonState(); // Initialize send button state


    applyOpacity(settings.opacity, false);

    const st = await cue.captureState();
    $('#live-dot').classList.toggle('off', !st.active);
    setSessionButton(st.active);
    if (!settings.onboarded) showOnboard();
    showFeedbackWhenQuiet();
  })();
})();
