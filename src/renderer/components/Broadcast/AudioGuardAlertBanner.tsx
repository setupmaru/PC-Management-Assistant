import { useState } from 'react'
import { useAppStore } from '../../store/appStore'

export default function AudioGuardAlertBanner() {
  const broadcastGuard = useAppStore((s) => s.broadcastGuard)
  const audioGuardAlert = useAppStore((s) => s.audioGuardAlert)
  const setBroadcastGuard = useAppStore((s) => s.setBroadcastGuard)
  const setAudioGuardAlert = useAppStore((s) => s.setAudioGuardAlert)
  const setShowBroadcastModal = useAppStore((s) => s.setShowBroadcastModal)

  const [restoring, setRestoring] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)

  const criticalDrifts = broadcastGuard.drifts.filter((drift) => drift.kind !== 'sample_rate_mismatch')
  const drifts = criticalDrifts.length > 0 ? criticalDrifts : (audioGuardAlert?.drifts ?? [])

  if (!broadcastGuard.settings.enabled || drifts.length === 0) return null

  const primary = drifts[0]
  const canRestore = drifts.some((drift) => drift.restorable)

  const handleRestore = async () => {
    if (restoring) return
    setRestoring(true)
    setFeedback(null)
    try {
      const res = await window.api.broadcastGuard?.restoreBaseline()
      if (res?.data) setBroadcastGuard(res.data)
      if (res?.success) {
        setAudioGuardAlert(null)
      } else {
        setFeedback(res?.error ?? '오디오 장치 복구에 실패했습니다.')
      }
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : '오디오 장치 복구에 실패했습니다.')
    } finally {
      setRestoring(false)
    }
  }

  return (
    <div style={styles.banner} role="alert">
      <div style={styles.left}>
        <span style={styles.badge}>AUDIO GUARD</span>
        <span style={styles.text}>
          <strong>{primary.title}</strong> — {primary.message}
          {drifts.length > 1 ? ` (외 ${drifts.length - 1}건)` : ''}
          {feedback ? ` · ${feedback}` : ''}
        </span>
      </div>
      <div style={styles.actions}>
        {canRestore && (
          <button
            style={styles.restoreBtn}
            onClick={handleRestore}
            disabled={restoring}
          >
            {restoring ? '복구 중...' : '원클릭 복구'}
          </button>
        )}
        <button
          style={styles.detailBtn}
          onClick={() => setShowBroadcastModal(true)}
        >
          상세 보기
        </button>
      </div>
    </div>
  )
}

const styles: Record<string, React.CSSProperties> = {
  banner: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    padding: '8px 16px',
    background: 'rgba(239,68,68,0.14)',
    borderBottom: '1px solid rgba(239,68,68,0.45)',
    flexShrink: 0,
  },
  left: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    minWidth: 0,
    flex: 1,
  },
  badge: {
    fontSize: 9,
    fontWeight: 800,
    letterSpacing: '0.08em',
    color: '#fecaca',
    background: 'rgba(239,68,68,0.35)',
    border: '1px solid rgba(248,113,113,0.6)',
    borderRadius: 4,
    padding: '2px 6px',
    flexShrink: 0,
  },
  text: {
    fontSize: 12,
    color: '#fee2e2',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap' as const,
  },
  actions: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
  },
  restoreBtn: {
    background: '#ef4444',
    border: '1px solid #f87171',
    borderRadius: 5,
    color: '#fff',
    fontSize: 11,
    fontWeight: 700,
    padding: '4px 10px',
    cursor: 'pointer',
    fontFamily: 'inherit',
  },
  detailBtn: {
    background: 'rgba(15,23,42,0.55)',
    border: '1px solid rgba(248,113,113,0.4)',
    borderRadius: 5,
    color: '#fecaca',
    fontSize: 11,
    fontWeight: 600,
    padding: '4px 9px',
    cursor: 'pointer',
    fontFamily: 'inherit',
  },
}
