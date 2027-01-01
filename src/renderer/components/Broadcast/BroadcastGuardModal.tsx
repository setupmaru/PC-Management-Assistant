import { useMemo, useState } from 'react'
import {
  AudioGuardPollIntervalSeconds,
  BroadcastCheckStatus,
  BroadcastHealthCheckReport,
} from '../../../shared/broadcast-guard'
import { useAppStore } from '../../store/appStore'
import { LiveMicSample, measureMicrophoneLevel } from '../../utils/micLevelProbe'

const STATUS_COLOR: Record<BroadcastCheckStatus, string> = {
  pass: '#22c55e',
  warn: '#f59e0b',
  fail: '#ef4444',
  unknown: '#64748b',
}

const STATUS_TEXT: Record<BroadcastCheckStatus, string> = {
  pass: '정상',
  warn: '주의',
  fail: '위험',
  unknown: '미확인',
}

function formatRate(hz: number | null | undefined): string {
  if (!hz) return '미확인'
  return `${(hz / 1000).toFixed(hz % 1000 === 0 ? 0 : 1)} kHz`
}

function buildAiDiagnosticPrompt(report: BroadcastHealthCheckReport): string {
  const issues = report.checks
    .filter((check) => check.status !== 'pass')
    .map((check) => `- [${check.status.toUpperCase()}] ${check.title}: ${check.summary} (${check.detail})`)
    .join('\n')

  if (!issues) {
    return `방금 방송 전 헬스체크를 실행해 ${report.score}점(전체 정상)이 나왔습니다. 현재 OBS와 오디오/GPU/네트워크 상태에서 추가로 방송 안정성을 더 높일 수 있는 체크포인트를 알려줘.`
  }

  return `방금 방송 전 헬스체크(점수 ${report.score}/100)에서 아래 문제가 감지되었습니다. 생방송 시작 전에 빠르게 해결할 수 있는 우선순위별 조치 방법을 단계별로 알려줘:\n${issues}`
}

