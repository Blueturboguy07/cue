# cue Camera

cue Camera accepts the local eye-contact helper's 1280 × 720 RGBA8 output. The native camera advertises 30 fps. Camera access and selection in Zoom, Google Meet and Teams are controlled by the OS and the calling app.

## Helper API

Add `cue-camera-sink = { path = "../camera-sink" }` to the helper crate's macOS and Windows dependencies. The crate is independent of capture, eye correction and Electron.

```rust
use cue_camera_sink::{host_time_ns, status, CameraSink};

let mut camera = CameraSink::open()?;
// Record this at capture, or convert the capture API's timestamp to this clock.
let capture_ns = host_time_ns();
let submitted = camera.send(rgba, capture_ns)?;
camera.close();
```

Open once per virtual output session, before capturing frames. Supply tightly packed RGBA8, top row first, at the negotiated dimensions. If the capture device supplies a different size, resize upstream before submission. Use the original capture timestamp, converted to the OS monotonic host clock in nanoseconds. On macOS this is the CoreMedia host-time clock. On Windows this is QueryPerformanceCounter, converted to Media Foundation's 100 ns resolution at delivery. A process-relative elapsed time or wall-clock timestamp is unsuitable.

`send` returns `Ok(false)` on backpressure, when Windows has no Frame Server reader yet, or if the frame has expired. Continue with the next capture. `Ok(true)` records submission and the system may still drop the frame. `close` or dropping the sink releases the writer. The macOS sink may require reopening after an extension replacement. Use `status()` for setup and the result of `open()` for writer availability.

| Status | macOS | Windows |
| --- | --- | --- |
| `NotInstalled` | Camera absent and the helper has no containing app with the extension embedded | The optional machine-wide support package is absent |
| `NeedsApproval` | Extension embedded but the camera has yet to appear, including after a denial or pending restart | The support package belongs to a different Windows user |
| `Ready` | The camera's CMIO UID is visible | The support package is configured for this user. Also check the result of current-user camera registration |

The macOS hardware queue and Windows shared mapping each hold at most one pending capture. The camera delivers a live capture once with its own time. Frames that miss their delivery window are discarded. A plain **cue is not running** card appears when no capture is available at start or when the newest capture timestamp expires after 150 ms. On clean macOS detach the extension switches immediately, subject to the camera cadence. On clean Windows close the slot is cleared, and the reader's 150 ms timeout bounds the transition. Card samples have fresh host timestamps. Neither transport opens a network connection or writes an image file. OS virtual memory management remains outside the application's control.

## macOS 13+

### Build and package

CI builds the extension and its Electron N-API addon for Apple silicon and Intel, using team
`R5R3ZS54LV`. Run the same staging and packaging commands from the repo on macOS with Swift,
the Xcode command-line tools, Node.js, and both Rust targets available.

```sh
npm ci
rustup target add aarch64-apple-darwin x86_64-apple-darwin
node scripts/stage-eye-contact.js --camera
CUE_EYE_CAMERA=1 CUE_BUNDLE_WHISPER=1 PUBLIK_UPDATES=0 npx electron-builder --mac dir --universal
```

The unsigned build contains these camera files.

```text
cue.app/Contents/
  Library/SystemExtensions/com.cue.overlay.camera.systemextension/
    Contents/Info.plist
    Contents/MacOS/com.cue.overlay.camera
  Resources/cue-camera-activation.node
  Resources/eye-contact/cue-eye
  Resources/eye-contact/libonnxruntime.dylib
```

Increase the extension's `CFBundleVersion` in [Info.plist](../../native/eye-contact/mac/Info.plist)
when shipping an extension change. On launch from Applications after an update, cue requests
replacement only when macOS reports an installed and enabled extension with a lower build number.

### Release Mac setup

1. In Apple Developer **Certificates, Identifiers & Profiles**, register or edit the explicit macOS
   App ID `com.cue.overlay` for team `R5R3ZS54LV`. Enable **System Extension**.
