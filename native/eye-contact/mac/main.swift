import CoreGraphics
import CoreMedia
import CoreMediaIO
import CoreText
import Dispatch
import Foundation
import IOSurface
import Security

private let width = 1280, height = 720
private let duration = CMTime(value: 1, timescale: 30)
private let cadence: Int64 = 33_333_333
private let stale: Int64 = 150_000_000
private let deviceID = UUID(uuidString: "B775941B-70CE-49A6-A1D5-59AB81B372C1")!

private let viewerProperty = CMIOExtensionProperty(rawValue: "4cc_cuvw_glob_0000")

private func hostTime() -> Int64 {
    CMClockGetTime(CMClockGetHostTimeClock()).convertScale(1_000_000_000, method: .roundTowardZero).value
}

private func isCueHelper(_ pid: pid_t) -> Bool {
    guard let cmio = Bundle.main.object(forInfoDictionaryKey: "CMIOExtension") as? [String: String],
          let service = cmio["CMIOExtensionMachServiceName"],
          let team = service.split(separator: ".").first,
          team.count == 10, team.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) })
    else { return false }
    var code: SecCode?
    var requirement: SecRequirement?
    let query = [kSecGuestAttributePid as String: NSNumber(value: pid)] as CFDictionary
    let expression = "anchor apple generic and identifier \"com.cue.overlay.eye-helper\" and certificate leaf[subject.OU] = \"\(team)\""
    return SecCodeCopyGuestWithAttributes(nil, query, [], &code) == errSecSuccess &&
        SecRequirementCreateWithString(expression as CFString, [], &requirement) == errSecSuccess &&
        SecCodeCheckValidity(code!, [], requirement) == errSecSuccess
}

private final class Stream: NSObject, CMIOExtensionStreamSource {
    unowned let camera: Camera
    let isSink: Bool
    var stream: CMIOExtensionStream!
    var candidate: CMIOExtensionClient?

    init(camera: Camera, isSink: Bool) {
        self.camera = camera
        self.isSink = isSink
        super.init()
        let id = isSink ? "430B7055-CDE0-4DED-8910-555C5984301C" : "92E1F198-531C-4F48-A2AB-BF0F941A0192"
        stream = CMIOExtensionStream(localizedName: isSink ? "cue Frame Input" : "cue Camera",
            streamID: UUID(uuidString: id)!, direction: isSink ? .sink : .source,
            clockType: .hostTime, source: self)
    }

    var formats: [CMIOExtensionStreamFormat] { [camera.format] }
    var availableProperties: Set<CMIOExtensionProperty> {
        var properties: Set<CMIOExtensionProperty> = [.streamActiveFormatIndex, .streamFrameDuration]
        if isSink { properties.insert(.streamSinkBufferQueueSize) }
        return properties
    }

    func streamProperties(forProperties properties: Set<CMIOExtensionProperty>) throws -> CMIOExtensionStreamProperties {
        let result = CMIOExtensionStreamProperties(dictionary: [:])
        if properties.contains(.streamActiveFormatIndex) { result.activeFormatIndex = 0 }
        if properties.contains(.streamFrameDuration) { result.frameDuration = duration }
        if isSink && properties.contains(.streamSinkBufferQueueSize) { result.sinkBufferQueueSize = 1 }
        return result
    }

    func setStreamProperties(_ properties: CMIOExtensionStreamProperties) throws {
        if let index = properties.activeFormatIndex, index != 0 { throw CameraError.unsupported }
        if let requested = properties.frameDuration, requested != duration { throw CameraError.unsupported }
    }

    func authorizedToStartStream(for client: CMIOExtensionClient) -> Bool {
        guard isSink else { return true }
        guard camera.writer == nil, isCueHelper(client.pid) else { return false }
        candidate = client
        return true
    }

    func startStream() throws {
        if isSink {
            guard camera.writer == nil, let candidate else { throw CameraError.unsupported }
            self.candidate = nil
            camera.writer = candidate
            camera.updateTimer()
        } else {
            camera.changeReaders(by: 1)
        }
    }

    func stopStream() throws {
        if isSink {
            candidate = nil
            camera.detachWriter()
        } else {
            camera.changeReaders(by: -1)
        }
    }
}

