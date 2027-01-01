(() => {
  const byId = (id) => document.getElementById(id);
  const enabled = byId('eye-contact-enabled');
  const camera = byId('eye-contact-camera');
  const display = byId('eye-contact-display');
  const narrow = byId('eye-contact-narrow');
  const status = byId('eye-contact-status');
  const cameraSetup = byId('cue-camera-settings');
  const cameraStatus = byId('cue-camera-status');
  const cameraAction = byId('cue-camera-action');
  const advice = byId('eye-contact-advice');
  const suggestion = byId('eye-contact-suggestion');
  const move = byId('eye-contact-move');
  const messages = byId('messages');

  const phaseText = {
    off: 'Eye contact is off.',
    starting: 'Starting eye contact.',
    waiting: 'Ready. Choose cue Camera in your call app.',
    viewer_unknown: 'Update cue Camera to use Eye contact in a call.',
    running: 'Eye contact is running.',
    paused: 'Eye contact is paused.',
    unavailable: 'Eye contact is unavailable on this computer.',
    'preview-stopped': 'The Eye contact preview stopped. Switch Eye contact off and on to reopen it.',
    'camera-error': 'Eye contact could not use the camera. Check its connection and camera permission, then switch eye contact off and on.'
  };

  function setText(element, text) {
    if (element.textContent !== text) element.textContent = text;
  }

  function setOptions(element, options, selected) {
    const sameOptions = element.options.length === options.length && options.every(([value, text], i) =>
      element.options[i].value === value && element.options[i].text === text);
    if (!sameOptions) element.replaceChildren(...options.map(([value, text]) => new Option(text, value)));
    element.value = selected;
    if (element.selectedIndex < 0) element.selectedIndex = 0;
  }

  const cameraText = {
    checking: 'Checking cue Camera.',
    available: 'Use cue Camera in your call app.',
    installing: 'Installing cue Camera.',
    removing: 'Removing cue Camera.',
    installed: 'cue Camera is installed.',
    needsApproval: 'Approve cue Camera in System Settings.',
    needsRestart: 'Restart your computer to finish.',
    update: 'An update for cue Camera is available.',
    moveToApplications: 'Move cue to Applications to manage cue Camera.',
    windowsPermission: 'Check camera access in Windows Settings.',
    failed: 'Could not set up cue Camera.'
  };

  function renderCamera(view) {
    cameraSetup.classList.toggle('hidden', !view);
    if (!view) return;
    setText(cameraStatus, cameraText[view.state]);
    const install = !view.installed || view.state === 'update';
    cameraAction.dataset.install = String(install);
    setText(cameraAction, view.state === 'update' ? 'Update cue Camera' :
      install ? 'Install cue Camera' : 'Remove cue Camera');
    cameraAction.disabled = view.busy || !['available', 'installed', 'update', 'failed', 'needsApproval', 'windowsPermission'].includes(view.state);
  }

  function render(view) {
    if (!view) return;
    renderCamera(view.cueCamera);
    const settings = view.settings;
    enabled.checked = settings.enabled;
    const activeCamera = view.cameras.find(({ id }) => id === view.camera);
    const isSelected = view.cameras.some(({ id }) => id === settings.camera);
    setOptions(camera, [
      ['', !isSelected && activeCamera ? `Default camera (${activeCamera.name})` : 'Default camera'],
      ...view.cameras.map(({ id, name }) => [id, name])
    ], settings.camera);
    camera.disabled = !view.cameras.length;
    setOptions(display, [
      ['', 'Automatic'], ...view.displays.map(({ id, label }) => [String(id), label])
    ], settings.display === null ? '' : String(settings.display));
    narrow.checked = settings.narrow;
    messages.classList.toggle('eye-contact-narrow', settings.enabled && settings.narrow);

    let text = view.advice || phaseText[view.phase];
    if (view.phase === 'crashed') {
      text = view.retrying ? 'Eye contact stopped. Cue is trying to restart it.' :
        'Eye contact stopped. Switch it off and on to try again.';
    }
    if (settings.enabled && view.virtual === 'unavailable') {
      text += ' The cue Camera virtual camera is not available yet.';
      if (view.phase === 'running' || view.phase === 'paused') text += ' The preview is open.';
    }
    if (view.virtual === 'available' && (view.phase === 'running' || view.phase === 'paused')) {
      text += ' Select cue Camera in your video call.';
    }
    setText(status, text);

    const notice = view.advice || (['crashed', 'preview-stopped'].includes(view.phase) ? text : '');
    setText(advice, notice);
    byId('eye-contact-notice').classList.toggle('hidden', !notice && !view.suggestMove);
    suggestion.classList.toggle('hidden', !view.suggestMove);
  }

  function save(patch) {
    window.cue.eyeContactSet(patch).then(render).catch(() => setText(status, 'Could not update eye contact settings.'));
  }

  cameraAction.addEventListener('click', () => window.cue.cueCameraChange(cameraAction.dataset.install === 'true')
    .then(render).catch(() => setText(cameraStatus, cameraText.failed)));
  enabled.addEventListener('change', () => save({ enabled: enabled.checked }));
  camera.addEventListener('change', () => save({ camera: camera.value }));
  display.addEventListener('change', () => save({ display: display.value ? Number(display.value) : null }));
  narrow.addEventListener('change', () => save({ narrow: narrow.checked }));
  move.addEventListener('click', () => window.cue.eyeContactMove().then(render).catch(() => {}));
  window.cue.on('eye-contact:state', render);
  const refresh = () => window.cue.eyeContactGet().then(render).catch(() => {});
  refresh();
  document.querySelector('[data-tab="eye-contact"]').addEventListener('click', refresh);

  let wasReading = false;
  let wasSettingsOpen = false;
  function syncReading() {
    const settingsOpen = !byId('settings-scrim').classList.contains('hidden');
    if (settingsOpen && !wasSettingsOpen) refresh();
    wasSettingsOpen = settingsOpen;
    byId('eye-contact-notice').setAttribute('aria-hidden', String(settingsOpen));
    const reading = !document.hidden && !byId('panel-wrap').classList.contains('collapsed') && !settingsOpen &&
      [...messages.querySelectorAll('.ai-text:not(.is-example)')].some((answer) => answer.textContent.trim());
    if (reading === wasReading) return;
    wasReading = reading;
    window.cue.eyeContactReading(reading);
  }
  const observer = new MutationObserver(syncReading);
  observer.observe(messages, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['class'] });
  for (const id of ['panel-wrap', 'settings-scrim']) observer.observe(byId(id), { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('visibilitychange', syncReading);
  window.addEventListener('focus', () => {
    if (wasSettingsOpen) refresh();
  });
})();
