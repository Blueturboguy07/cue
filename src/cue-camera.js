'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const windowsCameraVersion = require('./windows-camera-version');

const run = promisify(execFile);
const extension = 'com.cue.overlay.camera.systemextension';
const readWindowsSupport = `
  $support = Get-ItemProperty -LiteralPath 'HKLM:\\Software\\Publik\\cue Camera' -ErrorAction SilentlyContinue
  $version = if ($support.SupportVersion) { $support.SupportVersion } else { '1.0.0' }
  $older = $support.OwnerSid -and ([version]$version -lt [version]'${windowsCameraVersion}')
`;

class CueCamera {
  constructor({ app, supported, windowsEnabled, saveWindowsEnabled, publish, stop, resume }) {
    Object.assign(this, { app, windowsEnabled, saveWindowsEnabled, publish, stop, resume });
    if (!supported || !app.isPackaged) return;
    const resources = process.resourcesPath;
    if (process.platform === 'darwin') {
      this.addonPath = path.join(resources, 'cue-camera-activation.node');
      const contents = path.dirname(resources);
      this.available = [
        this.addonPath, path.join(contents, 'embedded.provisionprofile'),
        path.join(contents, 'Library', 'SystemExtensions', extension)
      ].every((file) => fs.existsSync(file));
    } else if (process.platform === 'win32') {
      this.register = path.join(resources, 'cue-camera', 'cue-camera-register.exe');
      this.msi = path.join(resources, 'cue-camera', 'cue-camera-support-x64.msi');
      this.available = [this.register, this.msi].every((file) => fs.existsSync(file));
    }
    this.state = 'checking';
    this.installed = false;
  }

  get view() {
    if (!this.available) return null;
    return { state: this.state, installed: this.installed, busy: !!this.operation };
  }

  get virtualEnabled() {
    return !this.app.isPackaged || (this.available && this.cameraReady === true && !this.removing);
  }

  report(state) {
    this.state = state;
    this.publish();
  }

  native() {
    return this.addon ||= require(this.addonPath);
  }

  requestMac(action) {
    return new Promise((resolve, reject) => {
      this.native().request(action, ({ state, code }) => {
        if (state === 'needsApproval' && action !== null) this.report(state);
        else if (state === 'failed') reject(new Error(`macOS extension error ${code}`));
        else resolve(state);
      });
    });
  }

  refresh({ replace = false } = {}) {
    if (!this.available || this.operation || this.query || this.state === 'needsRestart') return;
    clearTimeout(this.refreshTimer);
    const query = this.register ? this.statusWindows() : this.requestMac(null).then((state) => {
      const installed = state === 'installed' || state === 'update';
      return { state, installed, ready: installed && this.native().ready() };
    });
    this.query = query.then(({ state, installed, ready }) => {
      if (this.operation) return;
      const wasVirtual = this.virtualEnabled;
      this.installed = installed;
      this.cameraReady = ready;
      if (state !== 'available' || this.state !== 'failed') this.report(state);
      if (wasVirtual !== this.virtualEnabled) this.resume();
      if (!this.register && (state === 'needsApproval' || (installed && !ready))) {
        this.refreshTimer = setTimeout(() => this.refresh(), 1500);
        this.refreshTimer.unref();
      }
      return state;
    }).catch(() => {
      if (!this.operation && this.state === 'checking') this.report('failed');
    });
    this.query.then((state) => {
      this.query = null;
      // Only macOS updates an already enabled older extension automatically.
      if (replace && state === 'update' && !this.register && this.app.isInApplicationsFolder()) this.change(true);
    });
  }

