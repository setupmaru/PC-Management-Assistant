import { app, BrowserWindow, Notification } from 'electron'
import fs from 'fs'
import path from 'path'
import {
  AudioDeviceInfo,
  AudioGuardAlertPayload,
  AudioGuardBaseline,
  AudioGuardDrift,
  AudioGuardPollIntervalSeconds,
  BroadcastGuardSettings,
  BroadcastGuardState,
  BroadcastHealthCheckReport,
  createInitialBroadcastGuardState,
  DEFAULT_BROADCAST_GUARD_SETTINGS,
  MicLevelMeasurement,
  ObsAudioConfig,
} from '../../shared/broadcast-guard'
import { DataCollectorService } from '../collectors'
import {
  listWindowsAudioDevices,
  measureGpuEncoderLoad,
  measureUploadNetworkStability,
  setWindowsDefaultAudioDevice,
  UploadNetworkProbeResult,
} from './audio-windows'
import {
  buildBroadcastPromptContext,
  createAudioBaseline,
  evaluateAudioDrift,
  evaluateBroadcastHealthCheck,
} from './health-evaluator'
import { readObsAudioConfig } from './obs-config'

interface PersistedBroadcastGuardData {
  settings: BroadcastGuardSettings
  baseline: AudioGuardBaseline | null
}

const VALID_POLL_INTERVALS = new Set<AudioGuardPollIntervalSeconds>([5, 10, 15, 30])

export interface BroadcastGuardDependencies {
  platform?: NodeJS.Platform
  dataFile?: string
  listAudioDevices?: () => Promise<AudioDeviceInfo[]>
  setDefaultAudioDevice?: (deviceId: string) => Promise<{ success: boolean; error?: string }>
  readObsConfig?: (processes?: { name: string }[]) => ObsAudioConfig
  measureGpuEncoder?: () => Promise<number | null>
  measureUploadStability?: (target?: string) => Promise<UploadNetworkProbeResult | null>
  notify?: (title: string, body: string) => void
  now?: () => number
}

export class BroadcastGuardService {
  private readonly platform: NodeJS.Platform
  private readonly dataFile: string
  private readonly listAudioDevicesFn: () => Promise<AudioDeviceInfo[]>
  private readonly setDefaultAudioDeviceFn: (deviceId: string) => Promise<{ success: boolean; error?: string }>
  private readonly readObsConfigFn: (processes?: { name: string }[]) => ObsAudioConfig
  private readonly measureGpuEncoderFn: () => Promise<number | null>
  private readonly measureUploadStabilityFn: (target?: string) => Promise<UploadNetworkProbeResult | null>
  private readonly notifyFn: (title: string, body: string) => void
  private readonly nowFn: () => number

  private win: BrowserWindow | null = null
  private collector: DataCollectorService | null = null
  private state: BroadcastGuardState
  private monitorTimer: ReturnType<typeof setInterval> | null = null
  private checkingAudio = false
  private lastNotifiedDriftSignature = ''
  private lastObsRunning = false

  constructor(deps: BroadcastGuardDependencies = {}) {
    this.platform = deps.platform ?? process.platform
    this.dataFile = deps.dataFile ?? path.join(app.getPath('userData'), 'broadcast-guard.json')
    this.listAudioDevicesFn = deps.listAudioDevices ?? listWindowsAudioDevices
    this.setDefaultAudioDeviceFn = deps.setDefaultAudioDevice ?? setWindowsDefaultAudioDevice
    this.readObsConfigFn = deps.readObsConfig ?? ((processes) => readObsAudioConfig({ processes }))
    this.measureGpuEncoderFn = deps.measureGpuEncoder ?? measureGpuEncoderLoad
    this.measureUploadStabilityFn = deps.measureUploadStability ?? measureUploadNetworkStability
    this.notifyFn = deps.notify ?? ((title, body) => {
      try {
        if (Notification.isSupported()) {
          const notification = new Notification({ title, body })
          notification.on('click', () => {
            if (this.win && !this.win.isDestroyed()) {
              if (this.win.isMinimized()) this.win.restore()
              this.win.show()
              this.win.focus()
            }
          })
          notification.show()
        }
      } catch {
        // ignore notification errors in headless environments
      }
    })
    this.nowFn = deps.now ?? (() => Date.now())
    this.state = createInitialBroadcastGuardState(this.platform === 'win32')
  }

  initialize(win: BrowserWindow, collector: DataCollectorService): void {
    this.win = win
    this.collector = collector
    this.load()
    this.syncMonitorTimer()
  }

