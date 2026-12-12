// cue_share.node (macOS): keeps cue's menu bar item out of screen shares and screenshots (owner D1, Dec 12 2026).
//
// Electron's Tray has no content protection. On macOS a menu bar item lives in a window of the app's own
// (class NSStatusBarWindow, in [NSApp windows]); the sharing type NSWindowSharingNone is what Electron's
// setContentProtection sets for cue's main window, and macOS then leaves that window out of every capture.
//
// One function: setStatusItemSharing(hidden) sets the sharing type of every status bar window of this process
// (NSWindowSharingNone when hidden is true, NSWindowSharingReadOnly when false) and returns how many it set.
// It must run on the main thread: Electron's main process runs JavaScript there.
//
// Node-API (ABI-stable) with the few declarations it needs written out, so it builds with clang alone (no
// node-gyp, no headers): scripts/build-mac-share.js. The napi_* symbols come from the Electron binary at load
// time (-undefined dynamic_lookup).
#import <AppKit/AppKit.h>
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

__attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  napi_value fn = NULL;
  if (napi_create_function(env, "setStatusItemSharing", CUE_NAPI_AUTO_LENGTH, SetStatusItemSharing, NULL, &fn) == 0) {
    napi_set_named_property(env, exports, "setStatusItemSharing", fn);
  }
  return exports;
}
