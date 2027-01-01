import { useState } from 'react'
import { BroadcastCheckKey, BroadcastCheckStatus } from '../../../shared/broadcast-guard'
import { useAppStore } from '../../store/appStore'
import { measureMicrophoneLevel } from '../../utils/micLevelProbe'

const STATUS_COLOR: Record<BroadcastCheckStatus, string> = {
  pass: '#22c55e',
  warn: '#f59e0b',
  fail: '#ef4444',
  unknown: '#64748b',
}

const STATUS_LABEL: Record<BroadcastCheckStatus, string> = {
  pass: '방송 가능',
  warn: '확인 권장',
  fail: '조치 필요',
  unknown: '미점검',
}

const SHORT_LABELS: Record<BroadcastCheckKey, string> = {
  gpu_nvenc: 'NVENC/GPU',
  network_upload: '업로드 회선',
  audio_devices: '오디오 장치',
  sample_rate_sync: 'OBS 샘플레이트',
  mic_level: '마이크 레벨',
  background_apps: '백그라운드 앱',
}

const CHECK_KEYS: BroadcastCheckKey[] = [
  'gpu_nvenc',
  'network_upload',
  'audio_devices',
  'sample_rate_sync',
  'mic_level',
  'background_apps',
]

export default function BroadcastGuardCard() {
  const broadcastGuard = useAppStore((s) => s.broadcastGuard)
  const setBroadcastGuard = useAppStore((s) => s.setBroadcastGuard)
  const setShowBroadcastModal = useAppStore((s) => s.setShowBroadcastModal)

  const [checking, setChecking] = useState(false)
  const [checkPhase, setCheckPhase] = useState('')
  const [busyAction, setBusyAction] = useState<'toggle' | 'snapshot' | 'restore' | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const enabled = broadcastGuard.settings.enabled
  const report = broadcastGuard.lastReport
  const criticalDrifts = broadcastGuard.drifts.filter((drift) => drift.kind !== 'sample_rate_mismatch')
  const canRestore = criticalDrifts.some((drift) => drift.restorable)

  const handleToggleMode = async (nextEnabled: boolean) => {
    if (busyAction) return
    setBusyAction('toggle')
    setError(null)
    setNotice(null)
    try {
      const res = await window.api.broadcastGuard?.updateSettings({ enabled: nextEnabled })
      if (res?.success && res.data) {
        setBroadcastGuard(res.data)
      } else if (res?.error) {
        setError(res.error)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '방송인 모드 전환 실패')
    } finally {
      setBusyAction(null)
    }
  }

  const handleQuickHealthCheck = async () => {
    if (checking) return
    setChecking(true)
    setError(null)
    setNotice(null)
    try {
      setCheckPhase('마이크 입력 레벨 실측 중... (말씀해 보세요)')
      const micLevel = await measureMicrophoneLevel({ durationMs: 1400 })
      setCheckPhase('NVENC · 회선 · OBS · 오디오 점검 중...')
      const res = await window.api.broadcastGuard?.runHealthCheck(micLevel)
      if (!res?.success) {
        setError(res?.error ?? '방송 전 헬스체크에 실패했습니다.')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '방송 전 헬스체크 실패')
    } finally {
      setChecking(false)
      setCheckPhase('')
    }
  }

  const handleSaveBaseline = async () => {
    if (busyAction) return
    setBusyAction('snapshot')
    setError(null)
    setNotice(null)
    try {
      const res = await window.api.broadcastGuard?.saveBaseline()
      if (res?.success && res.data) {
        setBroadcastGuard(res.data)
        setNotice(res.message ?? '오디오 기준 스냅샷을 저장했습니다.')
      } else {
        setError(res?.error ?? '스냅샷 저장 실패')
      }
    } finally {
      setBusyAction(null)
    }
  }

  const handleRestoreBaseline = async () => {
    if (busyAction) return
    setBusyAction('restore')
    setError(null)
    setNotice(null)
    try {
      const res = await window.api.broadcastGuard?.restoreBaseline()
      if (res?.data) setBroadcastGuard(res.data)
      if (res?.success) {
        setNotice(res.message ?? '기본 오디오 장치를 복구했습니다.')
      } else {
        setError(res?.error ?? '오디오 복구에 실패했습니다.')
      }
    } finally {
      setBusyAction(null)
    }
  }

  if (!enabled) {
    return (
      <section className="diag-card broadcast-card broadcast-card-off">
        <div className="diag-card-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="broadcast-live-dot" style={{ background: '#64748b' }} />
            <span className="diag-card-title">방송인 전용 모드 · BROADCAST GUARD</span>
          </div>
          <button
            className="broadcast-enable-btn"
            onClick={() => handleToggleMode(true)}
            disabled={busyAction === 'toggle'}
          >
            {busyAction === 'toggle' ? '활성화 중...' : '모드 켜기'}
          </button>
        </div>
        <p className="broadcast-off-desc">
          방송 시작 전 원클릭 6대 점검(NVENC·지터·OBS 샘플레이트·마이크 레벨)과 오디오 장치 변경 자동 감지·원클릭 복구를 사용하세요.
        </p>
      </section>
    )
  }

  const overallStatus: BroadcastCheckStatus = criticalDrifts.length > 0
    ? 'fail'
    : report?.overallStatus ?? 'unknown'

  return (
    <section className="diag-card broadcast-card">
      <div className="diag-card-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span
            className="broadcast-live-dot"
            style={{ background: broadcastGuard.monitoringActive ? '#ef4444' : '#38bdf8' }}
          />
          <span className="diag-card-title">BROADCAST GUARD</span>
          {broadcastGuard.monitoringActive && (
            <span className="broadcast-guard-badge">상시 감시 중</span>
          )}
        </div>
        <span className="diag-status-pill" style={{ color: STATUS_COLOR[overallStatus] }}>
          <i style={{ background: STATUS_COLOR[overallStatus] }} />
          {criticalDrifts.length > 0
            ? `오디오 경고 ${criticalDrifts.length}`
            : report
              ? `${STATUS_LABEL[overallStatus]} ${report.score}점`
              : STATUS_LABEL.unknown}
        </span>
      </div>

      {/* 원클릭 방송 전 헬스체크 */}
      <button
        className="broadcast-check-cta"
        onClick={handleQuickHealthCheck}
        disabled={checking}
      >
        {checking ? checkPhase : '원클릭 방송 전 헬스체크 시작'}
      </button>

      {/* 6대 점검 미니 그리드 */}
      <div className="broadcast-mini-grid">
        {CHECK_KEYS.map((key) => {
          const item = report?.checks.find((check) => check.key === key)
          const status = item?.status ?? 'unknown'
          return (
            <div
              key={key}
              className="broadcast-mini-pill"
              title={item ? `${item.title}: ${item.summary} (${item.detail})` : `${SHORT_LABELS[key]} 미점검`}
              onClick={() => setShowBroadcastModal(true)}
            >
              <i style={{ background: STATUS_COLOR[status] }} />
              <span>{SHORT_LABELS[key]}</span>
            </div>
          )
        })}
      </div>

      {/* 오디오 가드 상태 요약 */}
      <div className="broadcast-audio-strip">
        <div className="broadcast-audio-meta">
          <strong>오디오 가드</strong>
          <span>
            {criticalDrifts.length > 0
              ? criticalDrifts[0].title
              : broadcastGuard.baseline
                ? `보호 중: ${broadcastGuard.baseline.defaultRecordingName ?? '마이크'} · ${broadcastGuard.baseline.defaultPlaybackName ?? '출력'}`
                : '기준 스냅샷 미저장 (무료 복구 지원)'}
          </span>
        </div>
        <div className="broadcast-audio-actions">
          {canRestore ? (
            <button
              className="diag-danger-button"
              onClick={handleRestoreBaseline}
              disabled={busyAction !== null}
            >
              {busyAction === 'restore' ? '복구 중...' : '원클릭 복구'}
            </button>
          ) : !broadcastGuard.baseline ? (
            <button
              className="diag-primary-button"
              onClick={handleSaveBaseline}
              disabled={busyAction !== null}
            >
              {busyAction === 'snapshot' ? '저장 중...' : '스냅샷 저장'}
            </button>
          ) : null}
          <button
            className="diag-outline-button"
            onClick={() => setShowBroadcastModal(true)}
          >
            상세 콘솔
          </button>
        </div>
      </div>

      {notice && <div className="diag-success">{notice}</div>}
      {error && <div className="diag-error">{error}</div>}
    </section>
  )
}
