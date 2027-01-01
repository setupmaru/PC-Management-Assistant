import {
  AudioDeviceInfo,
  AudioGuardBaseline,
  AudioGuardDrift,
  BroadcastCheckItem,
  BroadcastCheckStatus,
  BroadcastHealthCheckReport,
  HeavyBackgroundApp,
  MicLevelMeasurement,
  ObsAudioConfig,
} from '../../shared/broadcast-guard'
import { NetworkHealthSnapshot } from '../../shared/diagnostics'
import { ProcessInfo } from '../collectors/process-collector'
import { SystemMetrics } from '../collectors/system-metrics'
import { UploadNetworkProbeResult } from './audio-windows'

export interface HealthEvaluationInput {
  metrics: SystemMetrics | null
  processes: ProcessInfo[]
  networkSnapshot: NetworkHealthSnapshot | null
  uploadProbe: UploadNetworkProbeResult | null
  gpuEncoderLoadPercent: number | null
  audioDevices: AudioDeviceInfo[]
  baseline: AudioGuardBaseline | null
  obsConfig: ObsAudioConfig
  micLevel: MicLevelMeasurement | null
  now?: number
}

const BROADCAST_ESSENTIAL_PROCESSES = [
  /^obs(64|32)?(\.exe)?$/i,
  /^discord(\.exe)?$/i,
  /^voicemeeter/i,
  /^wavelink/i,
  /^elgato/i,
  /^streamdeck/i,
  /^prismslive/i,
  /^xsplit/i,
  /^vtube/i,
  /^system(\s+idle\s+process)?$/i,
  /^idle$/i,
  /^registry$/i,
  /^pc-management-assistant/i,
  /^electron(\.exe)?$/i,
  /^audiodg(\.exe)?$/i,
  /^dwm(\.exe)?$/i,
  /^csrss(\.exe)?$/i,
]

const KNOWN_DISRUPTIVE_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /^tiworker|trustedinstaller|wuauclt|musnotification/i, label: 'Windows 업데이트 백그라운드 작업' },
  { pattern: /^onedrive|googledrive|dropbox/i, label: '클라우드 동기화(업로드 대역폭 점유)' },
  { pattern: /^steamwebhelper|epicgameslauncher|battle\.net|riotclient/i, label: '게임 런처/다운로더' },
  { pattern: /^wallpaper32|wallpaper64/i, label: '라이브 배경화면(GPU 점유)' },
  { pattern: /^chrome|msedge|firefox|whale|opera|brave/i, label: '브라우저 고부하 탭' },
  { pattern: /^nvcontainer|nvidia share|amddvr|xboxgamebar|gamebar/i, label: '중복 녹화/오버레이' },
  { pattern: /^adobe|creative cloud|premiere|afterfx/i, label: '미디어 편집/업데이터' },
  { pattern: /^antimalware|msmpeng/i, label: '실시간 백신 스캔' },
]

export function formatSampleRate(hz: number | null | undefined): string {
  if (!hz || !Number.isFinite(hz)) return '미확인'
  return `${(hz / 1000).toFixed(hz % 1000 === 0 ? 0 : 1)} kHz (${hz.toLocaleString('ko-KR')} Hz)`
}

export function createAudioBaseline(
  devices: AudioDeviceInfo[],
  obsConfig: ObsAudioConfig,
  now = Date.now(),
): AudioGuardBaseline {
  const activeDevices = devices.filter((device) => device.state === 'active')
  const defaultPlayback = activeDevices.find((device) => device.kind === 'playback' && device.isDefault)
    ?? devices.find((device) => device.kind === 'playback' && device.isDefault)
    ?? null
  const defaultRecording = activeDevices.find((device) => device.kind === 'recording' && device.isDefault)
    ?? devices.find((device) => device.kind === 'recording' && device.isDefault)
    ?? null

  return {
    savedAt: now,
    defaultPlaybackId: defaultPlayback?.id ?? null,
    defaultPlaybackName: defaultPlayback?.name ?? null,
    defaultPlaybackSampleRateHz: defaultPlayback?.sampleRateHz ?? null,
    defaultRecordingId: defaultRecording?.id ?? null,
    defaultRecordingName: defaultRecording?.name ?? null,
    defaultRecordingSampleRateHz: defaultRecording?.sampleRateHz ?? null,
    expectedDeviceIds: activeDevices.map((device) => device.id),
    expectedDeviceNames: activeDevices.map((device) => device.name),
    obsProfileName: obsConfig.profileName ?? null,
    obsSampleRateHz: obsConfig.sampleRateHz ?? null,
  }
}

