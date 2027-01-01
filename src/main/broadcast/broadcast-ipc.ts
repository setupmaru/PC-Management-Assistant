import { app, BrowserWindow, IpcMain } from 'electron'
import {
  BroadcastGuardActionResult,
  BroadcastGuardSettings,
  BroadcastGuardState,
  BroadcastHealthCheckReport,
  MicLevelMeasurement,
  MicLevelStatus,
} from '../../shared/broadcast-guard'
import { DataCollectorService } from '../collectors'
import { BroadcastGuardService } from './broadcast-guard'

type AuthenticatedFetch = (path: string, options?: RequestInit) => Promise<Response>

const VALID_MIC_STATUSES = new Set<MicLevelStatus>([
  'ok',
  'too_quiet',
  'silent',
  'clipping',
  'permission_denied',
  'no_device',
  'unmeasured',
])

function sanitizeMicLevel(raw: unknown): MicLevelMeasurement | null {
  if (!raw || typeof raw !== 'object') return null
  const input = raw as Partial<MicLevelMeasurement>
  const status = typeof input.status === 'string' && VALID_MIC_STATUSES.has(input.status as MicLevelStatus)
    ? (input.status as MicLevelStatus)
    : 'unmeasured'

  const rmsDb = typeof input.rmsDb === 'number' && Number.isFinite(input.rmsDb)
    ? Math.max(-120, Math.min(6, Number(input.rmsDb.toFixed(1))))
    : null
  const peakDb = typeof input.peakDb === 'number' && Number.isFinite(input.peakDb)
    ? Math.max(-120, Math.min(6, Number(input.peakDb.toFixed(1))))
    : null

  return {
    measuredAt: typeof input.measuredAt === 'number' && Number.isFinite(input.measuredAt)
      ? input.measuredAt
      : Date.now(),
    deviceLabel: typeof input.deviceLabel === 'string' ? input.deviceLabel.slice(0, 160) : null,
    rmsDb,
    peakDb,
    status,
    message: typeof input.message === 'string' ? input.message.slice(0, 300) : '',
  }
}

async function hasPaidBroadcastAccess(authenticatedFetch: AuthenticatedFetch): Promise<{ allowed: boolean; error?: string }> {
  try {
    const res = await authenticatedFetch('/subscription/status')
    const status = await res.json().catch(() => ({})) as { plan?: string; error?: string }
    if (!res.ok) {
      return { allowed: false, error: status.error ?? '구독 상태를 확인하지 못했습니다.' }
    }
    const allowed = status.plan === 'plus' || status.plan === 'pro'
    return {
      allowed,
      error: allowed
        ? undefined
        : '상시 오디오 가드 감시와 OBS 자동 점검은 Plus 또는 Pro 플랜에서 이용할 수 있습니다. (스냅샷 저장·원클릭 복구는 무료 제공)',
    }
  } catch (err) {
    return {
      allowed: false,
      error: err instanceof Error ? err.message : '구독 상태를 확인하지 못했습니다.',
    }
  }
}

export function registerBroadcastGuardIpc(
  ipcMain: Pick<IpcMain, 'handle'>,
  win: BrowserWindow,
  collector: DataCollectorService,
  authenticatedFetch: AuthenticatedFetch,
  service = new BroadcastGuardService(),
): BroadcastGuardService {
  service.initialize(win, collector)

  if (typeof app?.once === 'function') {
    app.once('will-quit', () => {
      service.destroy()
    })
  }

  ipcMain.handle('broadcast:getState', async (): Promise<BroadcastGuardActionResult<BroadcastGuardState>> => {
    try {
      const state = service.getState()
      if (state.settings.enabled && state.lastAudioCheckedAt === null) {
        return { success: true, data: await service.refreshAudioDevices(false) }
      }
      return { success: true, data: state }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle(
    'broadcast:updateSettings',
    async (_event, patch: Partial<BroadcastGuardSettings>): Promise<BroadcastGuardActionResult<BroadcastGuardState>> => {
      try {
        const input = (patch && typeof patch === 'object') ? patch : {}
        const requestsPaidMonitoring = input.audioGuardMonitoring === true || input.autoCheckOnObsLaunch === true
        if (requestsPaidMonitoring) {
          const access = await hasPaidBroadcastAccess(authenticatedFetch)
          if (!access.allowed) {
            return {
              success: false,
              requiresSubscription: true,
              error: access.error,
              data: service.getState(),
            }
          }
        }
        const next = await service.updateSettings(input)
        return { success: true, data: next }
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle(
    'broadcast:runHealthCheck',
    async (_event, rawMicLevel?: unknown): Promise<BroadcastGuardActionResult<BroadcastHealthCheckReport>> => {
      try {
        const report = await service.runHealthCheck(sanitizeMicLevel(rawMicLevel))
        return { success: true, data: report }
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  )

  ipcMain.handle('broadcast:refreshAudio', async (): Promise<BroadcastGuardActionResult<BroadcastGuardState>> => {
    try {
      return { success: true, data: await service.refreshAudioDevices(false) }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('broadcast:saveBaseline', async (): Promise<BroadcastGuardActionResult<BroadcastGuardState>> => {
    try {
      const next = await service.saveAudioBaseline()
      return {
        success: true,
        data: next,
        message: '현재 기본 오디오 장치와 OBS 설정을 기준 스냅샷으로 저장했습니다.',
      }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('broadcast:clearBaseline', async (): Promise<BroadcastGuardActionResult<BroadcastGuardState>> => {
    try {
      return {
        success: true,
        data: service.clearAudioBaseline(),
        message: '저장된 오디오 기준 스냅샷을 초기화했습니다.',
      }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('broadcast:restoreBaseline', async (): Promise<BroadcastGuardActionResult<BroadcastGuardState>> => {
    try {
      const result = await service.restoreAudioBaseline()
      return {
        success: true,
        data: result.state,
        message: result.message,
      }
    } catch (err) {
      return {
        success: false,
        data: service.getState(),
        error: err instanceof Error ? err.message : String(err),
      }
    }
  })

  return service
}
