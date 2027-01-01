#import <Foundation/Foundation.h>
#import <SystemExtensions/SystemExtensions.h>
#include <node_api.h>

extern int cue_mac_ready(void);

@interface CueExtensionRequest : NSObject <OSSystemExtensionRequestDelegate>
@property(nonatomic) napi_threadsafe_function callback;
@end

static CueExtensionRequest *activeRequest;
static NSString *const extensionID = @"com.cue.overlay.camera";

static void emit(napi_env env, napi_value callback, void *context, void *data) {
    (void)context;
    NSDictionary *event = CFBridgingRelease(data);
    if (!env || !callback) return;
    napi_value result, name, code, domain, version, global;
    napi_create_object(env, &result);
    napi_create_string_utf8(env, [event[@"state"] UTF8String], NAPI_AUTO_LENGTH, &name);
    napi_set_named_property(env, result, "state", name);
    if (event[@"code"]) {
        napi_create_int32(env, [event[@"code"] intValue], &code);
        napi_set_named_property(env, result, "code", code);
        napi_create_string_utf8(env, [event[@"domain"] UTF8String], NAPI_AUTO_LENGTH, &domain);
        napi_set_named_property(env, result, "domain", domain);
    }
    if (event[@"version"]) {
        napi_create_string_utf8(env, [event[@"version"] UTF8String], NAPI_AUTO_LENGTH, &version);
        napi_set_named_property(env, result, "version", version);
    }
    napi_get_global(env, &global);
    napi_call_function(env, global, callback, 1, &result, NULL);
}

@implementation CueExtensionRequest
- (void)report:(NSDictionary *)event done:(BOOL)done {
    if (!self.callback) return;
    void *data = (void *)CFBridgingRetain(event);
    if (napi_call_threadsafe_function(self.callback, data, napi_tsfn_nonblocking) != napi_ok) {
        CFRelease(data);
    }
    if (done) {
        napi_release_threadsafe_function(self.callback, napi_tsfn_release);
        self.callback = NULL;
        activeRequest = nil;
    }
}

- (void)requestNeedsUserApproval:(OSSystemExtensionRequest *)request {
    [self report:@{@"state": @"needsApproval"} done:NO];
}

- (void)request:(OSSystemExtensionRequest *)request didFailWithError:(NSError *)error {
    [self report:@{@"state": @"failed", @"code": @(error.code), @"domain": error.domain} done:YES];
}

- (void)request:(OSSystemExtensionRequest *)request didFinishWithResult:(OSSystemExtensionRequestResult)result {
    NSString *state = result == OSSystemExtensionRequestCompleted ? @"completed" : @"needsRestart";
    [self report:@{@"state": state} done:YES];
}

- (void)request:(OSSystemExtensionRequest *)request foundProperties:(NSArray<OSSystemExtensionProperties *> *)properties {
    NSString *state = @"available";
    NSString *version = @"";
    for (OSSystemExtensionProperties *property in properties) {
        if (property.isUninstalling) {
            if ([state isEqualToString:@"available"]) state = @"needsRestart";
        } else if (property.isAwaitingUserApproval) {
            state = @"needsApproval";
        } else if (property.isEnabled &&
                   [property.bundleVersion compare:version options:NSNumericSearch] == NSOrderedDescending) {
            version = property.bundleVersion;
        }
    }
    if (version.length) {
        NSURL *folder = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:@"Contents/Library/SystemExtensions"];
        NSURL *url = [folder URLByAppendingPathComponent:[extensionID stringByAppendingString:@".systemextension"]];
        NSString *bundled = [NSBundle bundleWithURL:url].infoDictionary[@"CFBundleVersion"];
        state = [bundled compare:version options:NSNumericSearch] == NSOrderedDescending ? @"update" : @"installed";
    }
    [self report:@{@"state": state, @"version": version} done:YES];
}

- (OSSystemExtensionReplacementAction)request:(OSSystemExtensionRequest *)request
    actionForReplacingExtension:(OSSystemExtensionProperties *)existing
    withExtension:(OSSystemExtensionProperties *)replacement {
    NSComparisonResult order = [replacement.bundleVersion compare:existing.bundleVersion options:NSNumericSearch];
    return order == NSOrderedDescending ? OSSystemExtensionReplacementActionReplace
                                          : OSSystemExtensionReplacementActionCancel;
}
@end

static napi_value request_extension(napi_env env, napi_callback_info info) {
    size_t count = 2;
    napi_value args[2], name, undefined;
    napi_valuetype callbackType;
    napi_valuetype actionType;
    bool activate = false;
    if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 2 ||
        napi_typeof(env, args[0], &actionType) != napi_ok ||
        (actionType != napi_null && napi_get_value_bool(env, args[0], &activate) != napi_ok) ||
        napi_typeof(env, args[1], &callbackType) != napi_ok || callbackType != napi_function) {
        napi_throw_type_error(env, NULL, "Expected request(boolean or null, callback)");
        return NULL;
    }
    if (!NSThread.isMainThread || ![NSBundle.mainBundle.bundleIdentifier isEqualToString:@"com.cue.overlay"]) {
        napi_throw_error(env, NULL, "Call from cue's packaged Electron main process");
        return NULL;
    }
    if (activeRequest) {
        napi_throw_error(env, NULL, "A camera extension request is already pending");
        return NULL;
    }
    napi_create_string_utf8(env, "cue Camera activation", NAPI_AUTO_LENGTH, &name);
    napi_threadsafe_function callback;
    if (napi_create_threadsafe_function(env, args[1], NULL, name, 0, 1, NULL, NULL, NULL, emit, &callback) != napi_ok) {
        napi_throw_error(env, NULL, "Could not create the system extension callback");
        return NULL;
    }
    napi_unref_threadsafe_function(env, callback);
    activeRequest = [CueExtensionRequest new];
    activeRequest.callback = callback;
    OSSystemExtensionRequest *request = actionType == napi_null
        ? [OSSystemExtensionRequest propertiesRequestForExtension:extensionID queue:dispatch_get_main_queue()]
        : activate
        ? [OSSystemExtensionRequest activationRequestForExtension:extensionID queue:dispatch_get_main_queue()]
        : [OSSystemExtensionRequest deactivationRequestForExtension:extensionID queue:dispatch_get_main_queue()];
    request.delegate = activeRequest;
    [OSSystemExtensionManager.sharedManager submitRequest:request];
    napi_get_undefined(env, &undefined);
    return undefined;
}

static napi_value camera_ready(napi_env env, napi_callback_info info) {
    (void)info;
    napi_value ready;
    napi_get_boolean(env, cue_mac_ready() != 0, &ready);
    return ready;
}

NAPI_MODULE_INIT() {
    napi_value request, ready;
    napi_create_function(env, "request", NAPI_AUTO_LENGTH, request_extension, NULL, &request);
    napi_set_named_property(env, exports, "request", request);
    napi_create_function(env, "ready", NAPI_AUTO_LENGTH, camera_ready, NULL, &ready);
    napi_set_named_property(env, exports, "ready", ready);
    return exports;
}
