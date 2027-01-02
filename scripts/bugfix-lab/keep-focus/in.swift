import Cocoa
import ApplicationServices
let a = CommandLine.arguments
func num(_ i: Int) -> Double { Double(a[i])! }
let src = CGEventSource(stateID: .hidSystemState)
func mouse(_ t: CGEventType, _ p: CGPoint, _ b: CGMouseButton = .left, _ n: Int64 = 1) {
  let e = CGEvent(mouseEventSource: src, mouseType: t, mouseCursorPosition: p, mouseButton: b)!
  e.setIntegerValueField(.mouseEventClickState, value: n); e.post(tap: .cghidEventTap); usleep(15000)
}
func here() -> CGPoint { CGEvent(source: nil)!.location }
func glide(_ to: CGPoint, _ t: CGEventType = .mouseMoved) {
  let f = here(); for i in 1...12 { let k = Double(i) / 12; mouse(t, CGPoint(x: f.x + (to.x - f.x) * k, y: f.y + (to.y - f.y) * k)) }
}
func axAll(_ e: AXUIElement, _ depth: Int, _ hit: (AXUIElement, String) -> Bool) -> Bool {
  var r: CFTypeRef?; AXUIElementCopyAttributeValue(e, kAXRoleAttribute as CFString, &r)
  if hit(e, (r as? String) ?? "") { return true }
  if depth > 40 { return false }
  var c: CFTypeRef?; AXUIElementCopyAttributeValue(e, kAXChildrenAttribute as CFString, &c)
  for k in (c as? [AXUIElement]) ?? [] { if axAll(k, depth + 1, hit) { return true } }
  return false
}
switch a[1] {
case "front":
  print(NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "none")
case "click":
  let p = CGPoint(x: num(2), y: num(3)); glide(p); usleep(300000)
  let b: CGMouseButton = a.count > 4 && a[4] == "right" ? .right : .left
  let n = a.count > 4 && a[4] == "double" ? 2 : 1
  for i in 1...n { mouse(b == .right ? .rightMouseDown : .leftMouseDown, p, b, Int64(i)); mouse(b == .right ? .rightMouseUp : .leftMouseUp, p, b, Int64(i)) }
case "drag":
  let p = CGPoint(x: num(2), y: num(3)); glide(p); usleep(300000); mouse(.leftMouseDown, p); usleep(100000)
  glide(CGPoint(x: num(4), y: num(5)), .leftMouseDragged); usleep(100000); mouse(.leftMouseUp, here())
case "type":
  for ch in a[2] { var u = Array(String(ch).utf16)
    for down in [true, false] { let e = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: down)!; e.flags = []; e.keyboardSetUnicodeString(stringLength: u.count, unicodeString: &u); e.post(tap: .cghidEventTap); usleep(8000) } }
case "key": // key <code> [cmd,shift,ctrl]
  var f: CGEventFlags = []; let m = a.count > 3 ? a[3] : ""
  if m.contains("cmd") { f.insert(.maskCommand) }; if m.contains("shift") { f.insert(.maskShift) }; if m.contains("ctrl") { f.insert(.maskControl) }
  for down in [true, false] { let e = CGEvent(keyboardEventSource: src, virtualKey: CGKeyCode(Int(a[2])!), keyDown: down)!; e.flags = f; e.post(tap: .cghidEventTap); usleep(20000) }
case "wins": // windows of the process name, with layer, sharing state and on-screen
  let l = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as! [[String: Any]]
  for w in l where (w["kCGWindowOwnerName"] as? String ?? "") == a[2] {
    let b = w["kCGWindowBounds"] as! [String: Any]
    print("layer=\(w["kCGWindowLayer"]!) sharing=\(w["kCGWindowSharingState"]!) onscreen=\(w["kCGWindowIsOnscreen"] ?? 0) \(b["X"]!),\(b["Y"]!) \(b["Width"]!)x\(b["Height"]!)")
  }
