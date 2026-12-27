// The page "Report a Bug" in a window of its own (src/report.js opens it). Closing the page closes the window. The
// main process keeps the text that is not sent, so it is there when the page opens again.
(function () {
  const given = new URLSearchParams(location.search);
  PublikReport.mount({
    target: null, pages: given.getAll('page'),
    colors: { bg: '#3f3642', surface: '#2f2932', text: '#f3f2f3', muted: '#b9b3bb', line: '#655c68', font: 'var(--font)' },
  });
  given.getAll('error').forEach((code) => PublikReport.note(code));
  PublikReport.openReport();
  // Kept out of screen shares: a share still shows the pointer, so it stays the plain arrow (styles.css html.capture-protected).
  if (given.has('hidden')) {
    const plain = new CSSStyleSheet();
    plain.replaceSync('*, ::before, ::after { cursor: default !important; }');
    document.querySelector('publik-report').shadowRoot.adoptedStyleSheets.push(plain);
  }
  new MutationObserver(() => {
    if (!document.querySelector('publik-report')) window.close();
  }).observe(document.body, { childList: true });
})();
