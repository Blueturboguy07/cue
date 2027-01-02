// cue_share.node (macOS): keeps cue's menu bar item out of screen shares and screenshots (owner D1, Dec 12 2026).
//
// Electron's Tray has no content protection. On macOS a menu bar item lives in a window of the app's own
// (class NSStatusBarWindow, in [NSApp windows]); the sharing type NSWindowSharingNone is what Electron's
// setContentProtection sets for cue's main window, and macOS then leaves that window out of every capture.
//
// setStatusItemSharing(hidden) sets the sharing type of every status bar window of this process
// (NSWindowSharingNone when hidden is true, NSWindowSharingReadOnly when false) and returns how many it set.
// statusItemsHiddenFromCapture() asks the window server, the one that makes every capture, about those same
// windows: N > 0 when it lists N of them and every one has sharing state "none"; 0 when it lists none (macOS 26
// draws a menu bar item outside the app: the 0.2.23 draft check found no status window of cue's process in the
// window list, and the item showed in captures); -N when N of them are still in captures. cue keeps its menu bar
// item while protected only on a result above 0 (src/tray.js).
// keepOtherAppActive() tells the window server that a press on cue's panel does not make cue the active app, and
// returns the number of panels (src/panel-keyboard.js). AppKit sets this mark for an NSPanel with the style
// NSWindowStyleMaskNonactivatingPanel. Electron's window type "panel" has that style but is no NSPanel, so AppKit
// leaves the mark out (measured on macOS 15 with Electron 33: a press made cue the active app).
// forgetKeyboard() is for the moment after the panel lost the keyboard: AppKit remembers it as the last key window
// and gives it the keyboard again at the next press on it, also when it may not become the key window. To take the
// panel out of the window list for a moment makes AppKit forget that (measured on macOS 15 and 26).
// unhideQuietly() ends the "hidden" state that app.hide() gives cue, and leaves the other app active.
// voiceOverOn() is 1 while VoiceOver runs.
// All must run on the main thread: Electron's main process runs JavaScript there.
//
// Node-API (ABI-stable) with the few declarations it needs written out, so it builds with clang alone (no
// node-gyp, no headers): scripts/build-mac-share.js. The napi_* symbols come from the Electron binary at load
// time (-undefined dynamic_lookup).
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef int napi_status; // napi_ok == 0
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);
extern napi_status napi_create_function(napi_env env, const char *name, size_t length, napi_callback cb, void *data, napi_value *result);
extern napi_status napi_set_named_property(napi_env env, napi_value object, const char *name, napi_value value);
extern napi_status napi_get_cb_info(napi_env env, napi_callback_info info, size_t *argc, napi_value *argv, napi_value *this_arg, void **data);
extern napi_status napi_get_value_bool(napi_env env, napi_value value, bool *result);
extern napi_status napi_create_int32(napi_env env, int32_t value, napi_value *result);
#define CUE_NAPI_AUTO_LENGTH SIZE_MAX

static napi_value SetStatusItemSharing(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = { NULL };
  bool hidden = true;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == 0 && argc >= 1 && argv[0] != NULL) {
    napi_get_value_bool(env, argv[0], &hidden);
  }
  int32_t count = 0;
  for (NSWindow *window in [NSApp windows]) {
    if ([NSStringFromClass([window class]) rangeOfString:@"StatusBarWindow"].location == NSNotFound) continue;
    [window setSharingType:(hidden ? NSWindowSharingNone : NSWindowSharingReadOnly)];
    count++;
  }
  napi_value result = NULL;
  napi_create_int32(env, count, &result);
  return result;
}

