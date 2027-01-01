#include <CoreMediaIO/CMIOHardware.h>
#include <CoreMedia/CoreMedia.h>
#include <CoreVideo/CoreVideo.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <unistd.h>

enum { WIDTH = 1280, HEIGHT = 720 };
static const CFStringRef device_uid = CFSTR("B775941B-70CE-49A6-A1D5-59AB81B372C1");

typedef struct {
    int writer;
    CMIODeviceID device;
    CMIOStreamID stream;
    CMSimpleQueueRef queue;
    CVPixelBufferPoolRef pool;
    CMVideoFormatDescriptionRef format;
} CueSink;

static CMIODeviceID find_device(void) {
    CMIOObjectPropertyAddress address = {kCMIOHardwarePropertyDevices,
        kCMIOObjectPropertyScopeGlobal, kCMIOObjectPropertyElementMain};
    UInt32 size = 0, used = 0;
    if (CMIOObjectGetPropertyDataSize(kCMIOObjectSystemObject, &address, 0, NULL, &size) || !size)
        return 0;
    CMIODeviceID *devices = malloc(size);
    if (!devices) return 0;
    CMIODeviceID found = 0;
    if (!CMIOObjectGetPropertyData(kCMIOObjectSystemObject, &address, 0, NULL, size, &used, devices)) {
        address.mSelector = kCMIODevicePropertyDeviceUID;
        for (UInt32 i = 0; i < used / sizeof(*devices); i++) {
            CFStringRef uid = NULL;
            UInt32 returned = 0;
            if (!CMIOObjectGetPropertyData(devices[i], &address, 0, NULL, sizeof(uid), &returned, &uid) && uid) {
                Boolean match = CFEqual(uid, device_uid);
                CFRelease(uid);
                if (match) {
                    found = devices[i];
                    break;
                }
            }
        }
    }
    free(devices);
    return found;
}

int cue_mac_ready(void) { return find_device() != 0; }

int64_t cue_mac_time(void) {
    CMTime time = CMClockGetTime(CMClockGetHostTimeClock());
    return CMTimeConvertScale(time, 1000000000, kCMTimeRoundingMethod_RoundTowardZero).value;
}

static void queue_changed(CMIOStreamID stream, void *token, void *context) {
    (void)stream;
    (void)token;
    (void)context;
}

static void release_sink(CueSink *sink) {
    if (sink->queue) CFRelease(sink->queue);
    if (sink->pool) CFRelease(sink->pool);
    if (sink->format) CFRelease(sink->format);
    close(sink->writer);
    free(sink);
}

// The extension also enforces a single writer. Reserve the local writer
// before calling CMIO so a second helper gets a distinct busy result.
static int lock_writer(int *busy) {
    char path[PATH_MAX];
    const char name[] = "com.cue.overlay.camera.writer";
    size_t length = confstr(_CS_DARWIN_USER_TEMP_DIR, path, sizeof(path));
    if (length == 0 || length > sizeof(path) - sizeof(name)) return -1;
    memcpy(path + length - 1, name, sizeof(name));
    int fd = open(path, O_CREAT | O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0600);
    if (fd < 0) return -1;
    if (flock(fd, LOCK_EX | LOCK_NB) == 0) return fd;
    *busy = errno == EWOULDBLOCK;
    close(fd);
    return -1;
}

