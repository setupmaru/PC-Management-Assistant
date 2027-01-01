const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

for (const ext of ['.ts', '.tsx']) {
  if (!require.extensions[ext]) {
    require.extensions[ext] = (mod, file) => {
      const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
          target: ts.ScriptTarget.ES2022,
        },
      }).outputText
      mod._compile(code, file)
    }
  }
}

const {
  parseIniSectionValue,
  readObsAudioConfig,
} = require('../src/main/broadcast/obs-config.ts')
const {
  createAudioBaseline,
  detectHeavyBackgroundApps,
  evaluateAudioDrift,
  evaluateBroadcastHealthCheck,
} = require('../src/main/broadcast/health-evaluator.ts')
const {
  computeJitterMs,
  isValidWindowsAudioDeviceId,
  normalizeRawAudioDevices,
} = require('../src/main/broadcast/audio-windows.ts')
const {
  amplitudeToDb,
  classifyMicLevel,
} = require('../src/renderer/utils/micLevelProbe.ts')

function loadTranspiled(file, mocks) {
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const mod = { exports: {} }
  vm.runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    process,
    console,
    setInterval,
    clearInterval,
    require: (name) => {
      if (name in mocks) return mocks[name]
      if (name.startsWith('.')) {
        const resolved = path.resolve(path.dirname(file), name)
        for (const candidate of [resolved, `${resolved}.ts`, `${resolved}.tsx`, `${resolved}.js`]) {
          if (fs.existsSync(candidate)) return require(candidate)
        }
      }
      return require(name)
    },
  })
  return mod.exports
}

const SAMPLE_DEVICES = [
  {
    id: '{0.0.0.00000000}.{11111111-1111-1111-1111-111111111111}',
    name: 'Focusrite Scarlett 2i2 Output',
    kind: 'playback',
    isDefault: true,
    isDefaultCommunication: true,
    sampleRateHz: 48000,
    channels: 2,
    state: 'active',
  },
  {
    id: '{0.0.0.00000000}.{22222222-2222-2222-2222-222222222222}',
    name: 'Monitor HDMI Audio',
    kind: 'playback',
    isDefault: false,
    isDefaultCommunication: false,
    sampleRateHz: 44100,
    channels: 2,
    state: 'active',
  },
  {
    id: '{0.0.1.00000000}.{33333333-3333-3333-3333-333333333333}',
    name: 'Shure MV7 Microphone',
    kind: 'recording',
    isDefault: true,
    isDefaultCommunication: true,
    sampleRateHz: 48000,
    channels: 1,
    state: 'active',
  },
  {
    id: '{0.0.1.00000000}.{44444444-4444-4444-4444-444444444444}',
    name: 'Webcam Built-in Mic',
    kind: 'recording',
    isDefault: false,
    isDefaultCommunication: false,
    sampleRateHz: 44100,
    channels: 1,
    state: 'active',
  },
]