  getState(): BroadcastGuardState {
    return {
      ...this.state,
      settings: { ...this.state.settings },
      baseline: this.state.baseline ? { ...this.state.baseline } : null,
      currentDevices: [...this.state.currentDevices],
      drifts: [...this.state.drifts],
      obsConfig: { ...this.state.obsConfig },
    }
  }

  getPromptSummary(): string | null {
    return buildBroadcastPromptContext(
      this.state.settings.enabled,
      this.state.baseline,
      this.state.drifts,
      this.state.lastReport,
    )
  }

  async updateSettings(patch: Partial<BroadcastGuardSettings>): Promise<BroadcastGuardState> {
    const nextInterval = (patch.pollIntervalSeconds ?? this.state.settings.pollIntervalSeconds) as AudioGuardPollIntervalSeconds
    if (!VALID_POLL_INTERVALS.has(nextInterval)) {
      throw new Error('지원하지 않는 오디오 감시 주기입니다. (5, 10, 15, 30초 중 선택)')
    }

    const nextSettings: BroadcastGuardSettings = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : this.state.settings.enabled,
      audioGuardMonitoring: typeof patch.audioGuardMonitoring === 'boolean'
        ? patch.audioGuardMonitoring
        : this.state.settings.audioGuardMonitoring,
      pollIntervalSeconds: nextInterval,
      desktopNotifications: typeof patch.desktopNotifications === 'boolean'
        ? patch.desktopNotifications
        : this.state.settings.desktopNotifications,
      autoCheckOnObsLaunch: typeof patch.autoCheckOnObsLaunch === 'boolean'
        ? patch.autoCheckOnObsLaunch
        : this.state.settings.autoCheckOnObsLaunch,
    }

    this.state.settings = nextSettings
    this.persist()
    this.syncMonitorTimer()

    if (nextSettings.enabled) {
      await this.refreshAudioDevices(false)
    } else {
      this.emitState()
    }