void *cue_mac_open(int *busy) {
    *busy = 0;
    CMIODeviceID device = find_device();
    if (!device) return NULL;
    CMIOObjectPropertyAddress address = {kCMIODevicePropertyStreams,
        kCMIODevicePropertyScopeOutput, kCMIOObjectPropertyElementMain};
    UInt32 used = 0;
    CMIOStreamID stream = 0;
    if (CMIOObjectGetPropertyData(device, &address, 0, NULL, sizeof(stream), &used, &stream) ||
        used != sizeof(stream) || !stream)
        return NULL;
    CueSink *sink = calloc(1, sizeof(*sink));
    if (!sink) return NULL;
    sink->writer = lock_writer(busy);
    if (sink->writer < 0) {
        free(sink);
        return NULL;
    }
    sink->device = device;
    sink->stream = stream;
    int w = WIDTH, h = HEIGHT, bgra = kCVPixelFormatType_32BGRA;
    CFNumberRef width = CFNumberCreate(NULL, kCFNumberIntType, &w);
    CFNumberRef height = CFNumberCreate(NULL, kCFNumberIntType, &h);
    CFNumberRef pixel_format = CFNumberCreate(NULL, kCFNumberIntType, &bgra);
    CFDictionaryRef empty = CFDictionaryCreate(NULL, NULL, NULL, 0,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    const void *keys[] = {kCVPixelBufferWidthKey, kCVPixelBufferHeightKey,
        kCVPixelBufferPixelFormatTypeKey, kCVPixelBufferIOSurfacePropertiesKey};
    const void *values[] = {width, height, pixel_format, empty};
    CFDictionaryRef attrs = CFDictionaryCreate(NULL, keys, values, 4,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    CVReturn cv_status = CVPixelBufferPoolCreate(NULL, NULL, attrs, &sink->pool);
    CFRelease(attrs);
    CFRelease(empty);
    CFRelease(pixel_format);
    CFRelease(height);
    CFRelease(width);

    if (cv_status ||
        CMVideoFormatDescriptionCreate(NULL, bgra, WIDTH, HEIGHT, NULL, &sink->format) ||
        CMIOStreamCopyBufferQueue(stream, queue_changed, NULL, &sink->queue) || !sink->queue) {
        release_sink(sink);
        return NULL;
    }
    OSStatus start = CMIODeviceStartStream(device, stream);
    if (start) {
        *busy = start == kCMIOHardwareNotStoppedError;
        release_sink(sink);
        return NULL;
    }
    return sink;
}

int cue_mac_viewer(void *handle) {
    CueSink *sink = handle;
    CMIOObjectPropertyAddress address = {0x63757677u, // 'cuvw'
        kCMIOObjectPropertyScopeGlobal, kCMIOObjectPropertyElementMain};
    if (!CMIOObjectHasProperty(sink->device, &address)) {
        // An installed older extension does not publish viewer demand.
        return find_device() == sink->device ? 2 : -1;
    }
    CFStringRef value = NULL;
    UInt32 used = 0;
    if (CMIOObjectGetPropertyData(sink->device, &address, 0, NULL,
            sizeof(value), &used, &value))
        return -1;
    if (used != sizeof(value) || !value) return -1;
    int viewer = -1;
    if (CFGetTypeID(value) == CFStringGetTypeID()) {
        if (CFEqual(value, CFSTR("attached"))) viewer = 1;
        else if (CFEqual(value, CFSTR("waiting"))) viewer = 0;
    }
    CFRelease(value);
    return viewer;
}

int cue_mac_send(void *handle, const uint8_t *rgba, int64_t timestamp_ns) {
    CueSink *sink = handle;
    if (CMSimpleQueueGetCount(sink->queue) != 0) return 0;

    CVPixelBufferRef image = NULL;
    int max_buffers = 6;
    CFNumberRef limit = CFNumberCreate(NULL, kCFNumberIntType, &max_buffers);
    const void *key = kCVPixelBufferPoolAllocationThresholdKey;
    const void *value = limit;
    CFDictionaryRef aux = CFDictionaryCreate(NULL, &key, &value, 1,
        &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    CVReturn result = CVPixelBufferPoolCreatePixelBufferWithAuxAttributes(NULL, sink->pool, aux, &image);
    CFRelease(aux);
    CFRelease(limit);
    if (result == kCVReturnWouldExceedAllocationThreshold) return 0;
    if (result) return -1;
    if (CVPixelBufferLockBaseAddress(image, 0)) {
        CFRelease(image);
        return -1;
    }
    uint8_t *base = CVPixelBufferGetBaseAddress(image);
    size_t stride = CVPixelBufferGetBytesPerRow(image);
    for (size_t y = 0; y < HEIGHT; y++) {
        uint8_t *out = base + stride * y;
        for (size_t x = 0; x < WIDTH; x++, rgba += 4, out += 4) {
            out[0] = rgba[2];
            out[1] = rgba[1];
            out[2] = rgba[0];
            out[3] = 255;
        }
    }
    CVPixelBufferUnlockBaseAddress(image, 0);

    CMSampleTimingInfo timing = {CMTimeMake(1, 30), CMTimeMake(timestamp_ns, 1000000000), kCMTimeInvalid};
    CMSampleBufferRef sample = NULL;
    OSStatus status = CMSampleBufferCreateReadyWithImageBuffer(NULL, image, sink->format, &timing, &sample);
    CFRelease(image);
    if (status) return -1;
    status = CMSimpleQueueEnqueue(sink->queue, sample);
    if (status) CFRelease(sample);
    return status == kCMSimpleQueueError_QueueIsFull ? 0 : (status ? -1 : 1);
}

void cue_mac_close(void *handle) {
    CueSink *sink = handle;
    CMIODeviceStopStream(sink->device, sink->stream);
    release_sink(sink);
}