private enum CameraError: Error { case unsupported, allocation }

private final class Camera: NSObject, CMIOExtensionDeviceSource {
    let queue: DispatchQueue
    let videoDescription: CMVideoFormatDescription
    let format: CMIOExtensionStreamFormat
    let card: CVPixelBuffer
    var device: CMIOExtensionDevice!
    var source: Stream!
    var sink: Stream!
    var writer: CMIOExtensionClient?
    private var readers = 0
    private var viewerSince: Int64 = 0
    var lastOutput: Int64 = 0
    private var lastLive: Int64 = 0
    private var timer: DispatchSourceTimer?
    private var pending = false
    private var generation = 0

    init(queue: DispatchQueue) throws {
        self.queue = queue
        var result: CMVideoFormatDescription?
        guard CMVideoFormatDescriptionCreate(allocator: nil, codecType: kCVPixelFormatType_32BGRA,
            width: Int32(width), height: Int32(height), extensions: nil,
            formatDescriptionOut: &result) == noErr, let result else { throw CameraError.allocation }
        videoDescription = result
        format = CMIOExtensionStreamFormat(formatDescription: result, maxFrameDuration: duration,
            minFrameDuration: duration, validFrameDurations: nil)
        card = try Self.makeCard()
        super.init()
        device = CMIOExtensionDevice(localizedName: "cue Camera", deviceID: deviceID,
            legacyDeviceID: deviceID.uuidString, source: self)
        // Add the capture stream first so it is the default input stream.
        source = Stream(camera: self, isSink: false)
        sink = Stream(camera: self, isSink: true)
        try device.addStream(source.stream)
        try device.addStream(sink.stream)
    }

    private var viewerState: CMIOExtensionPropertyState<AnyObject> {
        CMIOExtensionPropertyState(value: (readers > 0 ? "attached" : "waiting") as NSString, attributes: .readOnlyPropertyAttribute)
    }

    var availableProperties: Set<CMIOExtensionProperty> { [.deviceTransportType, viewerProperty] }
    func deviceProperties(forProperties properties: Set<CMIOExtensionProperty>) throws -> CMIOExtensionDeviceProperties {
        let result = CMIOExtensionDeviceProperties(dictionary: [:])
        if properties.contains(.deviceTransportType) { result.transportType = 0x76697274 } // 'virt'
        if properties.contains(viewerProperty) {
            result.setPropertyState(viewerState, forProperty: viewerProperty)
        }
        return result
    }
    func setDeviceProperties(_ properties: CMIOExtensionDeviceProperties) throws {}

    func changeReaders(by delta: Int) {
        let hadReaders = readers > 0
        readers = max(0, readers + delta)
        guard hadReaders != (readers > 0) else { return }
        if readers == 0 {
            lastOutput = 0
            lastLive = 0
        } else {
            viewerSince = hostTime()
        }
        device.notifyPropertiesChanged([viewerProperty: viewerState])
        updateTimer()
    }

    func detachWriter() {
        writer = nil
        generation += 1
        pending = false
        lastLive = 0
        updateTimer()
    }

    func updateTimer() {
        if readers == 0 {
            timer?.cancel()
            timer = nil
        } else {
            let interval: DispatchTimeInterval = writer == nil ? .nanoseconds(Int(cadence)) : .milliseconds(2)
            if let timer {
                timer.schedule(deadline: .now(), repeating: interval, leeway: .milliseconds(1))
            } else {
                let timer = DispatchSource.makeTimerSource(queue: queue)
                timer.schedule(deadline: .now(), repeating: interval, leeway: .milliseconds(1))
                timer.setEventHandler { [weak self] in self?.tick() }
                self.timer = timer
                timer.resume()
            }
        }
    }

    private func tick() {
        if let writer, !pending { consume(from: writer) }
        let now = hostTime()
        guard readers > 0, now - lastLive >= stale,
              now - lastOutput >= cadence - 1_000_000 else { return }
        var timing = CMSampleTimingInfo(duration: duration,
            presentationTimeStamp: CMTime(value: now, timescale: 1_000_000_000), decodeTimeStamp: .invalid)
        var sample: CMSampleBuffer?
        if CMSampleBufferCreateReadyWithImageBuffer(allocator: nil, imageBuffer: card,
            formatDescription: videoDescription, sampleTiming: &timing, sampleBufferOut: &sample) == noErr,
           let sample {
            source.stream.send(sample, discontinuity: [], hostTimeInNanoseconds: UInt64(now))
            lastOutput = now
        }
    }