/**
 * 저장된 기준 스냅샷 대비 현재 오디오 장치/샘플레이트 변경(드리프트)을 감지한다.
 */
export function evaluateAudioDrift(
  baseline: AudioGuardBaseline | null,
  currentDevices: AudioDeviceInfo[],
  obsConfig: ObsAudioConfig,
  now = Date.now(),
): AudioGuardDrift[] {
  const drifts: AudioGuardDrift[] = []
  const activeById = new Map(
    currentDevices.filter((device) => device.state === 'active').map((device) => [device.id, device]),
  )
  const currentDefaultPlayback = currentDevices.find((device) => device.kind === 'playback' && device.isDefault) ?? null
  const currentDefaultRecording = currentDevices.find((device) => device.kind === 'recording' && device.isDefault) ?? null

  if (baseline) {
    if (baseline.defaultPlaybackId) {
      const expectedPresent = activeById.has(baseline.defaultPlaybackId)
      if (!expectedPresent) {
        drifts.push({
          id: `missing-playback:${baseline.defaultPlaybackId}`,
          detectedAt: now,
          kind: 'device_missing',
          severity: 'critical',
          title: '기본 출력 장치 연결 끊김',
          message: `기준 출력 장치 "${baseline.defaultPlaybackName ?? baseline.defaultPlaybackId}"이(가) 연결 해제되었거나 비활성화되었습니다.`,
          expectedDeviceId: baseline.defaultPlaybackId,
          expectedDeviceName: baseline.defaultPlaybackName,
          actualDeviceId: currentDefaultPlayback?.id ?? null,
          actualDeviceName: currentDefaultPlayback?.name ?? null,
          restorable: false,
        })
      } else if (currentDefaultPlayback?.id !== baseline.defaultPlaybackId) {
        drifts.push({
          id: `playback-changed:${baseline.defaultPlaybackId}:${currentDefaultPlayback?.id ?? 'none'}`,
          detectedAt: now,
          kind: 'default_playback_changed',
          severity: 'critical',
          title: '기본 출력(재생) 장치가 변경됨',
          message: `"${baseline.defaultPlaybackName}" → "${currentDefaultPlayback?.name ?? '없음'}"(으)로 바뀌었습니다.`,
          expectedDeviceId: baseline.defaultPlaybackId,
          expectedDeviceName: baseline.defaultPlaybackName,
          actualDeviceId: currentDefaultPlayback?.id ?? null,
          actualDeviceName: currentDefaultPlayback?.name ?? null,
          restorable: true,
        })
      }
    }

    if (baseline.defaultRecordingId) {
      const expectedPresent = activeById.has(baseline.defaultRecordingId)
      if (!expectedPresent) {
        drifts.push({
          id: `missing-recording:${baseline.defaultRecordingId}`,
          detectedAt: now,
          kind: 'device_missing',
          severity: 'critical',
          title: '기본 마이크(입력) 장치 연결 끊김',
          message: `기준 마이크 장치 "${baseline.defaultRecordingName ?? baseline.defaultRecordingId}"이(가) 연결 해제되었거나 비활성화되었습니다.`,
          expectedDeviceId: baseline.defaultRecordingId,
          expectedDeviceName: baseline.defaultRecordingName,
          actualDeviceId: currentDefaultRecording?.id ?? null,
          actualDeviceName: currentDefaultRecording?.name ?? null,
          restorable: false,
        })
      } else if (currentDefaultRecording?.id !== baseline.defaultRecordingId) {
        drifts.push({
          id: `recording-changed:${baseline.defaultRecordingId}:${currentDefaultRecording?.id ?? 'none'}`,
          detectedAt: now,
          kind: 'default_recording_changed',
          severity: 'critical',
          title: '기본 마이크(녹음) 장치가 변경됨',
          message: `"${baseline.defaultRecordingName}" → "${currentDefaultRecording?.name ?? '없음'}"(으)로 바뀌었습니다.`,
          expectedDeviceId: baseline.defaultRecordingId,
          expectedDeviceName: baseline.defaultRecordingName,
          actualDeviceId: currentDefaultRecording?.id ?? null,
          actualDeviceName: currentDefaultRecording?.name ?? null,
          restorable: true,
        })
      }
    }

    for (let i = 0; i < baseline.expectedDeviceIds.length; i++) {
      const expectedId = baseline.expectedDeviceIds[i]
      if (expectedId === baseline.defaultPlaybackId || expectedId === baseline.defaultRecordingId) continue
      if (!activeById.has(expectedId)) {
        const expectedName = baseline.expectedDeviceNames[i] ?? expectedId
        drifts.push({
          id: `missing-device:${expectedId}`,
          detectedAt: now,
          kind: 'device_missing',
          severity: 'warning',
          title: '오디오 장치 누락 감지',
          message: `저장된 오디오 장치 "${expectedName}"이(가) 현재 목록에서 누락되었습니다.`,
          expectedDeviceId: expectedId,
          expectedDeviceName: expectedName,
          actualDeviceId: null,
          actualDeviceName: null,
          restorable: false,
        })
      }
    }
  }

  // OBS와 Windows 기본 장치 간 샘플레이트 불일치 감지
  if (obsConfig.detected && obsConfig.sampleRateHz) {
    const mismatches: string[] = []
    if (currentDefaultPlayback?.sampleRateHz && currentDefaultPlayback.sampleRateHz !== obsConfig.sampleRateHz) {
      mismatches.push(`출력(${currentDefaultPlayback.name}: ${formatSampleRate(currentDefaultPlayback.sampleRateHz)})`)
    }
    if (currentDefaultRecording?.sampleRateHz && currentDefaultRecording.sampleRateHz !== obsConfig.sampleRateHz) {
      mismatches.push(`입력(${currentDefaultRecording.name}: ${formatSampleRate(currentDefaultRecording.sampleRateHz)})`)
    }
    if (mismatches.length > 0) {
      drifts.push({
        id: `sample-rate-mismatch:${obsConfig.sampleRateHz}:${mismatches.join('|')}`,
        detectedAt: now,
        kind: 'sample_rate_mismatch',
        severity: 'warning',
        title: 'OBS ↔ Windows 샘플레이트 불일치',
        message: `OBS는 ${formatSampleRate(obsConfig.sampleRateHz)}인데 Windows ${mismatches.join(', ')} 설정이 다릅니다.`,
        restorable: false,
      })
    }
  }

  return drifts
}

