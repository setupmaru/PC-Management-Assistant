import { useEffect } from 'react'
import { useAppStore } from '../store/appStore'

export function useSystemMetrics() {
  const {
    setMetrics,
    setProcesses,
    setEventLog,
    setWindowsUpdate,
    setBroadcastGuard,
    setAudioGuardAlert,
  } = useAppStore()

  useEffect(() => {
    // 초기 스냅샷 로드
    window.api.getLastSnapshot().then((res: any) => {
      if (res.success && res.data) {
        if (res.data.metrics) setMetrics(res.data.metrics)
        if (res.data.processes) setProcesses(res.data.processes)
        if (res.data.events) setEventLog(res.data.events)
        if (res.data.windowsUpdate) setWindowsUpdate(res.data.windowsUpdate)
      }
    })

    window.api.broadcastGuard?.getState().then((res) => {
      if (res.success && res.data) {
        setBroadcastGuard(res.data)
      }
    }).catch(() => {})

    // 실시간 업데이트 구독
    const unsubMetrics = window.api.onMetricsUpdate((data) => {
      setMetrics(data.metrics)
    })

    const unsubProcesses = window.api.onProcessesUpdate((processes) => {
      setProcesses(processes)
    })

    const unsubEvents = window.api.onEventsUpdate((events) => {
      setEventLog(events)
    })

    const unsubWindowsUpdate = window.api.onWindowsUpdateUpdate((data) => {
      setWindowsUpdate(data)
    })

    const unsubBroadcastState = window.api.broadcastGuard?.onStateUpdate((state) => {
      setBroadcastGuard(state)
      const hasCriticalDrift = state.drifts.some((drift) => drift.kind !== 'sample_rate_mismatch')
      if (!hasCriticalDrift) {
        setAudioGuardAlert(null)
      }
    })

    const unsubAudioAlert = window.api.broadcastGuard?.onAudioAlert((alert) => {
      setAudioGuardAlert(alert)
    })

    return () => {
      unsubMetrics()
      unsubProcesses()
      unsubEvents()
      unsubWindowsUpdate()
      unsubBroadcastState?.()
      unsubAudioAlert?.()
    }
  }, [
    setMetrics,
    setProcesses,
    setEventLog,
    setWindowsUpdate,
    setBroadcastGuard,
    setAudioGuardAlert,
  ])
}
