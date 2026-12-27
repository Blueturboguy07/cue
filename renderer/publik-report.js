// "Report a Bug" for an app whose window is a web page: the round button and the page. No dependencies.
// Load it with <script src>, import './publik-report.js' or require(). It always sets globalThis.PublikReport.
(() => {
  'use strict'
  const APP_SLUG = "cue" // Write the slug of the publik listing here, in double quotes. The publik scan reads this line.
  const REPORT_URL = 'https://publikhq.com/api/report'
  const LEAST = 10, MOST = 4000, PICTURES = 3
  const WORDS = {
    title: 'Report a Bug', close: 'Close', what: 'What went wrong?', whatHint: 'What did you do? What happened? What did you expect?',
    pictures: 'Screenshots (optional)', picture: 'Screenshot', add: 'Add Screenshot', remove: 'Remove Screenshot', badPicture: 'This picture does not open.',
    email: 'Email (optional)', emailHint: 'We write to you when it is fixed', badEmail: 'Check the email address.',
    also: 'Also sent:', key: 'The publik key of this app goes with it too, if there is one. When you are signed in, we can then answer to your publik account.', send: 'Send Report', sending: 'Sending...', sent: 'Report sent', thanks: 'Thank you. It is now with the people who build {app}.', done: 'Done',
    failed: 'The report was not sent. Check your internet connection and try again.', kept: 'Your text stays here.',
  }
  const LIGHT = { bg: '#ffffff', surface: '#f0f1f3', text: '#111317', muted: '#5d6673', line: '#c4c9d0', warn: '#a34700' }
  const DARK = { bg: '#0e0f11', surface: '#1c1e21', text: '#f2f4f7', muted: '#98a2b0', line: '#3d4147', warn: '#ffaf13' }
  const BUG = 'M8 12a4 4 0 0 1 8 0v4a4 4 0 0 1-8 0Z M12 12v8 M9.5 8.3a2.5 2.5 0 0 1 5 0 M8 14H3.5 M20.5 14H16 M8.3 10.8 5 8.5 M15.7 10.8 19 8.5 M8.5 17.8 5.5 20 M15.5 17.8l3 2.2'
  const CROSS = 'M6 6l12 12 M18 6 6 18', PLUS = 'M12 5v14 M5 12h14', CHECK = 'M4 13l5 5L20 7'
  const CSS = `
:host { all: initial !important; display: inline-block !important; flex: none !important; position: relative !important; -webkit-app-region: no-drag !important; }
:host([floating]) { position: fixed !important; z-index: var(--publik-report-z, 40) !important; right: calc(var(--pr-right) + env(safe-area-inset-right, 0px)) !important;
  top: calc(var(--pr-top) + env(safe-area-inset-top, 0px) + env(titlebar-area-height, 0px)) !important; }
:host([page]) { position: fixed !important; } /* in the flow, it makes a window of 100% height scroll */
@media print { :host { display: none !important; } }
*, ::before, ::after { box-sizing: border-box; }
button { all: unset; box-sizing: border-box; display: flex; align-items: center; justify-content: center; flex: none; cursor: pointer; -webkit-tap-highlight-color: transparent; }
button:active { opacity: .7; }
button:focus-visible { outline: 2px solid var(--pr-text); outline-offset: 2px; }
svg { display: block; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.bug { position: relative; width: 32px; height: 32px; border-radius: 50%; background: var(--pr-surface); color: var(--pr-text); -webkit-app-region: no-drag; }
:host([floating]) .bug { width: 36px; height: 36px; }
@media (pointer: coarse) { .bug::after { content: ''; position: absolute; inset: -6px; border-radius: 50%; } }
dialog { color-scheme: var(--pr-scheme); position: fixed; inset: 0; width: 100%; height: 100%; max-width: none; max-height: none; margin: 0; border: 0; flex-direction: column; overflow: hidden; -webkit-app-region: no-drag;
  padding: env(safe-area-inset-top, 0px) 0 calc(env(safe-area-inset-bottom, 0px) + var(--pr-keys, 0px)); background: var(--pr-bg); color: var(--pr-text); font: 14px/20px var(--pr-font, system-ui, -apple-system, "Segoe UI", sans-serif); }
dialog[open] { display: flex; }
dialog::backdrop { background: rgba(0, 0, 0, .5); -webkit-app-region: no-drag; }
header { flex: none; display: grid; grid-template-columns: 56px 1fr 56px; align-items: center; height: 56px; text-align: center; }
header button { width: 44px; height: 44px; margin: 6px; border-radius: 12px; }
h1, h2, p { margin: 0; } h1 { font-size: 16px; line-height: 20px; font-weight: 620; outline: 0; }
main { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; padding: 4px 16px 24px; }
label, .label { display: block; margin: 20px 0 8px; font-weight: 620; } label:first-child { margin-top: 0; }
textarea, input { display: block; width: 100%; height: 48px; margin: 0; padding: 0 14px; border: 1px solid var(--pr-line); border-radius: 12px; outline: 0; appearance: none; background: var(--pr-surface); color: var(--pr-text); font: inherit; font-size: 16px; line-height: 23px; user-select: text; -webkit-user-select: text; }
textarea { height: 148px; padding: 12px 14px; resize: none; }
textarea:focus, input:focus { border-color: var(--pr-text); box-shadow: 0 0 0 1px var(--pr-text); }
::placeholder { color: var(--pr-muted); opacity: 1; }
[hidden] { display: none; }
.pics { display: flex; gap: 12px; }
.pics span { position: relative; width: 72px; height: 96px; } canvas { display: block; width: 100%; height: 100%; object-fit: cover; border-radius: 10px; box-shadow: 0 0 0 1px var(--pr-line); }
.pics span button { position: absolute; right: -8px; top: -8px; width: 28px; height: 28px; border-radius: 50%; border: 2px solid var(--pr-bg); background: var(--pr-surface); }
.pics .add { width: 72px; height: 96px; border: 1px dashed var(--pr-muted); border-radius: 10px; color: var(--pr-muted); }
small { display: block; margin-top: 20px; font-size: 12px; line-height: 17px; color: var(--pr-muted); white-space: pre-line; overflow-wrap: anywhere; } small + small { margin-top: 0; }
.sent { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; min-height: 100%; padding: 48px 0; text-align: center; font-size: 16px; line-height: 23px; } .sent:empty { display: none; }
.sent i { display: flex; align-items: center; justify-content: center; width: 64px; height: 64px; margin-bottom: 8px; border-radius: 50%; background: var(--pr-text); color: var(--pr-bg); }
h2 { font-size: 26px; line-height: 32px; font-weight: 600; } .sent p { color: var(--pr-muted); }
footer { flex: none; padding: 12px 16px 16px; border-top: 1px solid var(--pr-line); }
footer p { margin-bottom: 10px; color: var(--pr-warn); } footer p:empty { display: none; }
footer button { width: 100%; height: 48px; border-radius: 24px; background: var(--pr-text); color: var(--pr-bg); font-size: 16px; font-weight: 600; }
footer button:disabled, footer button[aria-disabled=true] { opacity: .45; cursor: default; }
@media (min-width: 560px) { dialog { width: 480px; height: fit-content; max-height: min(760px, 100% - 32px); margin: auto; border-radius: 16px; box-shadow: 0 0 0 1px var(--pr-line), 0 24px 64px rgba(0, 0, 0, .35); } }
@media (min-width: 560px) and (max-height: 680px) { textarea { height: 92px; } .pics span, .pics .add { height: 72px; } }
@media (prefers-reduced-motion: no-preference) { dialog[open] { animation: come .16s ease-out; } @keyframes come { from { transform: translateY(8px); } } }`

  // ---- What goes with a report ----
  const FILE = /[^\s"'`<>(]+\.(?:pdf|docx?|xlsx?|pptx?|txt|md|csv|rtf|png|jpe?g|gif|webp|heic|svg|psd|mp3|wav|m4a|flac|midi?|mp4|mov|mkv|webm|zip|srt|epub)\b/gi
  // "Couldn't open Anna Miller: denied": all up to ": " is a name, also with no ending. The error behind it often has the name again.
  const OPENED = /\b((?:could(?: not|n['’]t)|can(?:not|['’]t)|failed to|unable to) (?:open|place|read|write) )(?!propert|a named|the ['"]|<path>:)(.+?)(?=: )(?:: \2(?=: |$))*/gi
  // A word with any ending, and the words before it. Not a version, a host, a type of error or a call in code.
  const NAMED = /((?:^|: |["'`”’»][^\w\s"'`]* |https?:\/\/\S+ )(?:(?:could(?: not|n['’]t)|can(?:not|['’]t)|failed to|unable to) \w+ )?)(?:\w'(?=\w)|:(?=[^\s/])|[^:"'`])*[^\s:"'`]\.(?!(?:com|org|net|io)\b|\w*(?:error|exception)\b)(?:[a-z][a-z\d]+|7z|3ds|3mf|3gp|3fr)(?![a-z\d_@/\\(-]|\.\w|:\d|\)? is (?:not (?:a (?:function|constructor)|defined|iterable|an object)|undefined|null))/gi
  const PATH = /(?:file:\/\/|~[\\/]|\b[a-z]:[\\/]|\\\\[\w.-]+\\|\/(?:Users|home|root|Volumes|mnt|media|private|tmp|var)\/)[^"'`<>|:]*/gi
  const IP4 = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g // with its port
  const IP6 = /(^|[^\w:.])((?:\[(?=[\da-f:.]+(?:%\w+)?\]))?(?:[\da-f]{0,4}:){2,7}(?:(?:\d{1,3}\.){3}\d{1,3}|[\da-f]{0,4})(?:%\w+)?(?:\](?::\d+)?)?)(?![\w:])/gi // also a time such as 12:30:05, so clean() looks at it again
  const bare = quoted => /^.(?:[a-z_$][\w$]*|<\w+>).$/i.test(quoted)
  /** Takes keys, mail and network addresses, paths, names of files and quoted contents out of an error text. */
  const clean = text => String(text ?? '').slice(0, 1000).replace(/\s+/g, ' ')
    .replace(/Bearer\s+[^\s"']+/gi, 'Bearer <key>')
    .replace(/(?:pk_|pat_|pbt_|\bsk[-_]|\bgh[a-z]_|\beyJ|\bAIza)[\w.~+/=-]+/g, '<key>')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/gi, '<email>')
    .replace(/(https?:\/\/[^\s"'?#]+)[?#][^\s"']*/g, '$1').replace(PATH, '<path>').replace(OPENED, '$1<file>').replace(NAMED, '$1<file>').replace(FILE, '<file>')
    .replace(IP6, (all, before, ip) => /\d/.test(ip) && (ip.includes('::') || ip.split(':').length > 6) ? `${before}<address>` : all).replace(IP4, '<address>')
    .replace(/“[^”]*”|„[^“”]*[“”]|«[^»]*»/g, '“…”').replace(/".*"|".*$/, q => bare(q) ? q : '"…"')
    .replace(/(^|[\s([:=,])(['`][^'`]*['`])/g, (all, before, q) => bare(q) ? all : `${before}'…'`).trim()

  const faults = []
  /** Keeps an error text (the last 5). An app can also give the error texts that it shows. */
  function note(text) {
    text = clean(text).slice(0, 160)
    if (!text || /^ResizeObserver loop/.test(text) || faults[faults.length - 1] === text) return
    if (faults.push(text) > 5) faults.shift()
  }
  // errors: false (an app with health data or other private data) keeps no text of an error that comes from the system.
  globalThis.addEventListener?.('error', e => { if (e.message && options.errors !== false) note(e.message) })
  globalThis.addEventListener?.('unhandledrejection', e => { if (options.errors !== false) note(e.reason?.message ?? e.reason) })

  const UA = globalThis.navigator?.userAgent ?? ''
  const system = /iPhone|iPad|iPod/.test(UA) || (/Macintosh/.test(UA) && navigator.maxTouchPoints > 1) ? 'ios' : /Android/.test(UA) ? 'android' : /Windows/.test(UA) ? 'windows' : /Mac/.test(UA) ? 'macos' : 'linux'
  async function readDevice() {
    const more = await navigator.userAgentData?.getHighEntropyValues(['platformVersion', 'model']).catch(() => null) ?? {}
    let version = more.platformVersion || (UA.match(/Version\/([\d.]+) Mobile/) ?? UA.match(/(?:Android|iPhone OS|CPU OS) ([\d._]+)/))?.[1].replace(/_/g, '.') || ''
    if (system === 'windows') version = version && (parseInt(version) >= 13 ? '11' : '10')
    const browser = options.platform === 'web' && UA.match(/(Edg|Firefox|Chrome|Version)\/(\d+)/g)?.pop().replace('/', ' ').replace('Edg', 'Edge').replace('Version', 'Safari')
    return [`${{ macos: 'macOS', windows: 'Windows', linux: 'Linux', ios: 'iOS', android: 'Android' }[system]} ${version}`.trim(), more.model || UA.match(/iPhone|iPad/)?.[0], browser].filter(Boolean).join(', ')
  }
  function details() {
    const list = typeof options.pages === 'function' ? options.pages() : options.pages
    const pages = (list ?? []).map(p => clean(p).slice(0, 40)).filter((p, i, all) => p && p !== all[i - 1]).slice(-8)
    return [`${options.app} ${options.version ?? ''}`.trim() + ` on ${options.os || device}, ${innerWidth} x ${innerHeight}`, pages.length && `Pages: ${pages.join(' > ')}`, faults.length && `Messages: ${faults.join(' | ')}`].filter(Boolean).join('\n').slice(0, 950)
  }

  // ---- The call ----
  /** The fields of the call. A form writes a new line as two characters, so the limit of 5000 is counted that way. */
  function form(r) {
    const f = new FormData(), fields = { appSlug: r.slug, surface: 'in_app', appVersion: r.version, platform: r.platform, description: r.description.replace(/\r\n?|\n/g, '\r\n').slice(0, 5000), email: r.email }
    for (const name in fields) if (fields[name]) f.append(name, fields[name])
    r.screenshots.forEach((s, i) => f.append('screenshots', new Blob([Uint8Array.from(atob(s), c => c.charCodeAt(0))], { type: 'image/jpeg' }), `screenshot-${i + 1}.jpg`))
    return f
  }
  async function post(report, { url = REPORT_URL, key } = {}) {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 60_000)
    try {
      return await (await fetch(url, { method: 'POST', body: form(report), headers: key ? { Authorization: `Bearer ${key}` } : {}, credentials: 'omit', signal: stop.signal })).json()
    } finally { clearTimeout(timer) }
  }
  const direct = async report => post(report, { key: typeof options.key === 'function' ? await Promise.resolve().then(options.key).catch(() => null) : options.key })

  // ---- The page. The draft stays here when the page closes, until it is sent. ----
  const draft = { text: '', email: '', pictures: [] }
  let options = { slug: APP_SLUG, app: 'This app', platform: system }, device = system, state = '', error = '', page = null, sheet, probe
  /** Electron: the main process keeps the text too, because a sign-in window goes away. */
  const keep = () => options.keep?.({ text: draft.text, email: draft.email })
  const words = () => ({ ...WORDS, ...(typeof options.lang === 'function' ? options.lang() : options.lang) })

  // No innerHTML and no style attribute: a strict Content-Security-Policy refuses them.
  function el(tag, props, ...inside) {
    const { aria = {}, ...rest } = props ?? {}, node = Object.assign(document.createElement(tag), rest)
    for (const name in aria) node.setAttribute(name === 'role' ? name : `aria-${name}`, aria[name])
    node.append(...inside)
    return node
  }
  function icon(d, size = 24) {
    const [svg, path] = ['svg', 'path'].map(tag => document.createElementNS('http://www.w3.org/2000/svg', tag))
    for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': 'true' })) svg.setAttribute(name, value)
    path.setAttribute('d', d); svg.append(path)
    return svg
  }
  function makeHost(...inside) {
    const host = document.createElement('publik-report'), root = host.attachShadow({ mode: 'open' })
    try {
      if (!sheet) { sheet = new CSSStyleSheet(); sheet.replaceSync(CSS) }
      root.adoptedStyleSheets = [sheet]
    } catch { root.append(el('style', { textContent: CSS })) } // Safari before 16.4
    root.append(...inside)
    return host
  }
  /** 0 (black) to 255 (white), or null when the color is transparent. */
  function light(color) {
    probe ??= el('canvas', { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })
    probe.clearRect(0, 0, 1, 1); probe.fillStyle = color; probe.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data
    return a < 128 ? null : r * .3 + g * .59 + b * .11
  }
  /** The app's own colors, or a light or dark set that fits what lies under the point (x, y). */
  function paint(host, x, y) {
    const under = document.elementsFromPoint(x, y).filter(e => e.localName !== 'publik-report').map(e => light(getComputedStyle(e).backgroundColor)).find(l => l !== null)
    const dark = under === undefined ? light(getComputedStyle(document.body).color) > 128 : under < 128
    const own = options.colors ?? {}
    for (const [name, value] of Object.entries({ scheme: dark ? 'dark' : 'light', ...(dark ? DARK : LIGHT), ...(own[dark ? 'dark' : 'light'] ?? own) })) host.style.setProperty(`--pr-${name}`, value)
  }

  async function addPictures(files) {
    error = ''
    for (const file of [...files].filter(f => f.type.startsWith('image/'))) try {
      if (draft.pictures.length >= PICTURES) break
      const pic = await createImageBitmap(file), k = Math.min(1, 1600 / Math.max(pic.width, pic.height))
      const canvas = el('canvas', { width: Math.round(pic.width * k) || 1, height: Math.round(pic.height * k) || 1 }), g = canvas.getContext('2d')
      g.fillStyle = '#fff'; g.fillRect(0, 0, canvas.width, canvas.height); g.drawImage(pic, 0, 0, canvas.width, canvas.height)
      // publik's server takes 4.5 MB in one call, so one picture is at most 1.35 MB.
      for (let q = .8; q > .1 && !(canvas.jpeg?.length < 1.8e6); q -= .2) canvas.jpeg = canvas.toDataURL('image/jpeg', q).split(',')[1]
      if (draft.pictures.length < PICTURES) draft.pictures.push(canvas)
    } catch { error = words().badPicture }
    page?.show()
  }

  async function submit() {
    if (state === 'sent') return closeReport()
    if (state) return
    const w = words()
    if (!page.mail.checkValidity()) { error = w.badEmail; return page.show() }
    const report = { slug: options.slug, version: options.version ?? '', platform: options.platform, email: draft.email.trim(), description: `${draft.text.trim()}\n\n${page.also.textContent}`, screenshots: draft.pictures.map(c => c.jpeg) }
    state = 'sending'; error = ''; page.show()
    const answer = await Promise.race([Promise.resolve(report).then(options.send ?? direct).catch(() => null), new Promise(done => setTimeout(done, 65_000))])
    if (answer?.ok === true) { state = 'sent'; draft.text = ''; draft.pictures = []; keep() } else {
      state = ''
      error = `${typeof answer?.error === 'string' && /\S\s+\S/.test(answer.error) ? answer.error.slice(0, 200) : w.failed} ${w.kept}`
    }
    page?.show()
  }

  /** False also between Escape and the 'close' event, which comes with the next frame. */
  const isOpen = () => Boolean(page?.dialog.open && page.dialog.isConnected)
  function openReport() {
    if (isOpen() || !document.body) return
    page?.gone()
    if (state === 'sent') state = ''
    const w = words(), field = (tag, id, text, props) => [el('label', { htmlFor: id, textContent: text }), el(tag, { id, ...props })]
    const [whatLabel, what] = field('textarea', 'what', w.what, { maxLength: MOST, placeholder: w.whatHint, value: draft.text, oninput: () => { draft.text = what.value; error = ''; keep(); show() } })
    const [mailLabel, mail] = field('input', 'mail', w.email, { type: 'email', autocomplete: 'email', maxLength: 320, placeholder: w.emailHint, value: draft.email, oninput: () => { draft.email = mail.value; keep() } })
    const file = el('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: () => { addPictures(file.files).then(() => { file.value = '' }) } })
    const pics = el('div', { className: 'pics', aria: { role: 'group', label: w.pictures } }), also = el('small', { textContent: details() })
    const add = el('button', { type: 'button', className: 'add', onclick: () => file.click(), aria: { label: w.add } }, icon(PLUS))
    const fields = el('div', null, whatLabel, what, el('div', { className: 'label', textContent: w.pictures }), pics, file, mailLabel, mail, el('small', { textContent: w.also }), also, el('small', { textContent: w.key, hidden: !(options.key || options.signedIn) }))
    const sent = el('div', { className: 'sent', aria: { role: 'status' } }), alert = el('p', { aria: { role: 'alert' } }), go = el('button', { type: 'button', onclick: submit })
    const dialog = el('dialog', { aria: { label: w.title } },
      el('header', null, el('button', { type: 'button', onclick: closeReport, aria: { label: w.close } }, icon(CROSS)), el('h1', { textContent: w.title, tabIndex: -1, autofocus: true })), el('main', null, fields, sent), el('footer', null, alert, go))
    const host = makeHost(dialog), view = globalThis.visualViewport

    function show() {
      const n = draft.pictures.length
      if (pics.childElementCount !== n + (n < PICTURES) || pics.shown !== n) pics.replaceChildren(...draft.pictures.map((canvas, i) => {
        canvas.setAttribute('role', 'img'); canvas.setAttribute('aria-label', `${w.picture} ${i + 1}`)
        return el('span', null, canvas, el('button', { type: 'button', aria: { label: `${w.remove} ${i + 1}` }, onclick: () => { draft.pictures.splice(i, 1); show(); (pics.querySelector('.add') ?? go).focus() } }, icon(CROSS, 14)))
      }), ...n < PICTURES ? [add] : [])
      pics.shown = n
      fields.inert = state === 'sending'; fields.hidden = state === 'sent'
      if (state === 'sent' && !sent.childElementCount) sent.append(el('i', null, icon(CHECK, 32)), el('h2', { textContent: w.sent }), el('p', { textContent: w.thanks.replace('{app}', options.app) }))
      if (alert.textContent !== error) alert.textContent = error
      go.textContent = { '': w.send, sending: w.sending, sent: w.done }[state]
      go.disabled = !state && draft.text.trim().length < LEAST
      go.setAttribute('aria-disabled', String(go.disabled || state === 'sending'))
    }
    const keyboard = () => dialog.style.setProperty('--pr-keys', `${view.scale === 1 ? Math.max(0, innerHeight - view.height - view.offsetTop) : 0}px`)
    // The keys and clicks of this page are not for the shortcuts of the app.
    for (const type of ['keydown', 'keyup', 'keypress', 'paste', 'copy', 'cut', 'pointerdown', 'mousedown', 'click', 'wheel', 'focusin', 'focusout', 'dragover', 'drop']) host.addEventListener(type, e => e.stopPropagation())
    dialog.addEventListener('paste', e => { if (e.clipboardData.files.length) { e.preventDefault(); addPictures(e.clipboardData.files) } })
    // Without this, a picture that a person drops here replaces the whole window of the app.
    for (const type of ['dragover', 'drop']) dialog.addEventListener(type, e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); if (type === 'drop') addPictures(e.dataTransfer.files) } })
    const focus = () => { if (!/ios|android/.test(system) && matchMedia('(pointer: fine)').matches) what.focus() } // on a phone it opens the keyboard over the page
    // A dialog that the app opens now by itself (a welcome page after the start) must not cover this page.
    const above = new MutationObserver(list => { if (dialog.open && list.some(m => m.target.localName === 'dialog' && m.target.open)) { dialog.close(); dialog.showModal(); focus() } })
    const gone = () => { if (page?.dialog === dialog) page = null; host.remove(); above.disconnect(); view?.removeEventListener('resize', keyboard) }
    dialog.addEventListener('close', () => { if (!dialog.open) gone() }) // Escape, and the back key on Android
    view?.addEventListener('resize', keyboard)

    host.setAttribute('page', '')
    page = { host, dialog, mail, also, show, gone }
    show(); paint(host, innerWidth / 2, innerHeight / 2)
    document.body.append(host); dialog.showModal()
    above.observe(document.body, { subtree: true, attributeFilter: ['open'] })
    focus()
    readDevice().then(text => { device = text; also.textContent = details() })
  }
  /** Returns true when the page was open: the back key of a phone then has done its work. */
  const closeReport = () => { const was = isOpen(), old = page; old?.dialog.close(); old?.gone(); return was }

  /** Puts the button at the top right, or into `target` / left of `before`. Returns a function that takes it away. */
  function mount(given = {}) {
    const bridge = globalThis.publikReportBridge // Electron: see electron-preload.cjs
    if (given.errors === false && options.errors !== false) faults.length = 0 // what came before this call
    options = { ...options, ...bridge?.info, ...(bridge && { send: bridge.send, keep: bridge.keep }), ...given }
    if (!options.slug) console.error('publik-report: write the slug of the app in APP_SLUG')
    if (bridge && !mount.wired) { mount.wired = true; Object.assign(draft, bridge.info.draft); bridge.onOpen(openReport) }
    if (given.target === null) return () => {} // no button: the app opens the page from its own menu
    const host = makeHost(el('button', { type: 'button', className: 'bug', title: words().title, onclick: openReport, aria: { label: words().title } }, icon(BUG, 20)))
    const find = at => typeof at === 'string' ? document.querySelector(at) : at
    const color = () => { const b = host.getBoundingClientRect(); if (host.isConnected) paint(host, b.x + b.width / 2, b.y + b.height / 2) }
    let timer
    const later = () => { clearTimeout(timer); timer = setTimeout(color, 100) }, look = new MutationObserver(later), scheme = matchMedia('(prefers-color-scheme: dark)')
    const put = () => {
      const before = find(given.before) ?? null, bar = before?.parentNode ?? find(given.target)
      if (!bar) { host.setAttribute('floating', ''); host.style.setProperty('--pr-top', `${given.offset?.top ?? 12}px`); host.style.setProperty('--pr-right', `${given.offset?.right ?? 16}px`) }
      const parent = bar ?? document.body
      // The button of an earlier call goes. The open page stays: the app can mount again while a person writes.
      for (const old of parent.querySelectorAll(':scope > publik-report')) if (old !== page?.host) old.remove()
      parent.insertBefore(host, before); color()
      for (const node of [document.documentElement, document.body]) look.observe(node, { attributes: true })
      for (const ms of [300, 2000]) setTimeout(color, ms) // the app draws itself after this call
    }
    scheme.addEventListener('change', later)
    if (document.body) put(); else addEventListener('DOMContentLoaded', put, { once: true })
    return () => { removeEventListener('DOMContentLoaded', put); scheme.removeEventListener('change', later); look.disconnect(); clearTimeout(timer); host.remove() }
  }

  globalThis.PublikReport = { mount, openReport, closeReport, note, clean, form, post }
  if (typeof module === 'object' && module.exports) module.exports = globalThis.PublikReport
})()
