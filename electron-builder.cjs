/* electron-builder configuration.
 *
 * Moved out of package.json so signing can be chosen by the environment rather
 * than hardcoded — the same shape NitroAI uses.
 *
 *   • Signed + notarized — set MAC_SIGN=1 with a "Developer ID Application"
 *     identity reachable in the keychain (or CSC_LINK in CI), plus
 *     APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID. electron-builder
 *     signs with the hardened runtime, notarizes, and staples. The app then
 *     opens on the first double-click with no warning at all.
 *
 *   • Ad-hoc fallback (no cert) — identity:null, so a fork or a secret-less CI
 *     run still produces a valid (not "damaged") build. It is NOT distributable:
 *     macOS refuses it after a download, and since macOS 15 the old
 *     right-click → Open escape hatch is gone.
 */

// Gated on an explicit flag rather than on CSC_LINK: a bare .p12 carries only
// the leaf certificate, and signing with an incomplete chain fails in a way
// that looks like a wrong password.
const hasCert = process.env.MAC_SIGN === "1";
const canNotarize =
  hasCert &&
  !!process.env.APPLE_ID &&
  !!process.env.APPLE_APP_SPECIFIC_PASSWORD &&
  !!process.env.APPLE_TEAM_ID;

// Windows: Azure Artifact Signing (scripts/win-azure-sign.js), ONLY when all six AZURE_* variables
// are set. Without them the config is the unsigned one that every cue release so far used.
const azureSign = require("./scripts/win-azure-sign.js");
const windowsSigning = azureSign.azureSigningConfigured()
  ? { signtoolOptions: { sign: azureSign, signingHashAlgorithms: ["sha256"] } }
  : {};

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: "com.cue.overlay",
  productName: "cue",
  asar: false,
  // The update feed (publik-updater.cjs, docs/updates.md). electron-builder writes it into the app
  // (resources/app-update.yml) and never uploads anything to a "generic" provider, so a build with
  // GH_TOKEN set still cannot publish over a release asset. The signed feed files themselves come from
  // scripts/publik-update-feed.cjs (.github/workflows/update-feed.yml).
  publish: { provider: "generic", url: "https://publikhq.com/api/updates/cue/" },
  artifactName: "${productName}-${version}-${os}-${arch}.${ext}",
  // An allowlist, so anything new has to be added here or it simply is not in
  // the shipped app — and the only symptom is a require() that throws at
  // launch, in a build that ran fine from source.
  files: ["main.js", "preload.js", "publik-updater.cjs", "publik-update-verify.cjs", "src/**/*", "renderer/**/*", "vendor/**/*"],
  directories: { buildResources: "build-resources" },
  afterPack: async (context) => {
    require("./scripts/package-eye-contact")(context);
    await require("./scripts/after-pack")(context);
  },
  mac: {
    // ONE universal app (arm64 + x86_64) since blind test r2: cue-<version>-mac-universal.zip runs on
    // every Mac, so a user cannot pick the wrong file. electron-builder packs an x64 and an arm64 app
    // and @electron/universal merges them (lipo for each Mach-O file that differs; every other file
    // must be identical, so scripts/after-pack.js writes an arch-neutral runtime.json). With
    // CUE_BUNDLE_WHISPER=1, after-pack.js puts the matching whisper-server slice into each app and
    // checks the merged one. `npm run dist:mac` still passes --x64 --arm64 for two single-arch zips.
    target: [{ target: "zip", arch: ["universal"] }],
    category: "public.app-category.productivity",
    // cue's own icon (scripts/make-app-icon.py). Without it the app showed Electron's default atom icon.
    icon: "build-resources/icon.icns",
    // With a real cert, let electron-builder discover it and apply the hardened
    // runtime (notarization is refused without it). Without one, identity:null
    // makes it skip signing rather than fail.
    identity: hasCert ? undefined : null,
    hardenedRuntime: hasCert,
    gatekeeperAssess: false,
    entitlements: "build-resources/entitlements.mac.plist",
    entitlementsInherit: "build-resources/entitlements.mac.plist",
    // electron-builder 26 wants a boolean; the credentials come from
    // APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID in the env.
    notarize: canNotarize,
    extendInfo: {
      LSUIElement: true,
      NSMicrophoneUsageDescription:
        "cue transcribes your microphone so it can help you in conversations.",
      NSCameraUsageDescription: "cue uses your selected camera when you enable the Eye contact video effect.",
      NSAudioCaptureUsageDescription:
        "cue captures system audio to transcribe the other participant in a call.",
    },
  },
  win: {
    target: [{ target: "nsis", arch: ["x64"] }],
    artifactName: "${productName}-win-${arch}.${ext}",
    // cue.exe, the installer and the shortcuts (16 to 256 px; electron-builder needs the 256 px image).
    icon: "build-resources/icon.ico",
    // electron-builder calls the sign hook for cue.exe, the uninstaller and cue-win-x64.exe; one
    // SHA-256 signature each (Azure Artifact Signing does not make SHA-1 signatures).
    ...windowsSigning,
  },
  // A per-user install with a visible directory step: cue is a personal overlay,
  // not a machine-wide service, so it should never need an elevation prompt.
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    shortcutName: "cue",
  },
  // AppImage plus a .deb (blind test r2 #2: Ubuntu 24.04 and other new systems have no libfuse2, so the
  // AppImage does not start there; the .deb needs no FUSE). The .deb names the arch the Debian way:
  // cue-<version>-linux-amd64.deb and cue-<version>-linux-arm64.deb.
  linux: {
    target: [
      { target: "AppImage", arch: ["x64", "arm64"] },
      { target: "deb", arch: ["x64", "arm64"] },
    ],
    category: "Utility",
    // The AppImage and the .deb take one PNG for each size from this folder.
    icon: "build-resources/icons",
    // "Report a Bug" in the menu of the app's icon (src/report.js). The full path: another program is called
    // "cue" too. It works for the .deb; the AppImage has no fixed place.
    desktop: {
      entry: { Actions: "ReportABug;" },
      desktopActions: { ReportABug: { Name: "Report a Bug", Exec: "/opt/cue/cue --report-a-bug" } },
    },
    // The icon of cue's windows in the panel (src/window-icon.js): Electron sets none on Linux.
    extraResources: [{ from: "build-resources/icons/128x128.png", to: "cue-icon.png" }],
    maintainer: "Blueturboguy07 <114044325+Blueturboguy07@users.noreply.github.com>",
    synopsis: "AI copilot over your screen for meetings",
  },
};