export function detectHeavyBackgroundApps(processes: ProcessInfo[]): HeavyBackgroundApp[] {
  const heavy: HeavyBackgroundApp[] = []

  for (const proc of processes) {
    const name = String(proc.name ?? '').trim()
    if (!name) continue
    if (BROADCAST_ESSENTIAL_PROCESSES.some((pattern) => pattern.test(name))) continue

    const cpu = Number.isFinite(proc.cpu) ? Number(proc.cpu.toFixed(1)) : 0
    const memMb = Number.isFinite(proc.memRss) && proc.memRss > 0
      ? Math.round(proc.memRss / (1024 * 1024))
      : 0

    const known = KNOWN_DISRUPTIVE_PATTERNS.find((item) => item.pattern.test(name))
    const highCpu = cpu >= 12
    const highMem = memMb >= 1536
    const disruptiveWithLoad = Boolean(known && (cpu >= 5 || memMb >= 700))

    if (!highCpu && !highMem && !disruptiveWithLoad) continue

    const reasons: string[] = []
    if (known) reasons.push(known.label)
    if (highCpu) reasons.push(`CPU ${cpu}% 점유`)
    if (highMem) reasons.push(`RAM ${(memMb / 1024).toFixed(1)} GB 점유`)
    if (reasons.length === 0) reasons.push(`CPU ${cpu}% / RAM ${memMb} MB`)

    heavy.push({
      name,
      pid: proc.pid,
      cpu,
      memMb,
      reason: reasons.join(' · '),
    })
  }

  return heavy.sort((a, b) => (b.cpu * 10 + b.memMb / 256) - (a.cpu * 10 + a.memMb / 256)).slice(0, 6)
}