    private func consume(from client: CMIOExtensionClient) {
        pending = true
        let epoch = generation
        sink.stream.consumeSampleBuffer(from: client) { [weak self] sample, sequence, flags, more, error in
            guard let self else { return }
            self.queue.async {
                guard epoch == self.generation else { return }
                self.pending = false
                if let sample {
                    let now = hostTime()
                    let time = sample.presentationTimeStamp
                    let pts = time.convertScale(1_000_000_000, method: .roundTowardZero).value
                    if self.readers > 0, time.isNumeric, pts >= self.viewerSince,
                       pts > self.lastOutput, pts <= now, now - pts < stale,
                       let image = sample.imageBuffer, CVPixelBufferGetWidth(image) == width,
                       CVPixelBufferGetHeight(image) == height,
                       CVPixelBufferGetPixelFormatType(image) == kCVPixelFormatType_32BGRA {
                        self.lastLive = pts
                        self.source.stream.send(sample, discontinuity: flags, hostTimeInNanoseconds: UInt64(pts))
                        self.lastOutput = pts
                    }
                    self.sink.stream.notifyScheduledOutputChanged(
                        CMIOExtensionScheduledOutput(sequenceNumber: sequence, hostTimeInNanoseconds: UInt64(now)))
                }
                if self.readers > 0, more, error == nil { self.consume(from: client) }
            }
        }
    }

    private static func makeCard() throws -> CVPixelBuffer {
        var buffer: CVPixelBuffer?
        let attrs = [kCVPixelBufferIOSurfacePropertiesKey: [:]] as CFDictionary
        guard CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, attrs, &buffer) == kCVReturnSuccess,
              let buffer, CVPixelBufferLockBaseAddress(buffer, []) == kCVReturnSuccess else {
            throw CameraError.allocation
        }
        defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
        let bitmap = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue
        guard let context = CGContext(data: CVPixelBufferGetBaseAddress(buffer), width: width, height: height,
            bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(buffer),
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: bitmap) else { throw CameraError.allocation }
        context.setFillColor(gray: 0.10, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let label = NSAttributedString(string: "cue is not running", attributes: [
            NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName("Helvetica" as CFString, 40, nil),
            NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 1, alpha: 1)
        ])
        let line = CTLineCreateWithAttributedString(label)
        let bounds = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
        context.textPosition = CGPoint(x: CGFloat(width) / 2 - bounds.midX, y: CGFloat(height) / 2 - bounds.midY)
        CTLineDraw(line, context)
        return buffer
    }
}

private final class Provider: NSObject, CMIOExtensionProviderSource {
    let camera: Camera
    var provider: CMIOExtensionProvider!

    override init() {
        let queue = DispatchQueue(label: "com.cue.overlay.camera", qos: .userInteractive)
        do { camera = try Camera(queue: queue) }
        catch { fatalError("Could not allocate camera stream") }
        super.init()
        provider = CMIOExtensionProvider(source: self, clientQueue: queue)
        do { try provider.addDevice(camera.device) }
        catch { fatalError("Could not register camera device") }
    }

    func connect(to client: CMIOExtensionClient) throws {}
    func disconnect(from client: CMIOExtensionClient) {
        if camera.writer?.clientID == client.clientID { camera.detachWriter() }
        if camera.sink.candidate?.clientID == client.clientID { camera.sink.candidate = nil }
    }
    var availableProperties: Set<CMIOExtensionProperty> { [.providerManufacturer] }
    func providerProperties(forProperties properties: Set<CMIOExtensionProperty>) throws -> CMIOExtensionProviderProperties {
        let result = CMIOExtensionProviderProperties(dictionary: [:])
        if properties.contains(.providerManufacturer) { result.manufacturer = "cue" }
        return result
    }
    func setProviderProperties(_ properties: CMIOExtensionProviderProperties) throws {}
}

private let service = Provider()
CMIOExtensionProvider.startService(provider: service.provider)
dispatchMain()
