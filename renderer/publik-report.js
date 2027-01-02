// "Report a Bug" for an app whose window is a web page: the round button, the page and the onboarding step. No dependencies.
// Load it with <script src> or as a module. It always sets globalThis.PublikReport.
(() => {
  'use strict'
  const APP_SLUG = "cue" // Write the slug of the publik listing here, in double quotes. The publik scan reads this line.
  const REPORT_URL = 'https://publikhq.com/api/report'
  const LEAST = 10, MOST = 4000, PICTURES = 3
  const WORDS = {
    title: 'Report a Bug', close: 'Close', what: 'What went wrong, or what is your idea?', whatHint: 'What did you do? What happened? What do you want to see?',
    pictures: 'Screenshots (optional)', picture: 'Screenshot', add: 'Add Screenshot', remove: 'Remove Screenshot', badPicture: 'This picture does not open.',
    email: 'Email (optional)', emailHint: 'We will respond to you within 24 hours', badEmail: 'Check the email address.',
    also: 'Also sent:', key: 'The publik key of this app goes with it too, if there is one. When you are signed in, we can then answer to your publik account.', send: 'Send Report', sending: 'Sending...', sent: 'Report sent', thanks: 'Thank you. It is now with the people who build {app}.', reply: 'We will respond to you within 24 hours.', done: 'Done',
    failed: 'The report was not sent. Check your internet connection and try again.', kept: 'Your text stays here.',
    stepTitle: 'Found a bug? Have an idea?', stepText: 'Press this button {place} at any time. Tell us what is broken, what you miss, or what you think of {app}.', stepPlace: 'at the top right',
    stepReply: 'Leave your email, and we will respond to you within 24 hours.', stepSend: 'Send Feedback', stepOk: 'Got It',
  }
  const LIGHT = { bg: '#ffffff', surface: '#f0f1f3', text: '#111317', muted: '#5d6673', line: '#c4c9d0', warn: '#a34700' }
  const DARK = { bg: '#0e0f11', surface: '#1c1e21', text: '#f2f4f7', muted: '#98a2b0', line: '#3d4147', warn: '#ffaf13' }
  const BUG = 'M8 12a4 4 0 0 1 8 0v4a4 4 0 0 1-8 0Z M12 12v8 M9.5 8.3a2.5 2.5 0 0 1 5 0 M8 14H3.5 M20.5 14H16 M8.3 10.8 5 8.5 M15.7 10.8 19 8.5 M8.5 17.8 5.5 20 M15.5 17.8l3 2.2'
  const CROSS = 'M6 6l12 12 M18 6 6 18', PLUS = 'M12 5v14 M5 12h14', CHECK = 'M4 13l5 5L20 7'
  const CSS = `
:host { all: initial !important; display: inline-block !important; flex: none !important; position: relative !important; -webkit-app-region: no-drag !important; }
:host([floating]) { position: fixed !important; z-index: var(--publik-report-z, 40) !important; right: calc(var(--pr-right) + env(safe-area-inset-right, 0px)) !important;
  top: calc(var(--pr-top) + env(safe-area-inset-top, 0px) + env(titlebar-area-height, 0px)) !important; }
:host([page]), :host([step]) { position: fixed !important; } /* in the flow, it makes a window of 100% height scroll */
@media print { :host { display: none !important; } }
*, ::before, ::after { box-sizing: border-box; }
button { all: unset; box-sizing: border-box; display: flex; align-items: center; justify-content: center; flex: none; cursor: pointer; -webkit-tap-highlight-color: transparent; }
button:active { opacity: .7; }
button:focus-visible { outline: 2px solid var(--pr-text); outline-offset: 2px; }
svg { display: block; }
.bug { position: relative; width: 32px; height: 32px; border-radius: 50%; background: var(--pr-surface); color: var(--pr-text); -webkit-app-region: no-drag; }
:host([floating]) .bug { width: 36px; height: 36px; }
@media (pointer: coarse) { .bug::after { content: ''; position: absolute; inset: -6px; border-radius: 50%; } }
dialog { color-scheme: var(--pr-scheme); position: fixed; inset: 0; width: 100%; height: 100%; max-width: none; max-height: none; margin: 0; border: 0; flex-direction: column; overflow: hidden; -webkit-app-region: no-drag;
  padding: calc(env(safe-area-inset-top, 0px) + var(--pr-pan, 0px)) 0 calc(env(safe-area-inset-bottom, 0px) + var(--pr-keys, 0px)); background: var(--pr-bg); color: var(--pr-text); font: 14px/20px var(--pr-font, system-ui, -apple-system, "Segoe UI", sans-serif); }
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
::placeholder { color: var(--pr-muted); opacity: 1; } @media (max-width: 400px) { ::placeholder { font-size: 14px; } } /* the mail hint fits at 320 */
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
footer button { width: 100%; min-height: 48px; padding: 8px 16px; border-radius: 24px; text-align: center; background: var(--pr-text); color: var(--pr-bg); font-size: 16px; font-weight: 600; }
footer button:disabled, footer button[aria-disabled=true] { opacity: .45; cursor: default; }
@media (min-width: 560px) { dialog { width: 480px; height: fit-content; max-height: min(760px, 100% - 32px); margin: auto; border-radius: 16px; box-shadow: 0 0 0 1px var(--pr-line), 0 24px 64px rgba(0, 0, 0, .35); } }
@media (min-width: 560px) and (max-height: 680px) { textarea { height: 92px; } .pics span, .pics .add { height: 72px; } }
dialog.step { overflow-y: auto; text-align: center; text-wrap: balance; font-size: 15px; line-height: 21px; }
.step main { flex: 1 0 auto; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; overflow: visible; overflow-wrap: anywhere; padding: 28px 28px 20px; }
.step .bug { display: flex; align-items: center; justify-content: center; width: 56px; height: 56px; margin-bottom: 4px; } .step h2 { font-size: 22px; line-height: 28px; } .step strong { display: block; margin-top: 10px; font-weight: 620; }
.step footer { position: sticky; bottom: 0; display: flex; flex-wrap: wrap; gap: 12px; padding: 4px 16px 16px; border: 0; background: var(--pr-bg); } .step footer button { flex: 1 1 120px; width: auto; padding: 8px 10px; } .step footer button:first-child { background: var(--pr-surface); color: var(--pr-text); }
@media (max-width: 400px) { .step main { padding: 28px 20px 20px; } }
@media (min-width: 560px) { dialog.step { width: 440px; } .step footer { padding: 4px 24px 24px; } }
@media (max-height: 420px) { .step main { gap: 6px; padding: 14px 24px 10px; } .step .bug { width: 40px; height: 40px; margin: 0; } .step strong { margin-top: 6px; } .step footer { padding-bottom: 14px; } .step footer button { min-height: 44px; } }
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
  let options = { slug: APP_SLUG, app: 'This app', platform: system }, device = system, state = '', error = '', page = null, card = null, sheet, probe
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
    for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(name, value)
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
    // The keys and clicks of a page are not for the shortcuts of the app.
    if (inside[0].localName === 'dialog') for (const type of ['keydown', 'keyup', 'keypress', 'paste', 'copy', 'cut', 'pointerdown', 'mousedown', 'click', 'wheel', 'focusin', 'focusout', 'dragover', 'drop']) host.addEventListener(type, e => e.stopPropagation())
    return host
  }
  /** 0 (black) to 255 (white), or null when the color is transparent. */
  function light(color) {
    // Nearly every color comes as rgb(). Only another form needs the canvas, and that can fail: a busy iPhone has no drawing process for it.
    const plain = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(color)
    let [, r, g, b, a = 1] = plain ?? []
    if (!plain) try {
      probe ??= el('canvas', { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })
      probe.clearRect(0, 0, 1, 1); probe.fillStyle = color; probe.fillRect(0, 0, 1, 1);
      [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data; a /= 255
    } catch { probe = null; return null }
    return a < .5 ? null : r * .3 + g * .59 + b * .11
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
    if (card) stepSeen() // a menu of the app opened the page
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
      if (state === 'sent' && !sent.childElementCount) sent.append(el('i', null, icon(CHECK, 32)), el('h2', { textContent: w.sent }), el('p', { textContent: w.thanks.replace('{app}', () => options.app) }), ...draft.email.trim() ? [el('p', { textContent: w.reply })] : [])
      if (alert.textContent !== error) alert.textContent = error
      go.textContent = { '': w.send, sending: w.sending, sent: w.done }[state]
      go.disabled = !state && draft.text.trim().length < LEAST
      go.setAttribute('aria-disabled', String(go.disabled || state === 'sending'))
    }
    // The keyboard covers the lower part of the page. For a field low on the page, an iPhone also moves the page up: it stays in the part that shows.
    const keyboard = () => {
      const pan = view.scale === 1 ? Math.max(0, view.offsetTop) : 0
      dialog.style.setProperty('--pr-pan', `${pan}px`)
      // While the page is up, innerHeight of an iPhone is only the part of the page from there on.
      const whole = pan ? Math.max(innerHeight, document.documentElement.clientHeight) : innerHeight
      dialog.style.setProperty('--pr-keys', `${view.scale === 1 ? Math.max(0, whole - view.height - pan) : 0}px`)
      if (mail.matches(':focus')) fields.parentNode.scrollTop += Math.max(0, mail.getBoundingClientRect().bottom + 16 - fields.parentNode.getBoundingClientRect().bottom)
    }
    dialog.addEventListener('paste', e => { if (e.clipboardData.files.length) { e.preventDefault(); addPictures(e.clipboardData.files) } })
    // Without this, a picture that a person drops here replaces the whole window of the app.
    for (const type of ['dragover', 'drop']) dialog.addEventListener(type, e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); if (type === 'drop') addPictures(e.dataTransfer.files) } })
    const focus = () => { if (!/ios|android/.test(system) && matchMedia('(pointer: fine)').matches) what.focus() } // on a phone it opens the keyboard over the page
    // A dialog that the app opens now by itself (a welcome page after the start) must not cover this page.
    const above = new MutationObserver(list => { if (dialog.open && list.some(m => m.target.localName === 'dialog' && m.target.open)) { dialog.close(); dialog.showModal(); focus() } })
    const gone = () => { if (page?.dialog === dialog) page = null; host.remove(); above.disconnect(); for (const type of ['resize', 'scroll']) view?.removeEventListener(type, keyboard) }
    dialog.addEventListener('close', () => { if (!dialog.open) gone() }) // Escape, and the back key on Android
    for (const type of ['resize', 'scroll']) view?.addEventListener(type, keyboard)

    host.setAttribute('page', '')
    page = { host, dialog, mail, also, show, gone }
    show(); paint(host, innerWidth / 2, innerHeight / 2)
    document.body.append(host); dialog.showModal()
    above.observe(document.body, { subtree: true, attributeFilter: ['open'] })
    focus()
    readDevice().then(text => { device = text; also.textContent = details() })
  }
  /** Returns true when the page or the step was open: the back key of a phone then has done its work. */
  const closeReport = () => { const was = isOpen() || Boolean(card), old = page; if (card) stepSeen(); old?.dialog.close(); old?.gone(); return was }

  // ---- The onboarding step "Found a bug? Have an idea?". It shows one time for each install. ----
  const STEP = 'publik-feedback-step', HERE = { get: () => localStorage.getItem(STEP), set: () => localStorage.setItem(STEP, '1') }
  let seen = false, touched = 0, held = false, hush = false, stopStep = () => {}
  // What the person does in the app now. The step waits for the end of a drag, and longer for a person who writes and stops to think.
  for (const type of ['keydown', 'pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'touchmove', 'wheel', 'dragover']) globalThis.addEventListener?.(type, e => {
    if (type.startsWith('pointer')) { held = e.buttons > 0; if (type === 'pointermove' && !held) return }
    touched = Date.now() + (type === 'keydown' && e.target.closest?.('input, textarea, [contenteditable]') ? 4000 : 0)
  }, { capture: true, passive: true })
  // While the step is open, no key is for the app. The key that closes the step can stay down: its repeats would press a button of the app.
  globalThis.addEventListener?.('keydown', e => {
    if (!e.repeat) hush = Boolean(card)
    if (hush && e.repeat) e.preventDefault()
    if (hush && (e.repeat || e.target !== card.host)) e.stopImmediatePropagation()
  }, true)
  globalThis.addEventListener?.('focus', () => { if (card) card.since = Date.now() }) // the click beside the card that brings the window back is not for the step
  /** The texts of the step, for an app that draws it in its own first pages. */
  function stepWords(place) {
    const w = words()
    return { title: w.stepTitle, text: w.stepText.replace('{place}', () => place ?? w.stepPlace).replace('{app}', () => options.app), reply: w.stepReply, send: w.stepSend, ok: w.stepOk }
  }
  /** The person saw the step. An app that draws the step itself calls it when the person goes on. */
  async function stepSeen() {
    seen = true; stopStep()
    try { await (options.store ?? HERE).set(true) } catch {} // then it shows at most one time for each start
  }
  /** False for a dialog that the app keeps in the page and hides: also with opacity 0, or beside the window. */
  function visible(e) {
    if (!e.getClientRects().length || getComputedStyle(e).visibility === 'hidden' || e.closest('[aria-hidden=true], [inert]')) return false
    const b = e.getBoundingClientRect() // a frame with no size can have a dialog in it
    if (b.width && b.height && (b.right <= 0 || b.bottom <= 0 || b.left >= innerWidth || b.top >= innerHeight)) return false
    for (; e; e = e.parentElement) if (getComputedStyle(e).opacity === '0') return false
    return true
  }
  /** Another dialog that the person sees, a video or a game. */
  const covered = () => Boolean(document.fullscreenElement || document.pointerLockElement) || [...document.querySelectorAll('dialog[open], [role=dialog]:not([aria-modal=false]), [role=alertdialog], [aria-modal=true]')].some(visible)
  function showCard(place) {
    // A person who writes or taps in the app when the step comes did not see it yet: the first 0.6 seconds close nothing. A click with no detail comes from a screen reader or a key. A click on a button counts from the moment when the card came: a panel beside another app gets the focus from that same click.
    const early = () => Date.now() - card.since < 600
    const w = stepWords(place), button = (text, press) => el('button', { type: 'button', textContent: text, onclick: e => { if (!e.detail || Date.now() - card.shown > 600) press() } })
    const send = button(w.send, () => { stepSeen(); openReport() }), ok = button(w.ok, () => { stepSeen() })
    const dialog = el('dialog', { className: 'step', aria: { labelledby: 'title', describedby: 'text' } }, el('main', null, el('span', { className: 'bug' }, icon(BUG, 32)), el('h2', { id: 'title', textContent: w.title }),
      el('div', { id: 'text' }, el('p', { textContent: w.text }), el('strong', { textContent: w.reply }))), el('footer', null, send, ok)), host = makeHost(dialog)
    dialog.addEventListener('keydown', e => {
      if (e.key === 'Tab') { e.preventDefault(); (host.shadowRoot.activeElement === ok ? send : ok).focus() } else if (early()) e.preventDefault()
      if (e.key.length === 1 && e.key !== ' ') card.since = Date.now()
    })
    for (const type of ['dragover', 'drop']) dialog.addEventListener(type, e => e.preventDefault()) // without this, a file that a person drops here replaces the window of the app
    dialog.addEventListener('close', () => { if (card?.host === host) stepSeen() }) // Escape, and the back key on Android
    let down = false // a press that starts in the card and ends outside marks text
    const outside = e => { const b = dialog.getBoundingClientRect(); return e.target === dialog && (e.clientX < b.left || e.clientX > b.right || e.clientY < b.top || e.clientY > b.bottom) }
    dialog.addEventListener('pointerdown', e => { down = outside(e) })
    dialog.addEventListener('click', e => { if (down && outside(e) && !early()) stepSeen() })
    host.setAttribute('step', ''); paint(host, innerWidth / 2, innerHeight / 2)
    card = { host, dialog, since: Date.now(), shown: Date.now() }
    document.body.append(host); dialog.showModal(); ok.focus({ preventScroll: true })
  }
  /** Shows the step when the main page was quiet for a second: no dialog, no key, no click, and `ready` says yes. Returns a function that stops it. */
  function step({ ready, place, store, force } = {}) {
    stopStep()
    if (store) options.store = store
    let on = true, quiet = 0
    const stop = () => { on = false; if (stopStep === stop && card) { const old = card; card = null; old.dialog.close(); old.host.remove() } }
    const saw = async () => { try { seen ||= Boolean(await (options.store ?? HERE).get()) } catch {} return seen && !force }
    const free = async () => { try { return typeof ready !== 'function' || await ready() } catch { return false } }
    stopStep = stop
    ;(async () => {
      if (await saw() || (typeof ready !== 'function' && await ready === false)) return
      for (; on; await new Promise(done => setTimeout(done, 300))) {
        if (card) { if (covered() || !card.host.isConnected) { card.host.remove(); card = null; quiet = 0 } continue } // a dialog of the app opened: the step comes again later
        const now = document.body && document.visibilityState === 'visible' && !isOpen() && !covered() && !held && Date.now() - touched > 1000 && await free()
        quiet = now ? quiet + 1 : 0
        if (quiet === 3 && await saw()) return // the person saw it in another window of the app
        if (on && quiet > 3) showCard(place)
      }
    })().catch(() => {}) // the promise `ready` failed: no step in this start
    return stop
  }

  /** Puts the button at the top right, or into `target` / left of `before`. Returns a function that takes it away. */
  function mount(given = {}) {
    const bridge = globalThis.publikReportBridge // Electron: see electron-preload.cjs
    if (given.errors === false && options.errors !== false) faults.length = 0 // what came before this call
    options = { ...options, ...bridge?.info, ...(bridge && { send: bridge.send, keep: bridge.keep }), ...given }
    if (page) page.also.textContent = details() // the app gave its version or system after the page opened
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
      for (const old of parent.querySelectorAll(':scope > publik-report')) if (old !== page?.host && old !== card?.host) old.remove()
      parent.insertBefore(host, before); color()
      for (const node of [document.documentElement, document.body]) look.observe(node, { attributes: true })
      for (const ms of [300, 2000]) setTimeout(color, ms) // the app draws itself after this call
    }
    scheme.addEventListener('change', later)
    if (document.body) put(); else addEventListener('DOMContentLoaded', put, { once: true })
    return () => { removeEventListener('DOMContentLoaded', put); scheme.removeEventListener('change', later); look.disconnect(); clearTimeout(timer); host.remove() }
  }

  globalThis.PublikReport = { mount, openReport, closeReport, step, stepSeen, stepWords, icon: size => icon(BUG, size), note, clean, form, post }
  if (typeof module === 'object' && module.exports) module.exports = globalThis.PublikReport
})()