export default function BroadcastGuardModal({ onClose }: { onClose: () => void }) {
  const broadcastGuard = useAppStore((s) => s.broadcastGuard)
  const setBroadcastGuard = useAppStore((s) => s.setBroadcastGuard)
  const setAudioGuardAlert = useAppStore((s) => s.setAudioGuardAlert)
  const currentUser = useAppStore((s) => s.currentUser)
  const setShowPricingModal = useAppStore((s) => s.setShowPricingModal)
  const setPendingChatPrompt = useAppStore((s) => s.setPendingChatPrompt)

  const [checking, setChecking] = useState(false)
  const [micTesting, setMicTesting] = useState(false)
  const [liveMic, setLiveMic] = useState<LiveMicSample | null>(null)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')

  const isPaid = currentUser?.plan === 'plus' || currentUser?.plan === 'pro'
  const report = broadcastGuard.lastReport
  const playbackDevices = useMemo(
    () => broadcastGuard.currentDevices.filter((d) => d.kind === 'playback'),
    [broadcastGuard.currentDevices],
  )
  const recordingDevices = useMemo(
    () => broadcastGuard.currentDevices.filter((d) => d.kind === 'recording'),
    [broadcastGuard.currentDevices],
  )
  const defaultPlayback = playbackDevices.find((d) => d.isDefault) ?? null
  const defaultRecording = recordingDevices.find((d) => d.isDefault) ?? null
  const criticalDrifts = broadcastGuard.drifts.filter((drift) => drift.kind !== 'sample_rate_mismatch')
  const canRestore = criticalDrifts.some((drift) => drift.restorable)

  const runHealthCheck = async () => {
    if (checking || micTesting) return
    setChecking(true)
    setError('')
    setNotice('')
    setLiveMic(null)
    try {
      const micLevel = await measureMicrophoneLevel({
        durationMs: 1600,
        onSample: (sample) => setLiveMic(sample),
      })
      const res = await window.api.broadcastGuard?.runHealthCheck(micLevel)
      if (!res?.success) {
        setError(res?.error ?? '방송 전 헬스체크 실행에 실패했습니다.')
      } else {
        setNotice('방송 전 6대 헬스체크가 완료되었습니다.')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '방송 전 헬스체크 실행 실패')
    } finally {
      setChecking(false)
      setLiveMic(null)
    }
  }

  const runMicOnlyCheck = async () => {
    if (checking || micTesting) return
    setMicTesting(true)
    setError('')
    setNotice('')
    setLiveMic(null)
    try {
      const micLevel = await measureMicrophoneLevel({
        durationMs: 1800,
        onSample: (sample) => setLiveMic(sample),
      })
      const res = await window.api.broadcastGuard?.runHealthCheck(micLevel)
      if (!res?.success) {
        setError(res?.error ?? '마이크 실측 반영에 실패했습니다.')
      } else {
        setNotice(`마이크 실측 완료: ${micLevel.message}`)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '마이크 레벨 측정 실패')
    } finally {
      setMicTesting(false)
      setLiveMic(null)
    }
  }

  const updateSettings = async (patch: Partial<typeof broadcastGuard.settings>) => {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await window.api.broadcastGuard?.updateSettings(patch)
      if (res?.data) setBroadcastGuard(res.data)
      if (!res?.success) {
        setError(res?.error ?? '설정을 저장하지 못했습니다.')
        if (res?.requiresSubscription) {
          setShowPricingModal(true)
        }
      } else {
        setNotice('방송인 모드 설정을 적용했습니다.')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '설정 변경 실패')
    } finally {
      setBusy(false)
    }
  }

  const handleSaveBaseline = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await window.api.broadcastGuard?.saveBaseline()
      if (res?.data) setBroadcastGuard(res.data)
      if (res?.success) {
        setAudioGuardAlert(null)
        setNotice(res.message ?? '오디오 기준 스냅샷을 저장했습니다.')
      } else {
        setError(res?.error ?? '기준 스냅샷 저장 실패')
      }
    } finally {
      setBusy(false)
    }
  }

  const handleClearBaseline = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await window.api.broadcastGuard?.clearBaseline()
      if (res?.data) setBroadcastGuard(res.data)
      if (res?.success) {
        setAudioGuardAlert(null)
        setNotice(res.message ?? '기준 스냅샷을 초기화했습니다.')
      } else {
        setError(res?.error ?? '스냅샷 초기화 실패')
      }
    } finally {
      setBusy(false)
    }
  }

  const handleRestoreBaseline = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await window.api.broadcastGuard?.restoreBaseline()
      if (res?.data) setBroadcastGuard(res.data)
      if (res?.success) {
        setAudioGuardAlert(null)
        setNotice(res.message ?? '기본 오디오 장치를 복구했습니다.')
      } else {
        setError(res?.error ?? '오디오 장치 복구에 실패했습니다.')
      }
    } finally {
      setBusy(false)
    }
  }

  const handleRefreshAudio = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const res = await window.api.broadcastGuard?.refreshAudio()
      if (res?.data) setBroadcastGuard(res.data)
      if (!res?.success) setError(res?.error ?? '오디오 장치 새로고침 실패')
    } finally {
      setBusy(false)
    }
  }

  const handleAskAi = () => {
    if (!isPaid) {
      setShowPricingModal(true)
      return
    }
    if (!report) return
    setPendingChatPrompt(buildAiDiagnosticPrompt(report))
    onClose()
  }

  const overallStatus = report?.overallStatus ?? 'unknown'
  const liveDbPercent = liveMic
    ? Math.max(2, Math.min(100, Math.round(((liveMic.peakDb + 70) / 70) * 100)))
    : 0

  return (
    <div className="diag-modal-backdrop" onClick={onClose}>
      <div className="diag-modal" onClick={(e) => e.stopPropagation()}>
        <div className="diag-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <strong>방송인 전용 모드 · Broadcast Guard</strong>
            {broadcastGuard.monitoringActive && (
              <span className="broadcast-guard-badge">오디오 가드 상시 감시 중</span>
            )}
          </div>
          <button onClick={onClose} aria-label="닫기">×</button>
        </div>

        <div className="diag-modal-scroll">
          {/* 상단 요약 배너 */}
          <div
            className="diag-summary-banner"
            style={{
              borderColor: `${STATUS_COLOR[overallStatus]}66`,
              background: `${STATUS_COLOR[overallStatus]}14`,
            }}
          >
            <strong style={{ color: STATUS_COLOR[overallStatus] }}>
              {report
                ? `${report.readyToStream ? '방송 준비 상태 양호' : '방송 시작 전 조치 필요'} (${report.score}/100점)`
                : '원클릭 방송 전 헬스체크를 실행해 방송 환경을 점검하세요'}
            </strong>
            <small>
              {report ? `최근 점검 ${new Date(report.checkedAt).toLocaleTimeString('ko-KR')}` : '아직 점검 기록 없음'}
            </small>
            <p>{report?.summary ?? 'NVENC/GPU 부하, 업로드 지터·패킷로스, 오디오 장치 누락, OBS↔Windows 샘플레이트, 마이크 입력 레벨, 백그라운드 앱을 한 번에 확인합니다.'}</p>

            <div className="diag-inline-controls" style={{ marginTop: 10 }}>
              <button
                className="broadcast-check-cta"
                style={{ width: 'auto', padding: '7px 14px' }}
                onClick={runHealthCheck}
                disabled={checking || micTesting}
              >
                {checking ? '점검 실행 중...' : '원클릭 방송 전 헬스체크'}
              </button>
              <button
                className="diag-outline-button"
                onClick={runMicOnlyCheck}
                disabled={checking || micTesting}
              >
                {micTesting ? '마이크 실측 중...' : '마이크 입력 레벨 실측'}
              </button>
              {report && (
                <button
                  className={isPaid ? 'diag-primary-button' : 'diag-warning-button'}
                  onClick={handleAskAi}
                >
                  {isPaid ? 'AI로 해결 방법 분석' : 'AI 방송 진단 (Plus/Pro)'}
                </button>
              )}
            </div>

            {liveMic && (
              <div className="broadcast-mic-meter-box">
                <div className="broadcast-mic-meter-labels">
                  <span>실시간 마이크 입력 측정 중 — 평소 방송 목소리로 말해보세요</span>
                  <strong>Peak {liveMic.peakDb.toFixed(1)} dBFS · RMS {liveMic.rmsDb.toFixed(1)} dBFS</strong>
                </div>
                <div className="broadcast-mic-meter-track">
                  <div
                    className="broadcast-mic-meter-fill"
                    style={{
                      width: `${liveDbPercent}%`,
                      background: liveMic.peakDb >= -1 ? '#ef4444' : liveMic.peakDb >= -26 ? '#22c55e' : '#f59e0b',
                    }}
                  />
                </div>
              </div>
            )}
          </div>

          {notice && <div className="diag-success">{notice}</div>}
          {error && <div className="diag-error">{error}</div>}

          {/* 6대 방송 전 헬스체크 */}
          <section className="diag-modal-section">
            <div className="diag-section-title-row">
              <h3>방송 시작 전 6대 헬스체크</h3>
              <span className="diag-help">
                OBS {broadcastGuard.obsConfig.detected ? `감지됨 (${broadcastGuard.obsConfig.profileName ?? '기본'} · ${formatRate(broadcastGuard.obsConfig.sampleRateHz)})` : '미감지'}
              </span>
            </div>

            {report ? (
              <div className="broadcast-check-list">
                {report.checks.map((check) => (
                  <article key={check.key} className="broadcast-check-card">
                    <div className="broadcast-check-card-head">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                        <i className="broadcast-check-dot" style={{ background: STATUS_COLOR[check.status] }} />
                        <strong>{check.title}</strong>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        {check.metricLabel && <span className="broadcast-metric-chip">{check.metricLabel}</span>}
                        <span className="diag-status-pill" style={{ color: STATUS_COLOR[check.status] }}>
                          {STATUS_TEXT[check.status]}
                        </span>
                      </div>
                    </div>
                    <p className="broadcast-check-summary">{check.summary}</p>
                    <p className="broadcast-check-detail">{check.detail}</p>
                    {check.actionHint && (
                      <p className="broadcast-check-hint">조치 가이드: {check.actionHint}</p>
                    )}
                  </article>
                ))}
              </div>
            ) : (
              <p className="diag-empty">상단의 "원클릭 방송 전 헬스체크" 버튼을 눌러 6개 항목을 실측하세요.</p>
            )}

            {report && report.heavyBackgroundApps.length > 0 && (
              <div className="broadcast-heavy-apps">
                <strong>리소스 점유 백그라운드 앱 ({report.heavyBackgroundApps.length}개)</strong>
                {report.heavyBackgroundApps.map((appItem) => (
                  <div key={`${appItem.pid}-${appItem.name}`} className="broadcast-heavy-app-row">
                    <span>{appItem.name} (PID {appItem.pid})</span>
                    <small>{appItem.reason}</small>
                    <b>CPU {appItem.cpu}% · {appItem.memMb} MB</b>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* 오디오 가드 섹션 */}
          <section className="diag-modal-section">
            <div className="diag-section-title-row">
              <h3>오디오 가드 (AUDIO GUARD)</h3>
              <div className="diag-inline-controls">
                <button className="diag-muted-button" onClick={handleRefreshAudio} disabled={busy}>
                  장치 새로고침
                </button>
                <button className="diag-primary-button" onClick={handleSaveBaseline} disabled={busy}>
                  기준 스냅샷 저장 (무료)
                </button>
                {broadcastGuard.baseline && (
                  <button className="diag-muted-button" onClick={handleClearBaseline} disabled={busy}>
                    스냅샷 초기화
                  </button>
                )}
              </div>
            </div>

            {!broadcastGuard.platformSupported && (
              <div className="diag-help">
                Windows CoreAudio 자동 장치 복구는 Windows 환경에서 지원됩니다. 현재 플랫폼에서는 점검 리포트와 마이크 레벨 실측 기능을 사용할 수 있습니다.
              </div>
            )}

            {/* 현재 vs 저장된 스냅샷 비교 */}
            <div className="broadcast-baseline-grid">
              <div className="broadcast-baseline-box">
                <span>현재 기본 오디오</span>
                <strong>출력: {defaultPlayback ? `${defaultPlayback.name} (${formatRate(defaultPlayback.sampleRateHz)})` : '없음'}</strong>
                <strong>입력: {defaultRecording ? `${defaultRecording.name} (${formatRate(defaultRecording.sampleRateHz)})` : '없음'}</strong>
              </div>
              <div className="broadcast-baseline-box">
                <span>
                  저장된 기준 스냅샷
                  {broadcastGuard.baseline ? ` (${new Date(broadcastGuard.baseline.savedAt).toLocaleString('ko-KR')})` : ''}
                </span>
                {broadcastGuard.baseline ? (
                  <>
                    <strong>출력: {broadcastGuard.baseline.defaultPlaybackName ?? '없음'} ({formatRate(broadcastGuard.baseline.defaultPlaybackSampleRateHz)})</strong>
                    <strong>입력: {broadcastGuard.baseline.defaultRecordingName ?? '없음'} ({formatRate(broadcastGuard.baseline.defaultRecordingSampleRateHz)})</strong>
                  </>
                ) : (
                  <p className="diag-help">아직 기준 스냅샷이 없습니다. 정상 방송 세팅 상태에서 "기준 스냅샷 저장"을 눌러두세요.</p>
                )}
              </div>
            </div>

            {/* 감지된 오디오 변경 경고 + 원클릭 복구 */}
            {broadcastGuard.drifts.length > 0 && (
              <div className="broadcast-drift-box">
                <div className="diag-section-title-row">
                  <strong style={{ color: '#fca5a5', fontSize: 11 }}>
                    감지된 오디오 변경 / 불일치 ({broadcastGuard.drifts.length}건)
                  </strong>
                  {canRestore && (
                    <button
                      className="diag-danger-button"
                      onClick={handleRestoreBaseline}
                      disabled={busy}
                    >
                      저장된 방송 장치로 원클릭 복구
                    </button>
                  )}
                </div>
                {broadcastGuard.drifts.map((drift) => (
                  <div key={drift.id} className="broadcast-drift-row">
                    <b>{drift.title}</b>
                    <span>{drift.message}</span>
                  </div>
                ))}
              </div>
            )}

            {/* 상시 감시 설정 (구독 연동) */}
            <div className="broadcast-guard-settings">
              <div className="diag-setting-row">
                <span>
                  오디오 장치 변경 상시 감시 + 즉시 알림
                  <em className="pro-label">PLUS / PRO</em>
                </span>
                <input
                  type="checkbox"
                  checked={broadcastGuard.settings.audioGuardMonitoring}
                  disabled={busy}
                  onChange={(e) => updateSettings({ audioGuardMonitoring: e.target.checked })}
                />
              </div>

              <div className="diag-setting-row">
                <span>
                  OBS 실행 감지 시 자동 방송 전 헬스체크
                  <em className="pro-label">PLUS / PRO</em>
                </span>
                <input
                  type="checkbox"
                  checked={broadcastGuard.settings.autoCheckOnObsLaunch}
                  disabled={busy}
                  onChange={(e) => updateSettings({ autoCheckOnObsLaunch: e.target.checked })}
                />
              </div>

              <div className="diag-setting-row">
                <span>오디오 가드 감시 주기</span>
                <select
                  value={broadcastGuard.settings.pollIntervalSeconds}
                  disabled={busy}
                  onChange={(e) => updateSettings({
                    pollIntervalSeconds: Number(e.target.value) as AudioGuardPollIntervalSeconds,
                  })}
                >
                  <option value={5}>5초마다</option>
                  <option value={10}>10초마다 (권장)</option>
                  <option value={15}>15초마다</option>
                  <option value={30}>30초마다</option>
                </select>
              </div>

              <div className="diag-setting-row">
                <span>Windows 데스크톱 즉시 알림 표시</span>
                <input
                  type="checkbox"
                  checked={broadcastGuard.settings.desktopNotifications}
                  disabled={busy}
                  onChange={(e) => updateSettings({ desktopNotifications: e.target.checked })}
                />
              </div>

              {!isPaid && (
                <div className="broadcast-upsell-row">
                  <span>
                    스냅샷 저장·원클릭 복구와 수동 헬스체크는 무료로 제공됩니다. 생방송 중 USB 재연결/업데이트 사고를 실시간으로 막으려면 Plus 또는 Pro로 업그레이드하세요.
                  </span>
                  <button
                    className="diag-warning-button"
                    onClick={() => setShowPricingModal(true)}
                  >
                    구독 플랜 보기
                  </button>
                </div>
              )}
            </div>

            {/* 연결된 오디오 장치 목록 */}
            {broadcastGuard.currentDevices.length > 0 && (
              <div className="broadcast-device-table">
                <div className="table-head">
                  <span>구분</span>
                  <span>장치명</span>
                  <span>샘플레이트</span>
                  <span>상태</span>
                </div>
                {broadcastGuard.currentDevices.map((device) => (
                  <div key={device.id}>
                    <span>{device.kind === 'playback' ? '출력' : '입력'}</span>
                    <strong>
                      {device.name}
                      {device.isDefault && <em className="broadcast-default-tag">기본</em>}
                    </strong>
                    <span>{formatRate(device.sampleRateHz)}</span>
                    <span style={{ color: device.state === 'active' ? '#4ade80' : '#f87171' }}>
                      {device.state === 'active' ? '연결됨' : device.state === 'unplugged' ? '연결 해제' : device.state === 'disabled' ? '비활성' : '미확인'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  )
}