    return this.getState()
  }

  async refreshAudioDevices(emitNotification = false): Promise<BroadcastGuardState> {
    if (this.checkingAudio) return this.getState()
    this.checkingAudio = true

    try {
      const processes = this.collector?.getLastSnapshot().processes ?? []
      const [devices, obsConfig] = await Promise.all([
        this.listAudioDevicesFn().catch(() => []),
        Promise.resolve(this.readObsConfigFn(processes)),
      ])

      const now = this.nowFn()
      const drifts = evaluateAudioDrift(this.state.baseline, devices, obsConfig, now)

      this.state.currentDevices = devices
      this.state.obsConfig = obsConfig
      this.state.drifts = drifts
      this.state.lastAudioCheckedAt = now

      const criticalDrifts = drifts.filter((drift) => drift.kind !== 'sample_rate_mismatch')
      const signature = criticalDrifts.map((drift) => drift.id).sort().join('|')

      if (emitNotification && criticalDrifts.length > 0 && signature !== this.lastNotifiedDriftSignature) {
        this.lastNotifiedDriftSignature = signature
        const payload: AudioGuardAlertPayload = {
          detectedAt: now,
          drifts: criticalDrifts,
          summary: criticalDrifts.map((drift) => `${drift.title}: ${drift.message}`).join(' / '),
        }
        this.emitAlert(payload)
        if (this.state.settings.desktopNotifications) {
          this.notifyFn(
            '오디오 가드 경고 — 방송 장치 변경 감지',
            `${criticalDrifts[0].title}: ${criticalDrifts[0].message}`,
          )
        }
      } else if (criticalDrifts.length === 0) {
        this.lastNotifiedDriftSignature = ''
      }

      // OBS 실행 감지 시 자동 방송 전 헬스체크 (유료 상시 감시 옵션)
      const obsStartedNow = obsConfig.running && !this.lastObsRunning
      this.lastObsRunning = obsConfig.running
      if (emitNotification && obsStartedNow && this.state.settings.enabled && this.state.settings.autoCheckOnObsLaunch) {
        void this.runHealthCheck(null).catch(() => {})
      }

      this.emitState()
      return this.getState()
    } finally {
      this.checkingAudio = false
    }
  }

  async saveAudioBaseline(): Promise<BroadcastGuardState> {
    await this.refreshAudioDevices(false)
    const now = this.nowFn()
    this.state.baseline = createAudioBaseline(this.state.currentDevices, this.state.obsConfig, now)
    this.state.drifts = evaluateAudioDrift(this.state.baseline, this.state.currentDevices, this.state.obsConfig, now)
    this.lastNotifiedDriftSignature = ''
    this.persist()
    this.emitState()
    return this.getState()
  }

  clearAudioBaseline(): BroadcastGuardState {
    this.state.baseline = null
    this.state.drifts = evaluateAudioDrift(null, this.state.currentDevices, this.state.obsConfig, this.nowFn())
    this.lastNotifiedDriftSignature = ''
    this.persist()
    this.emitState()
    return this.getState()
  }

  async restoreAudioBaseline(): Promise<{ state: BroadcastGuardState; restoredCount: number; message: string }> {
    const baseline = this.state.baseline
    if (!baseline) {
      throw new Error('저장된 오디오 기준 스냅샷이 없습니다. 먼저 현재 방송 오디오 설정을 저장하세요.')
    }

    await this.refreshAudioDevices(false)
    const activeIds = new Set(
      this.state.currentDevices.filter((device) => device.state === 'active').map((device) => device.id),
    )

    const actions: string[] = []
    const failures: string[] = []
    let restoredCount = 0

    const currentPlayback = this.state.currentDevices.find((device) => device.kind === 'playback' && device.isDefault)
    if (baseline.defaultPlaybackId && currentPlayback?.id !== baseline.defaultPlaybackId) {
      if (!activeIds.has(baseline.defaultPlaybackId)) {
        failures.push(`출력 장치("${baseline.defaultPlaybackName}")가 연결되어 있지 않습니다.`)
      } else {
        const res = await this.setDefaultAudioDeviceFn(baseline.defaultPlaybackId)
        if (res.success) {
          restoredCount++
          actions.push(`출력 → ${baseline.defaultPlaybackName}`)
        } else {
          failures.push(res.error ?? '기본 출력 장치 복구 실패')
        }
      }
    }

    const currentRecording = this.state.currentDevices.find((device) => device.kind === 'recording' && device.isDefault)
    if (baseline.defaultRecordingId && currentRecording?.id !== baseline.defaultRecordingId) {
      if (!activeIds.has(baseline.defaultRecordingId)) {
        failures.push(`마이크 장치("${baseline.defaultRecordingName}")가 연결되어 있지 않습니다.`)
      } else {
        const res = await this.setDefaultAudioDeviceFn(baseline.defaultRecordingId)
        if (res.success) {
          restoredCount++
          actions.push(`마이크 → ${baseline.defaultRecordingName}`)
        } else {
          failures.push(res.error ?? '기본 마이크 장치 복구 실패')
        }
      }
    }

    await this.refreshAudioDevices(false)
    const now = this.nowFn()
    this.state.lastRestoreAt = now

    if (failures.length > 0 && restoredCount === 0) {
      const errorMessage = failures.join(' / ')
      this.state.lastRestoreMessage = errorMessage
      this.emitState()
      throw new Error(errorMessage)
    }

    const message = restoredCount > 0
      ? `오디오 복구 완료: ${actions.join(', ')}${failures.length > 0 ? ` (일부 실패: ${failures.join(', ')})` : ''}`
      : '이미 저장된 기준 오디오 장치로 설정되어 있습니다.'

    this.state.lastRestoreMessage = message
    this.emitState()
    return { state: this.getState(), restoredCount, message }
  }

  async runHealthCheck(micLevel: MicLevelMeasurement | null = null): Promise<BroadcastHealthCheckReport> {
    const snapshot = this.collector
      ? await this.collector.getFreshSnapshot().catch(() => this.collector?.getLastSnapshot() ?? {})
      : {}
    const networkSnapshot = this.collector?.getNetworkHealth() ?? null
    const externalTarget = networkSnapshot?.settings?.externalTarget || '1.1.1.1'

    const [audioDevices, gpuEncoderLoadPercent, uploadProbe] = await Promise.all([
      this.listAudioDevicesFn().catch(() => []),
      this.measureGpuEncoderFn().catch(() => null),
      this.measureUploadStabilityFn(externalTarget).catch(() => null),
    ])

    const processes = snapshot.processes ?? []
    const obsConfig = this.readObsConfigFn(processes)
    const now = this.nowFn()
    const drifts = evaluateAudioDrift(this.state.baseline, audioDevices, obsConfig, now)

    const report = evaluateBroadcastHealthCheck({
      metrics: snapshot.metrics ?? null,
      processes,
      networkSnapshot,
      uploadProbe,
      gpuEncoderLoadPercent,
      audioDevices,
      baseline: this.state.baseline,
      obsConfig,
      micLevel,
      now,
    })

    this.state.currentDevices = audioDevices
    this.state.obsConfig = obsConfig
    this.state.drifts = drifts
    this.state.lastAudioCheckedAt = now
    this.state.lastReport = report
    this.emitState()
    return report
  }

  /**
   * 구독이 만료되었거나 Free 플랜으로 내려온 경우 상시 감시 타이머를 안전하게 중지한다.
   */
  enforceSubscriptionState(hasPaidPlan: boolean): void {
    if (!hasPaidPlan && (this.state.settings.audioGuardMonitoring || this.state.settings.autoCheckOnObsLaunch)) {
      this.state.settings = {
        ...this.state.settings,
        audioGuardMonitoring: false,
        autoCheckOnObsLaunch: false,
      }
      this.persist()
      this.syncMonitorTimer()
      this.emitState()
    }
  }

  destroy(): void {
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer)
      this.monitorTimer = null
    }
    this.state.monitoringActive = false
    this.persist()
    this.win = null
    this.collector = null
  }

  private syncMonitorTimer(): void {
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer)
      this.monitorTimer = null
    }

    const shouldMonitor = this.platform === 'win32'
      && this.state.settings.enabled
      && this.state.settings.audioGuardMonitoring

    this.state.monitoringActive = shouldMonitor
    if (!shouldMonitor) return

    const intervalMs = this.state.settings.pollIntervalSeconds * 1000
    this.monitorTimer = setInterval(() => {
      void this.refreshAudioDevices(true).catch(() => {})
    }, intervalMs)
    if (typeof this.monitorTimer.unref === 'function') {
      this.monitorTimer.unref()
    }
  }

  private emitState(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send('broadcast:stateUpdate', this.getState())
    }
  }

  private emitAlert(payload: AudioGuardAlertPayload): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send('broadcast:audioAlert', payload)
    }
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.dataFile)) return
      const parsed = JSON.parse(fs.readFileSync(this.dataFile, 'utf8')) as Partial<PersistedBroadcastGuardData>
      if (parsed.settings && typeof parsed.settings === 'object') {
        const rawInterval = Number(parsed.settings.pollIntervalSeconds) as AudioGuardPollIntervalSeconds
        this.state.settings = {
          enabled: Boolean(parsed.settings.enabled),
          audioGuardMonitoring: Boolean(parsed.settings.audioGuardMonitoring),
          pollIntervalSeconds: VALID_POLL_INTERVALS.has(rawInterval)
            ? rawInterval
            : DEFAULT_BROADCAST_GUARD_SETTINGS.pollIntervalSeconds,
          desktopNotifications: parsed.settings.desktopNotifications !== false,
          autoCheckOnObsLaunch: Boolean(parsed.settings.autoCheckOnObsLaunch),
        }
      }
      if (parsed.baseline && typeof parsed.baseline === 'object') {
        this.state.baseline = {
          savedAt: Number(parsed.baseline.savedAt) || this.nowFn(),
          defaultPlaybackId: parsed.baseline.defaultPlaybackId ?? null,
          defaultPlaybackName: parsed.baseline.defaultPlaybackName ?? null,
          defaultPlaybackSampleRateHz: parsed.baseline.defaultPlaybackSampleRateHz ?? null,
          defaultRecordingId: parsed.baseline.defaultRecordingId ?? null,
          defaultRecordingName: parsed.baseline.defaultRecordingName ?? null,
          defaultRecordingSampleRateHz: parsed.baseline.defaultRecordingSampleRateHz ?? null,
          expectedDeviceIds: Array.isArray(parsed.baseline.expectedDeviceIds) ? parsed.baseline.expectedDeviceIds : [],
          expectedDeviceNames: Array.isArray(parsed.baseline.expectedDeviceNames) ? parsed.baseline.expectedDeviceNames : [],
          obsProfileName: parsed.baseline.obsProfileName ?? null,
          obsSampleRateHz: parsed.baseline.obsSampleRateHz ?? null,
        }
      }
    } catch {
      // 손상된 로컬 설정 파일은 기본값으로 시작한다.
    }
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.dataFile), { recursive: true })
      const payload: PersistedBroadcastGuardData = {
        settings: this.state.settings,
        baseline: this.state.baseline,
      }
      fs.writeFileSync(this.dataFile, JSON.stringify(payload, null, 2), 'utf8')
    } catch {
      // ignore disk persistence failures in restricted environments
    }
  }
}