function evaluateGpuNvencCheck(
  metrics: SystemMetrics | null,
  gpuEncoderLoadPercent: number | null,
): BroadcastCheckItem {
  const gpu = metrics?.gpu
  if (!gpu) {
    return {
      key: 'gpu_nvenc',
      title: 'NVENC / GPU 부하',
      status: 'warn',
      summary: '전용 GPU 정보를 확인하지 못했습니다',
      detail: '하드웨어 인코더(NVENC/AMF/QSV) 상태를 읽지 못했습니다. 드라이버 상태를 확인하세요.',
      metricLabel: 'GPU 미감지',
      actionHint: 'OBS 출력 설정에서 하드웨어 인코더 활성화 여부를 확인하세요.',
    }
  }

  const isNvidia = /nvidia|geforce|rtx|gtx/i.test(`${gpu.vendor ?? ''} ${gpu.model}`)
  const usage = gpu.usage
  const vramPercent = gpu.memoryTotalMb && gpu.memoryUsedMb !== undefined
    ? Math.round((gpu.memoryUsedMb / gpu.memoryTotalMb) * 100)
    : null
  const temp = gpu.temperature ?? null
  const enc = gpuEncoderLoadPercent

  const parts = [
    usage !== null ? `GPU ${usage}%` : null,
    enc !== null ? `${isNvidia ? 'NVENC' : '인코더'} ${enc}%` : null,
    vramPercent !== null ? `VRAM ${vramPercent}%` : null,
    temp !== null ? `${temp}°C` : null,
  ].filter(Boolean)

  const metricLabel = parts.join(' · ') || gpu.model

  if ((usage !== null && usage >= 90) || (enc !== null && enc >= 85) || (temp !== null && temp >= 85) || (vramPercent !== null && vramPercent >= 95)) {
    return {
      key: 'gpu_nvenc',
      title: 'NVENC / GPU 부하',
      status: 'fail',
      summary: 'GPU/인코더 과부하 — 프레임 드랍 위험',
      detail: `${gpu.model} (${metricLabel}). 방송 시작 시 렌더링 지연이나 인코딩 과부하가 발생할 수 있습니다.`,
      metricLabel,
      actionHint: '게임 프레임 제한을 걸거나 불필요한 3D 앱·OBS 프리뷰/필터를 정리하세요.',
    }
  }

  if ((usage !== null && usage >= 75) || (enc !== null && enc >= 65) || (temp !== null && temp >= 78) || (vramPercent !== null && vramPercent >= 85)) {
    return {
      key: 'gpu_nvenc',
      title: 'NVENC / GPU 부하',
      status: 'warn',
      summary: 'GPU 여유가 다소 부족합니다',
      detail: `${gpu.model} (${metricLabel}). 고사양 게임과 동시 송출 시 인코더 부하가 올라갈 수 있습니다.`,
      metricLabel,
      actionHint: 'OBS를 관리자 권한으로 실행하고 게임 그래픽 옵션을 한 단계 낮추는 것을 권장합니다.',
    }
  }

  return {
    key: 'gpu_nvenc',
    title: 'NVENC / GPU 부하',
    status: 'pass',
    summary: isNvidia ? 'NVENC/GPU 여유 충분' : 'GPU 부하 안정적',
    detail: `${gpu.model} (${metricLabel}). 방송 인코딩에 충분한 여유가 있습니다.`,
    metricLabel,
  }
}

function evaluateNetworkUploadCheck(
  networkSnapshot: NetworkHealthSnapshot | null,
  uploadProbe: UploadNetworkProbeResult | null,
): BroadcastCheckItem {
  const loss = uploadProbe?.lossPercent ?? networkSnapshot?.lossPercent ?? null
  const latency = uploadProbe?.averageLatencyMs ?? networkSnapshot?.averageLatencyMs ?? null
  let jitter = uploadProbe?.jitterMs ?? null

  if (jitter === null && networkSnapshot && networkSnapshot.samples24h.length >= 2) {
    const recent = networkSnapshot.samples24h
      .slice(-10)
      .map((sample) => sample.latencyMs)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
    if (recent.length >= 2) {
      let diffSum = 0
      for (let i = 1; i < recent.length; i++) diffSum += Math.abs(recent[i] - recent[i - 1])
      jitter = Number((diffSum / (recent.length - 1)).toFixed(1))
    }
  }

  if (loss === null && latency === null && !networkSnapshot) {
    return {
      key: 'network_upload',
      title: '업로드 지터 / 패킷로스',
      status: 'unknown',
      summary: '네트워크 안정성 실측 데이터 없음',
      detail: '네트워크 지연과 손실률을 측정하지 못했습니다.',
      metricLabel: '미측정',
      actionHint: '유선 LAN 연결을 확인하고 다시 점검하세요.',
    }
  }

  const parts = [
    jitter !== null ? `지터 ${jitter}ms` : null,
    loss !== null ? `손실 ${loss}%` : null,
    latency !== null ? `지연 ${Math.round(latency)}ms` : null,
  ].filter(Boolean)
  const metricLabel = parts.join(' · ')

  if (
    networkSnapshot?.overallStatus === 'offline'
    || (loss !== null && loss >= 2)
    || (jitter !== null && jitter >= 30)
    || (latency !== null && latency >= 150)
  ) {
    return {
      key: 'network_upload',
      title: '업로드 지터 / 패킷로스',
      status: 'fail',
      summary: '송출 끊김 위험 (패킷로스 또는 높은 지터)',
      detail: `실측 결과 ${metricLabel}. 생방송 비트레이트 드랍 및 버퍼링이 발생할 가능성이 높습니다.`,
      metricLabel,
      actionHint: 'Wi-Fi 대신 유선 LAN 연결, 공유기 재부팅, 업로드 대역폭 점유 앱(클라우드/토렌트) 종료를 권장합니다.',
    }
  }

  if (
    networkSnapshot?.overallStatus === 'degraded'
    || (loss !== null && loss > 0)
    || (jitter !== null && jitter >= 12)
    || (latency !== null && latency >= 70)
  ) {
    return {
      key: 'network_upload',
      title: '업로드 지터 / 패킷로스',
      status: 'warn',
      summary: '네트워크 변동폭이 감지되었습니다',
      detail: `실측 결과 ${metricLabel}. 일시적 프레임 드랍이 생길 수 있습니다.`,
      metricLabel,
      actionHint: 'OBS 동적 비트레이트 옵션을 켜고 백그라운드 업로드를 일시 중지하세요.',
    }
  }

  return {
    key: 'network_upload',
    title: '업로드 지터 / 패킷로스',
    status: 'pass',
    summary: '방송 송출 회선 안정적',
    detail: `실측 결과 ${metricLabel}. 패킷 손실 없이 안정적인 송출이 가능합니다.`,
    metricLabel,
  }
}

