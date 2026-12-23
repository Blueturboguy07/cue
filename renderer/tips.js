// No native tooltips while cue is hidden from screen shares.
// A `title` tooltip is a window of its own: on macOS the system tooltip panel, on Windows a Chromium tooltip
// window with display affinity 0. cue's NSWindowSharingNone / WDA_EXCLUDEFROMCAPTURE covers cue's own window
// only, so a capture showed "Quit cue (⌘⇧X)" while cue itself was hidden (0.2.24 checks, macOS and Windows).
// While cue is protected, every `title` in the page moves to data-cue-tip at once (also titles that the page
// sets later), and the page draws the hint itself, inside cue's window, which captures leave out. A control
// that had no other name keeps its words as aria-label. With protection off, nothing here runs.
// Loaded by index.html as a plain script (window.cueTips) and by the unit tests through require().
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.cueTips = api;
}(typeof self !== 'undefined' ? self : this, function () {
  const TIP = 'data-cue-tip';
  const OURS = 'data-cue-tip-aria'; // "label" or "description": the aria attribute that this file wrote
  const DELAY_MS = 600;
  const GAP = 6;
  const EDGE = 4;

  // Move one element's title to data-cue-tip. The title gave the element its accessible name (no aria-label,
  // no text) or its description; the same words go to aria-label or aria-description.
  function moveTitle(el) {
    if (!el || el.nodeType !== 1 || !el.hasAttribute('title')) return false;
    const words = el.getAttribute('title') || '';
    el.removeAttribute('title');
    if (!words.trim()) { el.removeAttribute(TIP); return true; }
    el.setAttribute(TIP, words);
    let kind = el.getAttribute(OURS);
    if (!kind) {
      if (!el.hasAttribute('aria-label') && !String(el.textContent || '').trim()) kind = 'label';
      else if (!el.hasAttribute('aria-description')) kind = 'description';
    }
    if (kind) {
      el.setAttribute(kind === 'label' ? 'aria-label' : 'aria-description', words);
      el.setAttribute(OURS, kind);
    }
    return true;
  }

  function sweep(node) {
    if (!node || node.nodeType !== 1) return;
    moveTitle(node);
    if (typeof node.querySelectorAll === 'function') node.querySelectorAll('[title]').forEach(moveTitle);
  }

  // Where the hint goes: under the control, or over it when there is no room below; never past the window.
  function place(rect, size, view) {
    let left = rect.left + rect.width / 2 - size.width / 2;
    left = Math.max(EDGE, Math.min(left, view.width - size.width - EDGE));
    let top = rect.bottom + GAP;
    if (top + size.height > view.height - EDGE) top = Math.max(EDGE, rect.top - GAP - size.height);
    return { left: Math.round(left), top: Math.round(top) };
  }

  // protect: cue's window is kept out of captures (main.js captureProtectionOn, given to the page by preload.js).
  function install({ protect, document: doc, window: win, MutationObserver: Observer, delayMs = DELAY_MS }) {
    if (!protect || !doc || !doc.documentElement) return null;
    sweep(doc.documentElement);
    const observer = new Observer((records) => {
      for (const r of records) {
        if (r.type === 'attributes') moveTitle(r.target);
        else (r.addedNodes || []).forEach(sweep);
      }
    });
    observer.observe(doc.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['title'] });

    const hint = doc.createElement('div');
    hint.id = 'cue-tip';
    hint.setAttribute('aria-hidden', 'true'); // the words are already the control's aria-label or aria-description
    hint.hidden = true;
    doc.body.appendChild(hint);

    let target = null;
    let timer = null;
    const hide = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      target = null;
      hint.hidden = true;
    };
    const show = () => {
      timer = null;
      const words = target && target.isConnected !== false ? target.getAttribute(TIP) : '';
      if (!words) { hide(); return; }
      hint.textContent = words;
      hint.hidden = false;
      const view = { width: win.innerWidth, height: win.innerHeight };
      const at = place(target.getBoundingClientRect(), { width: hint.offsetWidth, height: hint.offsetHeight }, view);
      hint.style.left = at.left + 'px';
      hint.style.top = at.top + 'px';
    };
    doc.addEventListener('mouseover', (e) => {
      const el = e.target && e.target.closest ? e.target.closest('[' + TIP + ']') : null;
      if (el === target) return;
      hide();
      if (!el) return;
      target = el;
      timer = setTimeout(show, delayMs);
    }, true);
    doc.addEventListener('mouseout', (e) => {
      if (target && !(e.relatedTarget && target.contains(e.relatedTarget))) hide();
    }, true);
    for (const type of ['mousedown', 'keydown', 'wheel']) doc.addEventListener(type, hide, true);
    if (win && win.addEventListener) win.addEventListener('blur', hide);
    return { observer, hint, hide };
  }

  return { TIP, OURS, DELAY_MS, moveTitle, sweep, place, install };
}));
