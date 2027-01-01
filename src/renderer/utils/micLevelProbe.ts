import { MicLevelMeasurement, MicLevelStatus } from '../../shared/broadcast-guard'

export interface LiveMicSample {
  rmsDb: number
  peakDb: number
  progress: number
}

export interface MicProbeOptions {
  durationMs?: number
  onSample?: (sample: LiveMicSample) => void
}

export function amplitudeToDb(amplitude: number): number {
  if (!Number.isFinite(amplitude) || amplitude <= 0.0000158) return -96
  return Number(Math.max(-96, Math.min(0, 20 * Math.log10(amplitude))).toFixed(1))
}

export function classifyMicLevel(rmsDb: number, peakDb: number): { status: MicLevelStatus; message: string } {
  if (peakDb >= -1.0) {
    return {
      status: 'clipping',
      message: `최대 입력이 ${peakDb.toFixed(1)} dBFS로 클리핑 구간에 도달했습니다. 게인을 낮추세요.`,
    }
  }
  if (peakDb <= -58 || rmsDb <= -62) {
    return {
      status: 'silent',
      message: `마이크 신호가 거의 감지되지 않았습니다 (Peak ${peakDb.toFixed(1)} dBFS). 음소거 또는 입력 장치를 확인하세요.`,
    }
  }
  if (peakDb < -26 || rmsDb < -42) {
    return {
      status: 'too_quiet',
      message: `입력 레벨이 다소 작습니다 (Peak ${peakDb.toFixed(1)} dBFS · RMS ${rmsDb.toFixed(1)} dBFS). 게인을 조금 높여주세요.`,
    }
  }
  return {
    status: 'ok',
    message: `방송에 적합한 입력 레벨입니다 (Peak ${peakDb.toFixed(1)} dBFS · RMS ${rmsDb.toFixed(1)} dBFS).`,
  }
}

/**
 * Web Audio API로 현재 기본 마이크의 실제 입력 레벨(RMS / Peak dBFS)을 측정한다.
 * 방송 환경의 원본 게인을 정확히 확인하기 위해 AEC/NS/AGC를 비활성화한다.
 */
export async function measureMicrophoneLevel(options: MicProbeOptions = {}): Promise<MicLevelMeasurement> {
  const durationMs = Math.max(600, Math.min(4000, options.durationMs ?? 1500))
  const measuredAt = Date.now()

  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    return {
      measuredAt,
      deviceLabel: null,
      rmsDb: null,
      peakDb: null,
      status: 'unmeasured',
      message: '이 환경에서는 브라우저 오디오 입력 측정을 지원하지 않습니다.',
    }
  }

  let stream: MediaStream | null = null
  let audioCtx: AudioContext | null = null

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      video: false,
    })

    const track = stream.getAudioTracks()[0]
    const deviceLabel = track?.label?.trim() || null

    const AudioCtxCtor = window.AudioContext
      || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtxCtor) {
      return {
        measuredAt,
        deviceLabel,
        rmsDb: null,
        peakDb: null,
        status: 'unmeasured',
        message: 'AudioContext를 초기화할 수 없어 마이크 레벨을 측정하지 못했습니다.',
      }
    }

    audioCtx = new AudioCtxCtor()
    const source = audioCtx.createMediaStreamSource(stream)
    const analyser = audioCtx.createAnalyser()
    analyser.fftSize = 2048
    source.connect(analyser)

    const buffer = new Float32Array(analyser.fftSize)
    let maxPeak = 0
    let rmsSquareSum = 0
    let frameCount = 0
    const startedAt = Date.now()

    await new Promise<void>((resolve) => {
      const timer = window.setInterval(() => {
        analyser.getFloatTimeDomainData(buffer)
        let framePeak = 0
        let sumSq = 0
        for (let i = 0; i < buffer.length; i++) {
          const abs = Math.abs(buffer[i])
          if (abs > framePeak) framePeak = abs
          sumSq += buffer[i] * buffer[i]
        }
        const frameRms = Math.sqrt(sumSq / buffer.length)
        if (framePeak > maxPeak) maxPeak = framePeak
        rmsSquareSum += frameRms * frameRms
        frameCount++

        const elapsed = Date.now() - startedAt
        const progress = Math.min(1, elapsed / durationMs)
        options.onSample?.({
          rmsDb: amplitudeToDb(frameRms),
          peakDb: amplitudeToDb(framePeak),
          progress,
        })

        if (elapsed >= durationMs) {
          window.clearInterval(timer)
          resolve()
        }
      }, 60)
    })

    const overallRms = frameCount > 0 ? Math.sqrt(rmsSquareSum / frameCount) : 0
    const rmsDb = amplitudeToDb(overallRms)
    const peakDb = amplitudeToDb(maxPeak)
    const classified = classifyMicLevel(rmsDb, peakDb)

    return {
      measuredAt: Date.now(),
      deviceLabel,
      rmsDb,
      peakDb,
      status: classified.status,
      message: classified.message,
    }
  } catch (err) {
    const name = err instanceof Error ? err.name : ''
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      return {
        measuredAt: Date.now(),
        deviceLabel: null,
        rmsDb: null,
        peakDb: null,
        status: 'permission_denied',
        message: '마이크 접근 권한이 거부되었습니다. Windows 마이크 권한 설정을 확인하세요.',
      }
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return {
        measuredAt: Date.now(),
        deviceLabel: null,
        rmsDb: null,
        peakDb: null,
        status: 'no_device',
        message: '연결된 마이크 입력 장치를 찾지 못했습니다.',
      }
    }
    return {
      measuredAt: Date.now(),
      deviceLabel: null,
      rmsDb: null,
      peakDb: null,
      status: 'unmeasured',
      message: `마이크 레벨 측정 실패: ${err instanceof Error ? err.message : String(err)}`,
    }
  } finally {
    if (stream) {
      for (const track of stream.getTracks()) {
        try { track.stop() } catch { /* ignore */ }
      }
    }
    if (audioCtx) {
      await audioCtx.close().catch(() => {})
    }
  }
}