test('OBS config parser reads active profile sample rate and running state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcma-obs-'))
  try {
    fs.writeFileSync(path.join(dir, 'global.ini'), '[Basic]\nProfile=LiveStream\nProfileDir=Live_Stream\n', 'utf8')
    fs.mkdirSync(path.join(dir, 'basic', 'profiles', 'Live_Stream'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'basic', 'profiles', 'Live_Stream', 'basic.ini'),
      '[Audio]\nSampleRate=44100\nChannelSetup=Stereo\n',
      'utf8',
    )

    assert.equal(parseIniSectionValue('[Audio]\nSampleRate=48000\n', 'Audio', 'SampleRate'), '48000')
    const config = readObsAudioConfig({ configDir: dir, processes: [{ name: 'obs64.exe' }] })
    assert.equal(config.detected, true)
    assert.equal(config.profileName, 'LiveStream')
    assert.equal(config.sampleRateHz, 44100)
    assert.equal(config.channelSetup, 'Stereo')
    assert.equal(config.running, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('audio drift evaluator detects default device switch, unplugging, and OBS sample rate mismatch', () => {
  const obs48 = { detected: true, configPath: 'basic.ini', profileName: 'Main', sampleRateHz: 48000, channelSetup: 'Stereo', running: true }
  const baseline = createAudioBaseline(SAMPLE_DEVICES, obs48, 1000)

  // Baseline matches -> zero drifts
  assert.deepEqual(evaluateAudioDrift(baseline, SAMPLE_DEVICES, obs48, 2000), [])

  // Simulate Windows Update switching default playback to HDMI (44.1kHz) and unplugging Shure MV7
  const driftedDevices = [
    { ...SAMPLE_DEVICES[0], isDefault: false },
    { ...SAMPLE_DEVICES[1], isDefault: true },
    { ...SAMPLE_DEVICES[2], isDefault: false, state: 'unplugged' },
    { ...SAMPLE_DEVICES[3], isDefault: true },
  ]
  const drifts = evaluateAudioDrift(baseline, driftedDevices, obs48, 3000)
  const kinds = drifts.map((d) => d.kind)
  assert.ok(kinds.includes('default_playback_changed'))
  assert.ok(kinds.includes('device_missing'))
  assert.ok(kinds.includes('sample_rate_mismatch'))

  const playbackDrift = drifts.find((d) => d.kind === 'default_playback_changed')
  assert.equal(playbackDrift.restorable, true)
  const micMissing = drifts.find((d) => d.kind === 'device_missing')
  assert.equal(micMissing.restorable, false)
})

test('pre-broadcast health check scores healthy setup at 100 and flags all 6 failure scenarios', () => {
  const obs48 = { detected: true, configPath: 'basic.ini', profileName: 'Main', sampleRateHz: 48000, channelSetup: 'Stereo', running: true }
  const baseline = createAudioBaseline(SAMPLE_DEVICES, obs48, 1000)

  const healthyReport = evaluateBroadcastHealthCheck({
    metrics: {
      cpu: { usage: 22, cores: 8, speed: 4.2 },
      gpu: { usage: 34, model: 'NVIDIA GeForce RTX 4070', vendor: 'NVIDIA', memoryTotalMb: 12288, memoryUsedMb: 3200, temperature: 58 },
      memory: { total: 32e9, used: 12e9, free: 20e9, usagePercent: 38 },
      disks: [],
      network: [],
      timestamp: 5000,
    },
    processes: [
      { pid: 100, name: 'obs64.exe', cpu: 28, mem: 4, memRss: 900 * 1024 * 1024 },
      { pid: 101, name: 'discord.exe', cpu: 15, mem: 2, memRss: 400 * 1024 * 1024 },
    ],
    networkSnapshot: null,
    uploadProbe: { target: '1.1.1.1', attempts: 6, successes: 6, lossPercent: 0, averageLatencyMs: 9.2, jitterMs: 1.4, samplesMs: [9, 10, 9, 8, 10, 9] },
    gpuEncoderLoadPercent: 18,
    audioDevices: SAMPLE_DEVICES,
    baseline,
    obsConfig: obs48,
    micLevel: { measuredAt: 5000, deviceLabel: 'Shure MV7', rmsDb: -22.5, peakDb: -9.0, status: 'ok', message: '정상' },
    now: 5000,
  })

  assert.equal(healthyReport.readyToStream, true)
  assert.equal(healthyReport.score, 100)
  assert.equal(healthyReport.overallStatus, 'pass')
  assert.equal(healthyReport.checks.length, 6)
  assert.equal(healthyReport.heavyBackgroundApps.length, 0)

  // Now simulate severe broadcast risks across all 6 checks
  const badDevices = [
    { ...SAMPLE_DEVICES[0], isDefault: false },
    { ...SAMPLE_DEVICES[1], isDefault: true, sampleRateHz: 44100 },
    { ...SAMPLE_DEVICES[2], isDefault: false },
    { ...SAMPLE_DEVICES[3], isDefault: true, sampleRateHz: 44100 },
  ]
  const riskyReport = evaluateBroadcastHealthCheck({
    metrics: {
      cpu: { usage: 88, cores: 8, speed: 4.0 },
      gpu: { usage: 94, model: 'NVIDIA GeForce RTX 3060', vendor: 'NVIDIA', memoryTotalMb: 12288, memoryUsedMb: 11800, temperature: 86 },
      memory: { total: 16e9, used: 14e9, free: 2e9, usagePercent: 88 },
      disks: [],
      network: [],
      timestamp: 6000,
    },
    processes: [
      { pid: 201, name: 'chrome.exe', cpu: 31, mem: 12, memRss: 2400 * 1024 * 1024 },
      { pid: 202, name: 'OneDrive.exe', cpu: 14, mem: 3, memRss: 400 * 1024 * 1024 },
    ],
    networkSnapshot: null,
    uploadProbe: { target: '1.1.1.1', attempts: 6, successes: 5, lossPercent: 16.7, averageLatencyMs: 65, jitterMs: 38.4, samplesMs: [30, 80, 35, 90, 42] },
    gpuEncoderLoadPercent: 89,
    audioDevices: badDevices,
    baseline,
    obsConfig: obs48,
    micLevel: { measuredAt: 6000, deviceLabel: 'Webcam Built-in Mic', rmsDb: -78, peakDb: -68, status: 'silent', message: '무음' },
    now: 6000,
  })

  assert.equal(riskyReport.readyToStream, false)
  assert.equal(riskyReport.overallStatus, 'fail')
  assert.ok(riskyReport.checks.every((check) => check.status === 'fail'))
  assert.equal(detectHeavyBackgroundApps([{ pid: 1, name: 'obs64.exe', cpu: 50, mem: 10, memRss: 2e9 }]).length, 0)
  assert.equal(riskyReport.heavyBackgroundApps.length, 2)
})

test('BroadcastGuardService saves baseline, alerts on drift, restores default audio in one click, and enforces subscription gating', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcma-bg-'))
  const dataFile = path.join(tmpDir, 'broadcast-guard.json')

  const { BroadcastGuardService } = loadTranspiled('src/main/broadcast/broadcast-guard.ts', {
    electron: {
      app: { getPath: () => tmpDir, once() {} },
      Notification: { isSupported: () => false },
    },
  })
  const { registerBroadcastGuardIpc } = loadTranspiled('src/main/broadcast/broadcast-ipc.ts', {
    electron: {
      app: { getPath: () => tmpDir, once() {} },
    },
    './broadcast-guard': { BroadcastGuardService },
  })

  try {
    let devices = SAMPLE_DEVICES.map((d) => ({ ...d }))
    const restoredIds = []
    const sentEvents = []
    const notifications = []

    const service = new BroadcastGuardService({
      platform: 'win32',
      dataFile,
      listAudioDevices: async () => devices.map((d) => ({ ...d })),
      setDefaultAudioDevice: async (id) => {
        restoredIds.push(id)
        const target = devices.find((d) => d.id === id)
        if (!target) return { success: false, error: 'not found' }
        devices = devices.map((d) => d.kind === target.kind ? { ...d, isDefault: d.id === id } : d)
        return { success: true }
      },
      readObsConfig: () => ({
        detected: true,
        configPath: 'basic.ini',
        profileName: 'Streaming',
        sampleRateHz: 48000,
        channelSetup: 'Stereo',
        running: false,
      }),
      measureGpuEncoder: async () => 15,
      measureUploadStability: async () => ({
        target: '1.1.1.1',
        attempts: 6,
        successes: 6,
        lossPercent: 0,
        averageLatencyMs: 11,
        jitterMs: 1.5,
        samplesMs: [10, 12, 11, 10, 12, 11],
      }),
      notify: (title, body) => notifications.push({ title, body }),
    })

    const win = {
      isDestroyed: () => false,
      webContents: { send: (channel, payload) => sentEvents.push({ channel, payload }) },
    }
    const collector = {
      getLastSnapshot: () => ({ metrics: null, processes: [] }),
      getFreshSnapshot: async () => ({ metrics: null, processes: [] }),
      getNetworkHealth: () => null,
    }

    const handlers = {}
    let userPlan = 'free'
    registerBroadcastGuardIpc(
      { handle: (channel, fn) => { handlers[channel] = fn } },
      win,
      collector,
      async () => ({ ok: true, json: async () => ({ plan: userPlan }) }),
      service,
    )

    // Free user can enable Broadcast Mode, save baseline, and run health check
    const enabledRes = await handlers['broadcast:updateSettings']({}, { enabled: true })
    assert.equal(enabledRes.success, true)
    assert.equal(enabledRes.data.settings.enabled, true)

    // Free user cannot enable continuous monitoring (requires Plus/Pro)
    const deniedMonitor = await handlers['broadcast:updateSettings']({}, { audioGuardMonitoring: true })
    assert.equal(deniedMonitor.success, false)
    assert.equal(deniedMonitor.requiresSubscription, true)
    assert.equal(service.getState().monitoringActive, false)

    // Save baseline snapshot (free)
    const saved = await handlers['broadcast:saveBaseline']({})
    assert.equal(saved.success, true)
    assert.equal(saved.data.baseline.defaultRecordingName, 'Shure MV7 Microphone')
    assert.ok(fs.existsSync(dataFile))

    // Upgrade to Plus -> continuous monitoring allowed
    userPlan = 'plus'
    const allowedMonitor = await handlers['broadcast:updateSettings']({}, { audioGuardMonitoring: true })
    assert.equal(allowedMonitor.success, true)
    assert.equal(allowedMonitor.data.monitoringActive, true)

    // Simulate USB replug changing default recording device to Webcam Built-in Mic
    devices = devices.map((d) =>
      d.kind === 'recording' ? { ...d, isDefault: d.name === 'Webcam Built-in Mic' } : d,
    )
    await service.refreshAudioDevices(true)
    assert.equal(notifications.length, 1)
    assert.ok(sentEvents.some((evt) => evt.channel === 'broadcast:audioAlert'))

    // Duplicate poll does not spam desktop notifications
    await service.refreshAudioDevices(true)
    assert.equal(notifications.length, 1)

    // One-click restore returns Shure MV7 as default recording device
    const restored = await handlers['broadcast:restoreBaseline']({})
    assert.equal(restored.success, true)
    assert.deepEqual(restoredIds, [SAMPLE_DEVICES[2].id])
    assert.equal(restored.data.drifts.filter((d) => d.kind !== 'sample_rate_mismatch').length, 0)

    // Subscription downgrade turns off paid monitoring while preserving baseline
    service.enforceSubscriptionState(false)
    assert.equal(service.getState().monitoringActive, false)
    assert.equal(service.getState().baseline.defaultRecordingName, 'Shure MV7 Microphone')

    service.destroy()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('utility helpers validate device IDs, normalize audio records, compute jitter, and classify mic dBFS', () => {
  assert.equal(isValidWindowsAudioDeviceId('{0.0.1.00000000}.{33333333-3333-3333-3333-333333333333}'), true)
  assert.equal(isValidWindowsAudioDeviceId('bad; Remove-Item -Recurse'), false)
  assert.equal(computeJitterMs([10, 14, 12, 16]), 3.3)
  assert.equal(normalizeRawAudioDevices({ Id: 'dev1', Name: 'Mic', Kind: 'recording', IsDefault: true, SampleRateHz: 48000, Channels: 1, State: 'active' }).length, 1)

  assert.equal(amplitudeToDb(0), -96)
  assert.equal(classifyMicLevel(-75, -65).status, 'silent')
  assert.equal(classifyMicLevel(-48, -32).status, 'too_quiet')
  assert.equal(classifyMicLevel(-20, -8).status, 'ok')
  assert.equal(classifyMicLevel(-6, -0.5).status, 'clipping')
})

test('preload exposes broadcastGuard API cleanly', async () => {
  let exposedApi
  const calls = []
  loadTranspiled('src/preload/preload.ts', {
    electron: {
      contextBridge: { exposeInMainWorld: (_name, value) => { exposedApi = value } },
      ipcRenderer: {
        invoke: (...args) => { calls.push(args); return Promise.resolve({ success: true }) },
        on() {},
        removeListener() {},
      },
    },
  })
  assert.ok(exposedApi.broadcastGuard)
  await exposedApi.broadcastGuard.getState()
  await exposedApi.broadcastGuard.saveBaseline()
  await exposedApi.broadcastGuard.restoreBaseline()
  assert.deepEqual(calls, [
    ['broadcast:getState'],
    ['broadcast:saveBaseline'],
    ['broadcast:restoreBaseline'],
  ])
})

test('BroadcastGuardCard renders OFF and ON states cleanly with drift restore CTA', async () => {
  const React = require('react')
  const { create, act } = require('react-test-renderer')
  global.IS_REACT_ACT_ENVIRONMENT = true
  const { useAppStore } = require('../src/renderer/store/appStore.ts')
  const BroadcastGuardCard = require('../src/renderer/components/Broadcast/BroadcastGuardCard.tsx').default

  global.window = {
    api: {
      platform: 'win32',
      broadcastGuard: {
        updateSettings: async (patch) => ({
          success: true,
          data: { ...useAppStore.getState().broadcastGuard, settings: { ...useAppStore.getState().broadcastGuard.settings, ...patch } },
        }),
      },
    },
  }

  let root
  await act(async () => {
    root = create(React.createElement(BroadcastGuardCard))
  })
  assert.match(JSON.stringify(root.toJSON()), /모드 켜기/)

  await act(async () => {
    useAppStore.getState().setBroadcastGuard({
      ...useAppStore.getState().broadcastGuard,
      settings: { ...useAppStore.getState().broadcastGuard.settings, enabled: true, audioGuardMonitoring: true },
      monitoringActive: true,
      drifts: [{
        id: 'd1',
        detectedAt: Date.now(),
        kind: 'default_recording_changed',
        severity: 'critical',
        title: '기본 마이크(녹음) 장치가 변경됨',
        message: '"Shure MV7" → "Webcam Mic"',
        restorable: true,
      }],
    })
  })
  const renderedOn = JSON.stringify(root.toJSON())
  assert.match(renderedOn, /원클릭 방송 전 헬스체크 시작/)
  assert.match(renderedOn, /원클릭 복구/)
  assert.match(renderedOn, /상시 감시 중/)

  await act(async () => {
    root.unmount()
  })
})