2. Under **Profiles**, create a **macOS Developer ID** distribution profile for that App ID. Select
   the exact **Developer ID Application: Mann Bellani (R5R3ZS54LV)** certificate used by the release
   Mac. Download the profile. [Apple provisioning profiles](https://developer.apple.com/documentation/technotes/tn3125-inside-code-signing-provisioning-profiles)
3. Put the file at `~/Library/Application Support/cue-release/cue-camera.provisionprofile` on the
   release Mac, or give its absolute path in `CUE_CAMERA_PROFILE`. Renew the file when it expires,
   and regenerate it when the certificate or capability changes.

The release script validates the Apple-signed profile, team, App ID, expiration, System Extension
entitlement and certificate. With a valid profile it signs the camera extension with App Sandbox
and the team-qualified App Group, signs the activation addon, and embeds the profile in
`Contents/embedded.provisionprofile`. The host alone receives the System Extension entitlement.
The camera extension's ID is `com.cue.overlay.camera`, its group is
`R5R3ZS54LV.com.cue.overlay.camera`, and `cue-eye` is signed as `com.cue.overlay.eye-helper` with
camera access. The team-qualified group needs no separate profile. If the release Mac has no
profile, the script ships Eye contact with its preview window and omits the extension and addon.

In the app in Applications, open **Settings > Eye contact > Install cue Camera**. Approve in
System Settings if asked, then select cue Camera in the call app. **Remove cue Camera** requests
deactivation. Follow any restart instruction. The activation addon exposes
`request(true | false | null, callback)`. The main process uses `true` to activate, `false` to
deactivate and `null` to query macOS. Eye contact switches from the preview when the approved
camera becomes visible to Core Media I/O. While a removal is pending, Eye contact uses the
preview. If macOS refuses the removal, Eye contact returns to the camera.

When updating Electron, record the official headers archive SHA-256 in
`scripts/stage-eye-contact.js` for the exact version in the lockfile.

For release acceptance, check activation, removal and replacement of an older build on macOS 13
and a current macOS, including Intel. Check the empty card and live output in a call.
[Apple camera extensions](https://developer.apple.com/documentation/coremediaio/creating-a-camera-extension-with-core-media-i-o)

## Windows 11 x64

The DLL exports an in-process COM class providing an `IMFActivate`, an `IMFMediaSourceEx` and an NV12 capture stream. The current user's registration uses `MFCreateVirtualCamera` with `SoftwareCameraSource`, `System` lifetime and `CurrentUser` access. Windows appends its virtual-camera label to **cue Camera**. Frame Server loads the DLL in session 0 as Local Service. [Microsoft virtual camera API](https://learn.microsoft.com/windows/win32/api/mfvirtualcamera/nf-mfvirtualcamera-mfcreatevirtualcamera), [Microsoft Frame Server security model](https://learn.microsoft.com/windows-hardware/drivers/stream/frame-server-custom-media-source), [Microsoft virtual camera sample](https://github.com/microsoft/Windows-Camera/tree/master/Samples/VirtualCamera).

When a capture client starts, Local Service creates the paging-file-backed global mapping. Creating a global mapping from the interactive session would require `SeCreateGlobalPrivilege`. The helper opens the existing mapping. The registration and the Frame Server source each derive its name from the OS-assigned camera device link. The source only reads a slot when Media Foundation supplies the device link at activation. A separate camera registration of the same class must get a separate link and slot. The mapping's protected DACL grants Local Service read access, the installed user's exact SID read/write access, and SYSTEM administrative access. There is a separate mutex for the single-slot copy and a writer handle that limits the account to one sender. Another ordinary user cannot open the pixels, even if they know the object name. The package supports a single interactive owner per Windows installation. [Microsoft kernel object namespaces](https://learn.microsoft.com/windows/win32/termserv/kernel-object-namespaces), [Microsoft CreateFileMapping](https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-createfilemappingw).

### Install and remove

The Azure-signed Windows release carries the signed registration CLI and an optional signed WiX
MSI. The MSI contains the signed Media Foundation DLL. Standard cue installation remains per-user.
An unsigned Windows build ships Eye contact with the preview window.

1. In Windows 11, open **Settings > Eye contact > Install cue Camera**. cue reads the current
   user's SID, verifies the MSI and starts Windows Installer with UAC if the support component
   is needed. Windows Installer sets up the DLL and COM registration in Program Files for that SID.
2. cue registers the device as the original user. If Windows Installer asks for a restart, restart
   Windows and click **Install cue Camera** again. Select cue Camera in your call app.
3. **Update cue Camera** appears when this user owns an older support MSI. Only the update button
   starts the upgrade and its UAC prompt. Increase the MSI version in `src/windows-camera-version.js`
   when the Windows camera support component changes.
4. **Remove cue Camera** removes the current user's camera registration. To remove the machine-wide
   component as well, uninstall **cue Camera Support** in **Windows Settings > Apps > Installed apps**.
   The MSI removes the COM registration, owner SID and DLL together.

### Windows 11 release verification

In PowerShell with Node.js, Rust, the Windows SDK and MSVC build tools, build the unsigned installer.

```powershell
npm ci
rustup target add x86_64-pc-windows-msvc
node scripts/stage-eye-contact.js
npm run dist:win
Get-ChildItem dist/win-unpacked/resources/eye-contact
```

To build the signed camera-enabled installer, use the six Azure signing settings from
[Windows signing](../updates.md#windows-signing).

```powershell
cargo install trusted-signing-cli --locked
dotnet tool install --global wix --version 4.0.6
$env:Path = (Join-Path $env:USERPROFILE '.dotnet/tools') + ';' + $env:Path
node scripts/stage-eye-contact.js --camera
$env:CUE_EYE_CAMERA = '1'
npm run dist:win
Get-ChildItem dist/win-unpacked/resources/cue-camera | Get-AuthenticodeSignature
```

Install on a Windows 11 test machine and check UAC cancellation, registration, removal, and the
camera privacy setting. Verify that Frame Server passes the same device link the owner received,
a second ordinary account cannot access its frames, and Zoom, Meet and Teams receive the live
and idle video. [Microsoft virtual camera removal](https://learn.microsoft.com/windows/win32/api/mfvirtualcamera/nf-mfvirtualcamera-imfvirtualcamera-remove)