function evaluateAudioDevicesCheck(
  audioDevices: AudioDeviceInfo[],
  baseline: AudioGuardBaseline | null,
  drifts: AudioGuardDrift[],
): BroadcastCheckItem {
  const playback = audioDevices.find((device) => device.kind === 'playback' && device.isDefault && device.state === 'active')
  const recording = audioDevices.find((device) => device.kind === 'recording' && device.isDefault && device.state === 'active')
  const deviceDrifts = drifts.filter((drift) => drift.kind !== 'sample_rate_mismatch')

  if (audioDevices.length === 0) {
    return {
      key: 'audio_devices',
      title: '오디오 장치 상태',
      status: 'warn',
      summary: '시스템 오디오 장치 정보를 읽지 못했습니다',
      detail: 'Windows CoreAudio 장치 목록이 비어 있거나 지원되지 않는 플랫폼입니다.',
      metricLabel: '장치 미확인',
    }
  }

  if (!playback || !recording) {
    return {
      key: 'audio_devices',
      title: '오디오 장치 상태',
      status: 'fail',
      summary: !recording ? '기본 마이크(입력) 장치가 없습니다' : '기본 출력 장치가 없습니다',
      detail: `출력: ${playback?.name ?? '없음'} / 입력: ${recording?.name ?? '없음'}`,
      metricLabel: `출력 ${playback ? 'OK' : '누락'} · 입력 ${recording ? 'OK' : '누락'}`,
      actionHint: 'USB 오디오 인터페이스/마이크 케이블을 재연결하고 Windows 소리 설정을 확인하세요.',
    }
  }

  if (deviceDrifts.length > 0) {
    const restorable = deviceDrifts.some((drift) => drift.restorable)
    return {
      key: 'audio_devices',
      title: '오디오 장치 상태',
      status: 'fail',
      summary: `${deviceDrifts[0].title} (${deviceDrifts.length}건 감지)`,
      detail: deviceDrifts.map((drift) => drift.message).join(' / '),
      metricLabel: `변경/누락 ${deviceDrifts.length}건`,
      actionHint: restorable
        ? '오디오 가드의 "원클릭 복구" 버튼으로 저장된 방송 장치로 즉시 되돌릴 수 있습니다.'
        : '누락된 USB 오디오 인터페이스 연결을 확인한 뒤 다시 점검하세요.',
    }
  }

  if (!baseline) {
    return {
      key: 'audio_devices',
      title: '오디오 장치 상태',
      status: 'warn',
      summary: '정상 연결됨 (오디오 가드 스냅샷 미저장)',
      detail: `출력: ${playback.name} / 입력: ${recording.name}. 기준 스냅샷을 저장하면 장치 변경을 자동 감지합니다.`,
      metricLabel: `활성 장치 ${audioDevices.filter((d) => d.state === 'active').length}개`,
      actionHint: '현재 방송 세팅이 정상이라면 "기준 스냅샷 저장"을 눌러 보호를 시작하세요.',
    }
  }

  return {
    key: 'audio_devices',
    title: '오디오 장치 상태',
    status: 'pass',
    summary: '기준 방송 오디오 장치 정상 연결',
    detail: `출력: ${playback.name} / 입력: ${recording.name} (스냅샷 일치)`,
    metricLabel: '스냅샷 일치',
  }
}

