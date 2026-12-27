// "Report a Bug" in the main process of an Electron app: the call to publik, the Help menu, the Dock menu (Mac)
// and the taskbar menu (Windows). Call setupReport() at the top of the main file, before the first window opens.
'use strict'
const { app, BrowserWindow, ipcMain, Menu, MenuItem, net } = require('electron')
const path = require('node:path')

const REPORT_URL = 'https://publikhq.com/api/report', LABEL = 'Report a Bug', FLAG = '--report-a-bug', ID = 'publik-report'
const pages = new Set(), known = new WeakSet() // the web pages that have the button
let options = {}, draft = {}, waiting = process.argv.includes(FLAG), first // `first`: the page that got a call that waited

/** For a tray menu or a menu of the app: Menu.buildFromTemplate([..., reportItem()]) */
const reportItem = () => ({ id: ID, label: options.label ?? LABEL, click: openReport })

function openReport() {
  const window = page => BrowserWindow.fromWebContents(page)
  const page = [...pages].find(p => window(p)?.isFocused()) ?? [...pages].pop()
  if (!page) { // no window yet: the page opens when the window is ready
    waiting = true
    if (options.createWindow) options.createWindow(); else app.emit('activate', {}, false)
    return
  }
  const win = window(page)
  if (win?.isMinimized()) win.restore()
  win?.show(); win?.focus()
  page.send('publik-report:open')
}

/** For an app whose main window does not have the page: call it when that window is there. It opens a call that no page took. */
const openWaiting = () => { if (waiting) openReport() }

/** The page is closed, or it shows another address. A sign-in page that goes away at once takes the call of the icon menu with it, so the next page gets it. */
function gone(page) {
  pages.delete(page)
  if (first?.page === page && Date.now() - first.at < 5000) waiting = true
  first = null
}

async function send(event, report) {
  // Only the top page of a window. The page cannot choose the address, the slug or the key.
  if (!event.senderFrame || event.senderFrame.parent || typeof report?.description !== 'string') return { ok: false }
  const form = new FormData(), text = value => typeof value === 'string' ? value : ''
  const fields = { appSlug: options.slug, surface: 'in_app', appVersion: options.version, platform: options.platform, description: report.description.replace(/\r\n?|\n/g, '\r\n').slice(0, 5000), email: text(report.email).slice(0, 320) }
  for (const name in fields) if (fields[name]) form.append(name, fields[name])
  const pictures = (Array.isArray(report.screenshots) ? report.screenshots : []).slice(0, 3).map(s => Buffer.from(text(s), 'base64'))
  pictures.filter(p => p[0] === 0xff && p[1] === 0xd8 && p.length < 5e6).forEach((p, i) => form.append('screenshots', new Blob([p], { type: 'image/jpeg' }), `screenshot-${i + 1}.jpg`))
  try {
    const key = typeof options.key === 'function' ? await Promise.resolve().then(options.key).catch(() => null) : options.key
    const answer = await net.fetch(options.url || REPORT_URL, { method: 'POST', body: form, headers: key ? { Authorization: `Bearer ${key}` } : {}, credentials: 'omit', signal: AbortSignal.timeout(60_000) })
    const body = await answer.json()
    if (body?.ok === true) draft.text = ''
    return { ok: body?.ok === true, error: body?.error, statusPath: body?.statusPath }
  } catch { return { ok: false } }
}

function addToHelp(menu) {
  if (!menu || menu.getMenuItemById(ID)) return menu
  const help = menu.items.find(i => i.role === 'help' || /^&?help$/i.test(i.label))
  if (help?.submenu) help.submenu.append(new MenuItem(reportItem()))
  else menu.append(new MenuItem({ role: 'help', submenu: [reportItem()] }))
  return menu
}
function addToDock(menu) {
  menu ??= new Menu()
  if (!menu.getMenuItemById(ID)) menu.append(new MenuItem(reportItem()))
  return menu
}
/** The item stays when the app builds its menu again. */
function always(owner, add) {
  const name = owner === Menu ? 'setApplicationMenu' : 'setMenu', set = owner[name].bind(owner)
  owner[name] = menu => set(add(menu))
}

/** { slug, app, version?, key?, createWindow?, label? }. `key` is the publik install key (pk_...) or a function that gives it. */
function setupReport(given) {
  const platform = { darwin: 'macos', win32: 'windows' }[process.platform] ?? 'linux'
  options = { app: app.getName(), version: app.getVersion(), platform, ...given }
  const { slug, version } = options, system = process.getSystemVersion()
  const os = platform === 'windows' ? `Windows ${Number(system.split('.')[2]) >= 22000 ? 11 : 10} (${system})` : `${platform === 'macos' ? 'macOS' : 'Linux'} ${system}`
  ipcMain.on('publik-report:info', event => { event.returnValue = { slug, app: options.app, version, platform, os, signedIn: Boolean(options.key), draft } })
  // The text that is not sent yet. The sign-in window loads a new page for each step and then closes, so the text must live here.
  ipcMain.on('publik-report:draft', (_event, given) => { draft = { text: String(given?.text ?? '').slice(0, 4000), email: String(given?.email ?? '').slice(0, 320) } })
  ipcMain.handle('publik-report:send', send)
  ipcMain.on('publik-report:ready', ({ sender }) => {
    pages.add(sender)
    if (!known.has(sender)) { known.add(sender); for (const event of ['destroyed', 'did-navigate']) sender.on(event, () => gone(sender)) }
    if (waiting) { waiting = false; first = { page: sender, at: Date.now() }; openReport() }
  })
  // Windows starts the app again for the taskbar menu. With app.requestSingleInstanceLock() the running app gets this event.
  app.on('second-instance', (_event, argv) => { if (argv.includes(FLAG)) openReport() })
  always(Menu, addToHelp)
  if (app.dock) always(app.dock, addToDock)
  app.whenReady().then(() => {
    if (Menu.getApplicationMenu()) Menu.setApplicationMenu(Menu.getApplicationMenu())
    if (app.dock) app.dock.setMenu(app.dock.getMenu())
    if (process.platform === 'win32') app.setUserTasks([{
      program: process.env.PORTABLE_EXECUTABLE_FILE ?? process.execPath, arguments: process.defaultApp ? `"${path.resolve(process.argv[1])}" ${FLAG}` : FLAG,
      iconPath: process.execPath, iconIndex: 0, title: options.label ?? LABEL, description: options.label ?? LABEL,
    }])
  })
}

module.exports = { setupReport, openReport, openWaiting, reportItem }
