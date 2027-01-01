#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>
#include <math.h>

extern void cue_capture_frame(void *, const uint8_t *, size_t, size_t, size_t, int64_t);
extern void cue_capture_error(void *, const char *);
extern double cue_capture_mode_score(size_t, size_t, double, size_t, size_t, double);

static NSArray<AVCaptureDevice *> *devices(void) {
    AVCaptureDeviceType external;
    NSMutableArray<AVCaptureDeviceType> *types =
        [NSMutableArray arrayWithObject:AVCaptureDeviceTypeBuiltInWideAngleCamera];
    if (@available(macOS 14.0, *)) {
        external = AVCaptureDeviceTypeExternal;
        [types addObject:AVCaptureDeviceTypeContinuityCamera];
    } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        external = AVCaptureDeviceTypeExternalUnknown;
#pragma clang diagnostic pop
    }
    [types addObject:external];
    return [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:types
        mediaType:AVMediaTypeVideo position:AVCaptureDevicePositionUnspecified].devices;
}

static BOOL selectable(AVCaptureDevice *device) {
    NSString *name = [device.localizedName stringByTrimmingCharactersInSet:
        NSCharacterSet.whitespaceAndNewlineCharacterSet].lowercaseString;
    return device.connected && ![name hasPrefix:@"cue camera"] &&
        [device.uniqueID caseInsensitiveCompare:@"B775941B-70CE-49A6-A1D5-59AB81B372C1"]
            != NSOrderedSame;
}

void cue_capture_cameras(void *context, void (*add)(void *, const char *, const char *)) {
    @autoreleasepool {
        for (AVCaptureDevice *device in devices()) {
            if (selectable(device))
                add(context, device.uniqueID.UTF8String, device.localizedName.UTF8String);
        }
    }
}

@interface CueCapture : NSObject <AVCaptureVideoDataOutputSampleBufferDelegate>
@property(nonatomic, strong) AVCaptureSession *session;
@property(nonatomic, strong) AVCaptureVideoDataOutput *output;
@property(nonatomic, strong) dispatch_queue_t queue;
@property(nonatomic, strong) NSMutableArray *observers;
// Only accessed on the serial callback queue once the session is configured.
@property(nonatomic) void *context;
@property(nonatomic) BOOL permissionGranted;
@end

@implementation CueCapture
- (void)captureOutput:(AVCaptureOutput *)output didOutputSampleBuffer:(CMSampleBufferRef)sample
       fromConnection:(AVCaptureConnection *)connection {
    (void)output;
    (void)connection;
    if (!_context) return;
    if (!_permissionGranted) {
        AVAuthorizationStatus auth = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
        if (auth == AVAuthorizationStatusDenied || auth == AVAuthorizationStatusRestricted)
            cue_capture_error(_context, "Camera access was denied. Check macOS Camera permissions.");
        if (auth != AVAuthorizationStatusAuthorized) return;
        _permissionGranted = YES;
    }
    CVPixelBufferRef image = CMSampleBufferGetImageBuffer(sample);
    CMClockRef clock = _session.synchronizationClock;
    if (!image || !clock || CVPixelBufferGetPixelFormatType(image) != kCVPixelFormatType_32BGRA)
        return;
    CMTime time = CMSyncConvertTime(CMSampleBufferGetPresentationTimeStamp(sample),
        clock, CMClockGetHostTimeClock());
    time = CMTimeConvertScale(time, 1000000000, kCMTimeRoundingMethod_RoundTowardZero);
    if (!CMTIME_IS_NUMERIC(time) || time.value <= 0 ||
        CVPixelBufferLockBaseAddress(image, kCVPixelBufferLock_ReadOnly)) return;

    cue_capture_frame(_context, CVPixelBufferGetBaseAddress(image),
        CVPixelBufferGetWidth(image), CVPixelBufferGetHeight(image),
        CVPixelBufferGetBytesPerRow(image), time.value);
    CVPixelBufferUnlockBaseAddress(image, kCVPixelBufferLock_ReadOnly);
}

- (void)observe:(NSNotificationName)name object:(id)object message:(NSString *)message {
    __weak CueCapture *weakSelf = self;
    id token = [NSNotificationCenter.defaultCenter addObserverForName:name object:object
        queue:nil usingBlock:^(NSNotification *notification) {
            CueCapture *capture = weakSelf;
            if (!capture) return;
            NSError *error = notification.userInfo[AVCaptureSessionErrorKey];
            NSString *detail = error.localizedDescription ?: message;
            dispatch_async(capture.queue, ^{
                if (capture.context) cue_capture_error(capture.context, detail.UTF8String);
            });
        }];
    [_observers addObject:token];
}