function evaluateSampleRateSyncCheck(
  audioDevices: AudioDeviceInfo[],
  obsConfig: ObsAudioConfig,
): BroadcastCheckItem {
  const playback = audioDevices.find((device) => device.kind === 'playback' && device.isDefault && device.state === 'active')
  const recording = audioDevices.find((device) => device.kind === 'recording' && device.isDefault && device.state === 'active')
  const winOutRate = playback?.sampleRateHz ?? null
  const winInRate = recording?.sampleRateHz ?? null

  if (!obsConfig.detected || !obsConfig.sampleRateHz) {
    return {
      key: 'sample_rate_sync',
      title: 'OBS ↔ Windows 샘플레이트',
      status: 'warn',
      summary: 'OBS 설정 파일을 찾지 못했습니다',
      detail: `Windows 출력: ${formatSampleRate(winOutRate)}, 입력: ${formatSampleRate(winInRate)}. OBS가 설치되어 있다면 한 번 실행 후 다시 점검하세요.`,
      metricLabel: winInRate ? `Win ${winInRate / 1000}kHz` : 'OBS 미감지',
      actionHint: 'OBS 설정 → 오디오 → 샘플 속도를 Windows 장치(보통 48 kHz)와 동일하게 맞추세요.',
    }
  }

  const obsRate = obsConfig.sampleRateHz
  const outMismatch = winOutRate !== null && winOutRate !== obsRate
  const inMismatch = winInRate !== null && winInRate !== obsRate

  if (outMismatch || inMismatch) {
    const diffs = [
      outMismatch ? `Windows 출력 ${formatSampleRate(winOutRate)}` : null,
      inMismatch ? `Windows 입력 ${formatSampleRate(winInRate)}` : null,
    ].filter(Boolean).join(', ')

    return {
      key: 'sample_rate_sync',
      title: 'OBS ↔ Windows 샘플레이트',
      status: 'fail',
      summary: '샘플레이트 불일치 — 잡음·싱크 밀림 위험',
      detail: `OBS(${obsConfig.profileName ?? '기본 프로필'}): ${formatSampleRate(obsRate)} vs ${diffs}.`,
      metricLabel: `OBS ${obsRate / 1000}kHz ≠ Win`,
      actionHint: 'Windows 소리 제어판 → 고급 탭과 OBS 오디오 설정을 모두 48 kHz(또는 44.1 kHz)로 통일하세요.',
    }
  }

  if (winOutRate === null && winInRate === null) {
    return {
      key: 'sample_rate_sync',
      title: 'OBS ↔ Windows 샘플레이트',
      status: 'warn',
      summary: `OBS ${obsRate / 1000}kHz 확인 (Windows 샘플레이트 미확인)`,
      detail: `OBS 프로필(${obsConfig.profileName ?? '기본'})은 ${formatSampleRate(obsRate)}로 설정되어 있습니다.`,
      metricLabel: `OBS ${obsRate / 1000}kHz`,
    }
  }

  return {
    key: 'sample_rate_sync',
    title: 'OBS ↔ Windows 샘플레이트',
    status: 'pass',
    summary: `OBS · Windows 모두 ${obsRate / 1000} kHz 일치`,
    detail: `OBS(${obsConfig.profileName ?? '기본'}): ${formatSampleRate(obsRate)} · Windows 출력/입력과 일치합니다.`,
    metricLabel: `${obsRate / 1000} kHz 일치`,
  }
}

