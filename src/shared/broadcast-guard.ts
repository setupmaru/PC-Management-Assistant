export type BroadcastCheckStatus = 'pass' | 'warn' | 'fail' | 'unknown'

export type BroadcastCheckKey =
  | 'gpu_nvenc'
  | 'network_upload'
  | 'audio_devices'
  | 'sample_rate_sync'
  | 'mic_level'
  | 'background_apps'

export interface BroadcastCheckItem {
  key: BroadcastCheckKey
  title: string
  status: BroadcastCheckStatus
  summary: string
  detail: string
  metricLabel?: string
  actionHint?: string
}

export interface AudioDeviceInfo {
  id: string
  name: string
  kind: 'playback' | 'recording'
  isDefault: boolean
  isDefaultCommunication?: boolean
  sampleRateHz: number | null
  channels: number | null
  state: 'active' | 'disabled' | 'unplugged' | 'unknown'
}

export interface AudioGuardBaseline {
  savedAt: number
  defaultPlaybackId: string | null
  defaultPlaybackName: string | null
  defaultPlaybackSampleRateHz: number | null
  defaultRecordingId: string | null
  defaultRecordingName: string | null
  defaultRecordingSampleRateHz: number | null
  expectedDeviceIds: string[]
  expectedDeviceNames: string[]
  obsProfileName: string | null
  obsSampleRateHz: number | null
}

export type AudioGuardDriftKind =
  | 'default_playback_changed'
  | 'default_recording_changed'
  | 'device_missing'
  | 'sample_rate_mismatch'

export interface AudioGuardDrift {
  id: string
  detectedAt: number
  kind: AudioGuardDriftKind
  severity: 'warning' | 'critical'
  title: string
  message: string
  expectedDeviceId?: string | null
  expectedDeviceName?: string | null
  actualDeviceId?: string | null
  actualDeviceName?: string | null
  restorable: boolean
}

export interface ObsAudioConfig {
  detected: boolean
  configPath: string | null
  profileName: string | null
  sampleRateHz: number | null
  channelSetup: string | null
  running: boolean
}

export type MicLevelStatus =
  | 'ok'
  | 'too_quiet'
  | 'silent'
  | 'clipping'
  | 'permission_denied'
  | 'no_device'
  | 'unmeasured'

export interface MicLevelMeasurement {
  measuredAt: number
  deviceLabel: string | null
  rmsDb: number | null
  peakDb: number | null
  status: MicLevelStatus
  message: string
}

export interface HeavyBackgroundApp {
  name: string
  pid: number
  cpu: number
  memMb: number
  reason: string
}

export interface BroadcastHealthCheckReport {
  checkedAt: number
  overallStatus: BroadcastCheckStatus
  score: number
  readyToStream: boolean
  summary: string
  checks: BroadcastCheckItem[]
  obsConfig: ObsAudioConfig
  micLevel: MicLevelMeasurement | null
  gpuEncoderLoadPercent: number | null
  networkJitterMs: number | null
  networkLossPercent: number | null
  networkLatencyMs: number | null
  heavyBackgroundApps: HeavyBackgroundApp[]
}

export type AudioGuardPollIntervalSeconds = 5 | 10 | 15 | 30

export interface BroadcastGuardSettings {
  enabled: boolean
  audioGuardMonitoring: boolean
  pollIntervalSeconds: AudioGuardPollIntervalSeconds
  desktopNotifications: boolean
  autoCheckOnObsLaunch: boolean
}

export interface BroadcastGuardState {
  settings: BroadcastGuardSettings
  baseline: AudioGuardBaseline | null
  currentDevices: AudioDeviceInfo[]
  drifts: AudioGuardDrift[]
  lastReport: BroadcastHealthCheckReport | null
  lastAudioCheckedAt: number | null
  lastRestoreAt: number | null
  lastRestoreMessage: string | null
  monitoringActive: boolean
  platformSupported: boolean
  obsConfig: ObsAudioConfig
}

export interface BroadcastGuardActionResult<T = BroadcastGuardState> {
  success: boolean
  data?: T
  error?: string
  message?: string
  requiresSubscription?: boolean
}

export interface AudioGuardAlertPayload {
  detectedAt: number
  drifts: AudioGuardDrift[]
  summary: string
}

export const DEFAULT_BROADCAST_GUARD_SETTINGS: BroadcastGuardSettings = {
  enabled: false,
  audioGuardMonitoring: false,
  pollIntervalSeconds: 10,
  desktopNotifications: true,
  autoCheckOnObsLaunch: false,
}

export function createInitialBroadcastGuardState(platformSupported = true): BroadcastGuardState {
  return {
    settings: { ...DEFAULT_BROADCAST_GUARD_SETTINGS },
    baseline: null,
    currentDevices: [],
    drifts: [],
    lastReport: null,
    lastAudioCheckedAt: null,
    lastRestoreAt: null,
    lastRestoreMessage: null,
    monitoringActive: false,
    platformSupported,
    obsConfig: {
      detected: false,
      configPath: null,
      profileName: null,
      sampleRateHz: null,
      channelSetup: null,
      running: false,
    },
  }
}