- (void)stop {
    for (id token in _observers) [NSNotificationCenter.defaultCenter removeObserver:token];
    [_observers removeAllObjects];
    [_output setSampleBufferDelegate:nil queue:NULL];
    [_session stopRunning];
    dispatch_sync(_queue, ^{ self.context = NULL; });
}
@end

static BOOL configure_device(AVCaptureDevice *device, size_t width, size_t height, double fps,
                             NSError **error) {
    AVCaptureDeviceFormat *best = nil;
    double bestScore = HUGE_VAL;
    CMTime duration = kCMTimeInvalid;
    for (AVCaptureDeviceFormat *format in device.formats) {
        CMVideoDimensions size = CMVideoFormatDescriptionGetDimensions(format.formatDescription);
        if (size.width < 2 || size.height < 2 || size.width > 8192 || size.height > 8192)
            continue;
        for (AVFrameRateRange *range in format.videoSupportedFrameRateRanges) {
            double rate = fmax(range.minFrameRate, fmin(fps, range.maxFrameRate));
            double score = cue_capture_mode_score(width, height, fps, size.width, size.height, rate);
            if (score >= bestScore) continue;
            bestScore = score;
            best = format;
            duration = rate == range.maxFrameRate ? range.minFrameDuration :
                rate == range.minFrameRate ? range.maxFrameDuration : CMTimeMakeWithSeconds(1.0 / rate, 1000000000);
        }
    }
    if (!best || ![device lockForConfiguration:error]) return NO;
    device.activeFormat = best;
    device.activeVideoMinFrameDuration = duration;
    device.activeVideoMaxFrameDuration = duration;
    [device unlockForConfiguration];
    return YES;
}

void *cue_capture_open(const char *device_id, size_t width, size_t height, double fps, void *context) {
    @autoreleasepool {
        NSString *identifier = [NSString stringWithUTF8String:device_id];
        AVCaptureDevice *device = nil;
        for (AVCaptureDevice *candidate in devices()) {
            if (selectable(candidate) && [candidate.uniqueID isEqualToString:identifier]) {
                device = candidate;
                break;
            }
        }
        if (!device) {
            cue_capture_error(context, "Selected camera is unavailable. Refresh the camera list.");
            return NULL;
        }
        AVAuthorizationStatus auth = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
        if (auth == AVAuthorizationStatusDenied || auth == AVAuthorizationStatusRestricted) {
            cue_capture_error(context, "Camera access was denied. Check macOS Camera permissions.");
            return NULL;
        }

        NSError *error = nil;
        AVCaptureDeviceInput *input = [AVCaptureDeviceInput deviceInputWithDevice:device error:&error];
        if (!input) {
            cue_capture_error(context, error.localizedDescription.UTF8String ?: "Could not open camera.");
            return NULL;
        }
        CueCapture *capture = [CueCapture new];
        capture.context = context;
        capture.permissionGranted = auth == AVAuthorizationStatusAuthorized;
        capture.session = [AVCaptureSession new];
        capture.output = [AVCaptureVideoDataOutput new];
        capture.queue = dispatch_queue_create("com.cue.eye.capture", DISPATCH_QUEUE_SERIAL);
        capture.observers = [NSMutableArray array];
        capture.output.alwaysDiscardsLateVideoFrames = YES;
        capture.output.videoSettings = @{(id)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA)};

        [capture.session beginConfiguration];
        BOOL configured = [capture.session canAddInput:input];
        if (configured) [capture.session addInput:input];
        configured = configured && [capture.session canAddOutput:capture.output];
        if (configured) {
            [capture.session addOutput:capture.output];
            configured = configure_device(device, width, height, fps, &error);
        }
        [capture.session commitConfiguration];
        if (!configured) {
            cue_capture_error(context, error.localizedDescription.UTF8String ?: "Camera has no supported video mode.");
            return NULL;
        }

        [capture.output setSampleBufferDelegate:capture queue:capture.queue];
        [capture observe:AVCaptureDeviceWasDisconnectedNotification object:device message:@"Camera disconnected."];
        [capture observe:AVCaptureSessionRuntimeErrorNotification object:capture.session message:@"Camera capture failed."];
        [capture observe:AVCaptureSessionWasInterruptedNotification object:capture.session message:@"Camera interrupted. Check whether another app is using it."];
        [capture observe:AVCaptureSessionDidStopRunningNotification object:capture.session message:@"Camera stopped running."];
        [capture.session startRunning];
        if (!capture.session.running) {
            [capture stop];
            cue_capture_error(context, "Camera could not start. Check permission and whether another app is using it.");
            return NULL;
        }
        return (__bridge_retained void *)capture;
    }
}

void cue_capture_close(void *handle) {
    @autoreleasepool {
        CueCapture *capture = (__bridge_transfer CueCapture *)handle;
        [capture stop];
    }
}