function evaluateMicLevelCheck(micLevel: MicLevelMeasurement | null): BroadcastCheckItem {
  if (!micLevel || micLevel.status === 'unmeasured') {
    return {
      key: 'mic_level',
      title: '마이크 입력 레벨 실측',
      status: 'warn',
      summary: '마이크 입력 레벨이 측정되지 않았습니다',
      detail: '마이크 테스트를 실행해 실제 음성이 정상 입력되는지 확인하세요.',
      metricLabel: '미측정',
      actionHint: '"마이크 레벨 실측" 또는 원클릭 헬스체크 실행 중 1~2초간 짧게 말해보세요.',
    }
  }

  const dbLabel = micLevel.peakDb !== null && micLevel.rmsDb !== null
    ? `Peak ${micLevel.peakDb.toFixed(1)} dB · RMS ${micLevel.rmsDb.toFixed(1)} dB`
    : undefined

  if (micLevel.status === 'silent') {
    return {
      key: 'mic_level',
      title: '마이크 입력 레벨 실측',
      status: 'fail',
      summary: '마이크 무음 감지 — 음소거 또는 잘못된 입력 장치',
      detail: `${micLevel.deviceLabel ? `[${micLevel.deviceLabel}] ` : ''}${micLevel.message}`,
      metricLabel: dbLabel ?? '무음 (-∞ dB)',
      actionHint: '마이크 하드웨어 음소거 버튼, 오디오 인터페이스 게인, Windows 기본 녹음 장치를 확인하세요.',
    }
  }

  if (micLevel.status === 'clipping') {
    return {
      key: 'mic_level',
      title: '마이크 입력 레벨 실측',
      status: 'fail',
      summary: '마이크 입력 클리핑(찢어짐) 위험',
      detail: `${micLevel.deviceLabel ? `[${micLevel.deviceLabel}] ` : ''}${micLevel.message}`,
      metricLabel: dbLabel ?? '클리핑',
      actionHint: '오디오 인터페이스 게인을 줄이거나 OBS 리미터 필터(-3 dB)를 적용하세요.',
    }
  }

  if (micLevel.status === 'no_device') {
    return {
      key: 'mic_level',
      title: '마이크 입력 레벨 실측',
      status: 'fail',
      summary: '사용 가능한 마이크를 찾지 못했습니다',
      detail: micLevel.message,
      metricLabel: '장치 없음',
      actionHint: '마이크 또는 오디오 인터페이스 연결 상태를 확인하세요.',
    }
  }

  if (micLevel.status === 'too_quiet' || micLevel.status === 'permission_denied') {
    return {
      key: 'mic_level',
      title: '마이크 입력 레벨 실측',
      status: 'warn',
      summary: micLevel.status === 'permission_denied' ? '마이크 접근 권한 필요' : '마이크 입력 레벨이 작습니다',
      detail: `${micLevel.deviceLabel ? `[${micLevel.deviceLabel}] ` : ''}${micLevel.message}`,
      metricLabel: dbLabel ?? (micLevel.status === 'permission_denied' ? '권한 필요' : '레벨 낮음'),
      actionHint: micLevel.status === 'permission_denied'
        ? 'Windows 개인정보 설정에서 데스크톱 앱의 마이크 액세스를 허용하세요.'
        : '마이크 거리를 좁히거나 게인·Windows 입력 볼륨을 높이세요.',
    }
  }

  return {
    key: 'mic_level',
    title: '마이크 입력 레벨 실측',
    status: 'pass',
    summary: '마이크 입력 레벨 적정',
    detail: `${micLevel.deviceLabel ? `[${micLevel.deviceLabel}] ` : ''}${micLevel.message}`,
    metricLabel: dbLabel ?? '정상',
  }
}

function evaluateBackgroundAppsCheck(heavyApps: HeavyBackgroundApp[]): BroadcastCheckItem {
  if (heavyApps.length === 0) {
    return {
      key: 'background_apps',
      title: '리소스 점유 백그라운드 앱',
      status: 'pass',
      summary: '고부하 백그라운드 앱 없음',
      detail: '방송에 방해가 되는 과도한 CPU/메모리 점유 앱이 감지되지 않았습니다.',
      metricLabel: '깨끗함',
    }
  }

  const totalCpu = Number(heavyApps.reduce((sum, app) => sum + app.cpu, 0).toFixed(1))
  const maxCpu = Math.max(...heavyApps.map((app) => app.cpu))
  const topNames = heavyApps.slice(0, 3).map((app) => `${app.name}(CPU ${app.cpu}%)`).join(', ')

  if (totalCpu >= 40 || maxCpu >= 25) {
    return {
      key: 'background_apps',
      title: '리소스 점유 백그라운드 앱',
      status: 'fail',
      summary: `고부하 앱 ${heavyApps.length}개 감지 — 방송 전 종료 권장`,
      detail: `${topNames} 등이 시스템 리소스를 크게 점유하고 있습니다.`,
      metricLabel: `${heavyApps.length}개 · CPU ${totalCpu}%`,
      actionHint: '방송 중 프레임 저하와 오디오 끊김을 막기 위해 해당 앱을 종료하거나 동기화를 일시 중지하세요.',
    }
  }

  return {
    key: 'background_apps',
    title: '리소스 점유 백그라운드 앱',
    status: 'warn',
    summary: `주의 대상 앱 ${heavyApps.length}개 실행 중`,
    detail: `${topNames} 등이 백그라운드에서 리소스를 사용 중입니다.`,
    metricLabel: `${heavyApps.length}개 감지`,
    actionHint: '방송에 필요하지 않은 런처·브라우저·동기화 앱은 미리 닫아두세요.',
  }
}