static napi_value StatusItemsHiddenFromCapture(napi_env env, napi_callback_info info) {
  (void)info;
  NSMutableSet<NSNumber *> *numbers = [NSMutableSet set];
  for (NSWindow *window in [NSApp windows]) {
    if ([NSStringFromClass([window class]) rangeOfString:@"StatusBarWindow"].location == NSNotFound) continue;
    if ([window windowNumber] > 0) [numbers addObject:@([window windowNumber])];
  }
  int32_t hidden = 0, shown = 0;
  if (numbers.count > 0) {
    CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionAll, kCGNullWindowID);
    if (list != NULL) {
      for (NSDictionary *entry in (__bridge NSArray *)list) {
        NSNumber *number = entry[(__bridge NSString *)kCGWindowNumber];
        if (number == nil || ![numbers containsObject:number]) continue;
        NSNumber *sharing = entry[(__bridge NSString *)kCGWindowSharingState];
        if (sharing != nil && sharing.intValue == kCGWindowSharingNone) hidden++; else shown++;
      }
      CFRelease(list);
    }
  }
  napi_value result = NULL;
  napi_create_int32(env, shown > 0 ? -shown : hidden, &result);
  return result;
}

@interface NSWindow (CuePreventsActivation)
- (void)_setPreventsActivation:(BOOL)prevents; // AppKit's own setter of the mark; there is no public one
@end

static napi_value KeepOtherAppActive(napi_env env, napi_callback_info info) {
  (void)info;
  int32_t count = 0;
  for (NSWindow *window in [NSApp windows]) {
    if (([window styleMask] & NSWindowStyleMaskNonactivatingPanel) == 0) continue;
    if (![window respondsToSelector:@selector(_setPreventsActivation:)]) continue;
    [window _setPreventsActivation:YES];
    count++;
  }
  napi_value result = NULL;
  napi_create_int32(env, count, &result);
  return result;
}

static napi_value ForgetKeyboard(napi_env env, napi_callback_info info) {
  (void)env;
  (void)info;
  for (NSWindow *window in [NSApp windows]) {
    if (([window styleMask] & NSWindowStyleMaskNonactivatingPanel) == 0 || ![window isVisible] || [window isKeyWindow]) continue;
    if ([[window childWindows] count] > 0) continue; // an open bug page would leave the screen with the panel
    [window orderOut:nil];
    [window orderFrontRegardless];
  }
  return NULL;
}

static napi_value VoiceOverOn(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value result = NULL;
  napi_create_int32(env, [[NSWorkspace sharedWorkspace] isVoiceOverEnabled] ? 1 : 0, &result);
  return result;
}

static napi_value UnhideQuietly(napi_env env, napi_callback_info info) {
  (void)env;
  (void)info;
  [NSApp unhideWithoutActivation];
  return NULL;
}

__attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  napi_value fn = NULL;
  if (napi_create_function(env, "setStatusItemSharing", CUE_NAPI_AUTO_LENGTH, SetStatusItemSharing, NULL, &fn) == 0) {
    napi_set_named_property(env, exports, "setStatusItemSharing", fn);
  }
  napi_value check = NULL;
  if (napi_create_function(env, "statusItemsHiddenFromCapture", CUE_NAPI_AUTO_LENGTH, StatusItemsHiddenFromCapture, NULL, &check) == 0) {
    napi_set_named_property(env, exports, "statusItemsHiddenFromCapture", check);
  }
  napi_value keep = NULL;
  if (napi_create_function(env, "keepOtherAppActive", CUE_NAPI_AUTO_LENGTH, KeepOtherAppActive, NULL, &keep) == 0) {
    napi_set_named_property(env, exports, "keepOtherAppActive", keep);
  }
  napi_value unhide = NULL;
  if (napi_create_function(env, "unhideQuietly", CUE_NAPI_AUTO_LENGTH, UnhideQuietly, NULL, &unhide) == 0) {
    napi_set_named_property(env, exports, "unhideQuietly", unhide);
  }
  napi_value forget = NULL;
  if (napi_create_function(env, "forgetKeyboard", CUE_NAPI_AUTO_LENGTH, ForgetKeyboard, NULL, &forget) == 0) {
    napi_set_named_property(env, exports, "forgetKeyboard", forget);
  }
  napi_value voiceOver = NULL;
  if (napi_create_function(env, "voiceOverOn", CUE_NAPI_AUTO_LENGTH, VoiceOverOn, NULL, &voiceOver) == 0) {
    napi_set_named_property(env, exports, "voiceOverOn", voiceOver);
  }
  return exports;
}