case "ax": // like VoiceOver: switch the screen reader support on, or put the focus into the first text area
  let pid = NSWorkspace.shared.runningApplications.first { $0.bundleIdentifier == a[2] }!.processIdentifier
  let app = AXUIElementCreateApplication(pid)
  if a[3] == "at" { var ws: CFTypeRef?, v: CFTypeRef?; AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &ws); var o = CGPoint.zero; if let w = (ws as? [AXUIElement])?.first { AXUIElementCopyAttributeValue(w, kAXPositionAttribute as CFString, &v); if let v = v { AXValueGetValue(v as! AXValue, .cgPoint, &o) } }; print("\(Int(o.x)),\(Int(o.y))") }
  else if a[3] == "text" { _ = axAll(app, 0) { e, r in if r == "AXTextArea" { var v: CFTypeRef?; AXUIElementCopyAttributeValue(e, kAXValueAttribute as CFString, &v); print((v as? String) ?? "?"); return true }; return false } }
  else if a[3] == "dump" {
    var h: CFTypeRef?, ws: CFTypeRef?; AXUIElementCopyAttributeValue(app, kAXHiddenAttribute as CFString, &h); AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &ws)
    var n = 0, buttons = 0, texts = 0; _ = axAll(app, 0) { _, r in n += 1; if r == "AXButton" { buttons += 1 }; if r == "AXTextArea" { texts += 1 }; return false }
    var at: AXUIElement?, role: CFTypeRef?, d: CFTypeRef?; AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(a[4])!, Float(a[5])!, &at)
    if let e = at { AXUIElementCopyAttributeValue(e, kAXRoleAttribute as CFString, &role); AXUIElementCopyAttributeValue(e, kAXDescriptionAttribute as CFString, &d) }
    print("hidden=\(h ?? "?" as CFTypeRef) windows=\((ws as? [AXUIElement])?.count ?? -1) parts=\(n) buttons=\(buttons) textareas=\(texts) atHideButton=\(role ?? "none" as CFTypeRef)/\(d ?? "" as CFTypeRef)")
  } else if a[3] == "on" { _ = AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue); print(AXUIElementSetAttributeValue(app, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue).rawValue) }
  else { let ok = axAll(app, 0) { e, r in
      if a[3] == "press" { var d: CFTypeRef?; AXUIElementCopyAttributeValue(e, kAXDescriptionAttribute as CFString, &d); if r == "AXButton" && (d as? String) == a[4] { print("press", AXUIElementPerformAction(e, kAXPressAction as CFString).rawValue); return true }; return false }
      if r == "AXTextArea" { print("focus", AXUIElementSetAttributeValue(e, kAXFocusedAttribute as CFString, kCFBooleanTrue).rawValue); return true }; return false }
    print("found", ok) }
case "res":
  let d = CGMainDisplayID(); let ms = CGDisplayCopyAllDisplayModes(d, nil) as! [CGDisplayMode]
  if let m = ms.first(where: { $0.width == Int(a[2])! && $0.height == Int(a[3])! }) { print("set", CGDisplaySetDisplayMode(d, m, nil).rawValue) } else { print("no mode", ms.map { "\($0.width)x\($0.height)" }.joined(separator: " ")) }
case "flicker": // press at a point and look each millisecond if the panel of cue is on the screen
  let p = CGPoint(x: num(2), y: num(3)); glide(p); usleep(200000); mouse(.leftMouseDown, p); mouse(.leftMouseUp, p)
  let t0 = CFAbsoluteTimeGetCurrent(); var looks = 0, gone = 0, first = 0.0, last = 0.0
  while CFAbsoluteTimeGetCurrent() - t0 < 0.8 { looks += 1
    let l = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as! [[String: Any]]
    if !l.contains(where: { ($0["kCGWindowOwnerName"] as? String ?? "") == "cue" && ($0["kCGWindowLayer"] as? Int ?? 0) > 25 }) { gone += 1; last = CFAbsoluteTimeGetCurrent() - t0; if first == 0 { first = last } } }
  print("looks=\(looks) gone=\(gone) from=\(Int(first * 1000))ms to=\(Int(last * 1000))ms")
default: exit(2)
}