export function evaluateBroadcastHealthCheck(input: HealthEvaluationInput): BroadcastHealthCheckReport {
  const now = input.now ?? Date.now()
  const drifts = evaluateAudioDrift(input.baseline, input.audioDevices, input.obsConfig, now)
  const heavyBackgroundApps = detectHeavyBackgroundApps(input.processes)

  const checks: BroadcastCheckItem[] = [
    evaluateGpuNvencCheck(input.metrics, input.gpuEncoderLoadPercent),
    evaluateNetworkUploadCheck(input.networkSnapshot, input.uploadProbe),
    evaluateAudioDevicesCheck(input.audioDevices, input.baseline, drifts),
    evaluateSampleRateSyncCheck(input.audioDevices, input.obsConfig),
    evaluateMicLevelCheck(input.micLevel),
    evaluateBackgroundAppsCheck(heavyBackgroundApps),
  ]

  const failCount = checks.filter((check) => check.status === 'fail').length
  const warnCount = checks.filter((check) => check.status === 'warn' || check.status === 'unknown').length
  const passCount = checks.filter((check) => check.status === 'pass').length

  const rawScore = Math.round(
    (passCount * 100 + warnCount * 65 + failCount * 15) / checks.length,
  )
  const score = Math.max(0, Math.min(100, rawScore))

  const overallStatus: BroadcastCheckStatus = failCount > 0
    ? 'fail'
    : warnCount > 0
      ? 'warn'
      : 'pass'

  const summary = failCount > 0
    ? `방송 사고 위험 ${failCount}건 감지 — 방송 시작 전 확인이 필요합니다.`
    : warnCount > 0
      ? `치명적 오류는 없지만 확인 권장 항목 ${warnCount}건이 있습니다.`
      : '모든 방송 전 점검 항목이 정상입니다. 지금 방송을 시작해도 좋습니다!'

  const networkLossPercent = input.uploadProbe?.lossPercent ?? input.networkSnapshot?.lossPercent ?? null
  const networkLatencyMs = input.uploadProbe?.averageLatencyMs ?? input.networkSnapshot?.averageLatencyMs ?? null
  const networkJitterMs = input.uploadProbe?.jitterMs ?? null

  return {
    checkedAt: now,
    overallStatus,
    score,
    readyToStream: failCount === 0,
    summary,
    checks,
    obsConfig: input.obsConfig,
    micLevel: input.micLevel,
    gpuEncoderLoadPercent: input.gpuEncoderLoadPercent,
    networkJitterMs,
    networkLossPercent,
    networkLatencyMs,
    heavyBackgroundApps,
  }
}

export function buildBroadcastPromptContext(
  enabled: boolean,
  baseline: AudioGuardBaseline | null,
  drifts: AudioGuardDrift[],
  report: BroadcastHealthCheckReport | null,
): string | null {
  if (!enabled && !report && drifts.length === 0) return null

  const lines: string[] = [
    `  방송인 모드(Broadcast Guard): ${enabled ? '활성화' : '비활성화'}`,
  ]

  if (baseline) {
    lines.push(
      `  오디오 기준 스냅샷: 출력=${baseline.defaultPlaybackName ?? '없음'}(${formatSampleRate(baseline.defaultPlaybackSampleRateHz)}), 입력=${baseline.defaultRecordingName ?? '없음'}(${formatSampleRate(baseline.defaultRecordingSampleRateHz)})`,
    )
  }

  if (drifts.length > 0) {
    lines.push(`  현재 오디오 가드 경고 (${drifts.length}건):`)
    for (const drift of drifts.slice(0, 4)) {
      lines.push(`  - [${drift.severity}] ${drift.title}: ${drift.message}`)
    }
  }

  if (report) {
    const time = new Date(report.checkedAt).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' })
    lines.push(`  최근 방송 전 헬스체크 (${time}): 점수 ${report.score}/100 (${report.readyToStream ? '방송 가능' : '조치 필요'})`)
    for (const check of report.checks) {
      lines.push(`  - [${check.status.toUpperCase()}] ${check.title}: ${check.summary} (${check.detail})`)
    }
  }

  return lines.join('\n')
}