  // Settles with the first answer about the camera, or after 5 seconds without one.
  known() {
    let timer;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, 5000); });
    return Promise.race([this.query, limit]).finally(() => clearTimeout(timer));
  }

  change(install) {
    if (!this.available || this.operation || !['available', 'installed', 'update', 'failed', 'needsApproval', 'windowsPermission'].includes(this.state)) return;
    if (install === this.installed && !(install && this.state === 'update')) return;
    clearTimeout(this.refreshTimer);
    this.removing = !install;
    this.operation = this.perform(install);
    this.report(install ? 'installing' : 'removing');
  }

  async perform(install) {
    let result;
    let preview = false;
    try {
      await this.query;
      if (!this.register && !this.app.isInApplicationsFolder()) {
        result = 'moveToApplications';
        return;
      }
      if (!install) {
        await this.stop();
        this.resume();
        preview = true;
      }
      result = this.register ? await this.requestWindows(install) : await this.requestMac(install);
      if (result === 'completed') {
        this.installed = install;
        this.cameraReady = install && (!!this.register || this.native().ready());
        result = install ? 'installed' : 'available';
      } else if (!install && result === 'needsRestart') {
        this.cameraReady = false;
      }
    } catch {
      result = 'failed';
    } finally {
      this.removing = false;
      this.operation = null;
      this.report(result);
      if (this.virtualEnabled && (preview || result === 'installed')) this.resume();
      if (!this.register && result === 'installed' && !this.cameraReady) this.refresh();
    }
  }

  async windowsSid() {
    const { stdout } = await run(this.register, ['sid'], { windowsHide: true });
    const sid = stdout.trim();
    if (!/^S-1-(?:\d+-)*\d+$/.test(sid)) throw new Error('Invalid Windows user SID');
    return sid;
  }

  runPowerShell(script, env) {
    return run(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
        windowsHide: true, env: { ...process.env, ...env }
      });
  }

  async statusWindows() {
    const { stdout } = await this.runPowerShell(`
      ${readWindowsSupport}
      if ($support.OwnerSid -ne $env:CUE_CAMERA_SID) {
        @{ owned = $false } | ConvertTo-Json -Compress
        exit
      }
      $registered = $null
      try {
        $registered = [bool](Get-PnpDevice -PresentOnly -ErrorAction Stop |
          Where-Object { $_.Class -in 'Camera', 'Image' -and $_.FriendlyName -match '^cue Camera\\b' } | Select-Object -First 1)
      } catch {}
      @{ owned = $true; older = [bool]$older; registered = $registered } | ConvertTo-Json -Compress
    `, { CUE_CAMERA_SID: await this.windowsSid() });
    const { owned, older, registered } = JSON.parse(stdout);
    const installed = owned && (registered ?? this.windowsEnabled());
    return { state: owned && older ? 'update' : installed ? 'installed' : 'available', installed, ready: installed };
  }

  async requestWindows(install) {
    if (install) {
      const sid = await this.windowsSid();
      // Validate the support MSI's publisher before presenting elevation.
      const script = `
        $ErrorActionPreference = 'Stop'
        ${readWindowsSupport}
        if ($support.OwnerSid -and $support.OwnerSid -ne $env:CUE_CAMERA_SID) {
          throw 'Camera support is installed for another user'
        }
        if ($support.OwnerSid -and !$older) { exit 0 }
        $lockedMsi = [IO.File]::Open($env:CUE_CAMERA_MSI, 'Open', 'Read', 'Read')
        try {
          $msi = Get-AuthenticodeSignature -LiteralPath $env:CUE_CAMERA_MSI
          $cue = Get-AuthenticodeSignature -LiteralPath $env:CUE_CAMERA_APP
          if ($msi.Status -ne 'Valid' -or $cue.Status -ne 'Valid' -or
              $msi.SignerCertificate.Subject -ne $cue.SignerCertificate.Subject) { throw 'Invalid camera installer signature' }
          $args = '/i "{0}" CUEUSERSID={1} /passive /norestart' -f $env:CUE_CAMERA_MSI, $env:CUE_CAMERA_SID
          $setup = Start-Process -FilePath "$env:SystemRoot\\System32\\msiexec.exe" -ArgumentList $args -Verb RunAs -PassThru -Wait
          exit $setup.ExitCode
        } finally {
          $lockedMsi.Dispose()
        }
      `;
      try {
        await this.runPowerShell(script, {
          CUE_CAMERA_MSI: this.msi, CUE_CAMERA_SID: sid, CUE_CAMERA_APP: process.execPath
        });
      } catch (error) {
        if ([1641, 3010].includes(error.code)) return 'needsRestart';
        throw error;
      }
    }
    try {
      await run(this.register, [install ? 'enable' : 'remove'], { windowsHide: true });
    } catch (error) {
      if (install && /0x80070005/i.test(error.stderr || '')) return 'windowsPermission';
      throw error;
    }
    this.saveWindowsEnabled(install);
    return 'completed';
  }
}

module.exports = { CueCamera };
