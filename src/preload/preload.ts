import { contextBridge, ipcRenderer } from 'electron'
import type { AccountSettingsResult, ChatModel } from '../shared/account-settings'
import type {
  AudioGuardAlertPayload,
  BroadcastGuardActionResult,
  BroadcastGuardSettings,
  BroadcastGuardState,
  BroadcastHealthCheckReport,
  MicLevelMeasurement,
} from '../shared/broadcast-guard'
import { ChatSendPayload } from '../shared/chat'
import { AppUpdateState } from '../shared/updater'
import { EventAutoRepairState } from '../shared/event-repair'
import {
  BootOptimizationSnapshot,
  DiagnosticsResult,
  NetworkHealthSnapshot,
  NetworkMonitorSettings,
} from '../shared/diagnostics'

export interface SystemMetricsUpdate {
  metrics: {
    cpu: {
      usage: number
      cores: number
      performanceCores?: number
      efficiencyCores?: number
      speed: number
      model?: string
      temperature?: number
    }
    gpu: {
      usage: number | null
      model: string
      vendor?: string
      memoryTotalMb?: number
      memoryUsedMb?: number
      temperature?: number
    } | null
    memory: { total: number; used: number; free: number; usagePercent: number }
    disks: { mount: string; fs: string; size: number; used: number; usagePercent: number }[]
    network: { iface: string; rxSec: number; txSec: number }[]
    timestamp: number
  }
  processes: { pid: number; name: string; cpu: number; mem: number; memRss: number }[]
}

export interface StreamChunk {
  text: string
  done: boolean
}

export interface WindowsUpdateConflictPrompt {
  sessionId: string
  question: string
}

export interface ConflictEvidence {
  source: string
  title: string
  snippet: string
  url: string
}

export interface ConflictResult {
  risk: 'high' | 'possible' | 'none'
  summary: string
  matchedUpdates: { title: string; severity: string }[]
  evidence: ConflictEvidence[]
  searchedAt: number
}

export interface SystemMaintenanceStep {
  key: 'memory' | 'startup' | 'disk' | 'network' | 'dcom' | 'windowsUpdate'
  title: string
  status: 'success' | 'warning' | 'error'
  detail: string
}

export interface SystemMaintenanceReport {
  startedAt: number
  finishedAt: number
  steps: SystemMaintenanceStep[]
  summary: string
}

export interface EventLogUpdate {
  events: {
    TimeCreated: string
    Id: number
    LevelDisplayName: string
    ProviderName: string
    Message: string
  }[]
  error?: string
  hasSecurityLog: boolean
  autoRepair: EventAutoRepairState
}

export interface WindowsUpdateUpdate {
  count: number
  updates: { Title: string; Severity: string }[]
  error?: string
  checkedAt: number
  isChecking: boolean
}

export interface User {
  id: string
  email: string
  plan: 'free' | 'plus' | 'pro'
}

export interface AuthConnectionInfo {
  reachable: boolean
  apiRunning: boolean
  databaseRunning: boolean
  activeBase: string
  triedBases: string[]
  error?: string
}

export interface SubscriptionStatus {
  plan: 'free' | 'plus' | 'pro'
  status: string | null
  periodEnd: string | null
  cancelAtPeriodEnd: boolean
}

export interface UpdateApplyResult {
  success: boolean
  error?: string
}

const api = {
  platform: process.platform,

  auth: {
    login: (email: string, password: string) =>
      ipcRenderer.invoke('auth:login', email, password) as Promise<{
        success: boolean
        user?: User
        error?: string
        verificationRequired?: boolean
        email?: string
      }>,
    register: (email: string, password: string) =>
      ipcRenderer.invoke('auth:register', email, password) as Promise<{
        success: boolean
        user?: User
        error?: string
        verificationRequired?: boolean
        email?: string
        message?: string
      }>,
    verifyEmail: (email: string, code: string) =>
      ipcRenderer.invoke('auth:verifyEmail', email, code) as Promise<{
        success: boolean
        user?: User
        error?: string
      }>,
    resendVerification: (email: string) =>
      ipcRenderer.invoke('auth:resendVerification', email) as Promise<{
        success: boolean
        message?: string
        error?: string
        retryAfterSeconds?: number
      }>,
    requestPasswordReset: (email: string) =>
      ipcRenderer.invoke('auth:requestPasswordReset', email) as Promise<{
        success: boolean
        message?: string
        error?: string
      }>,
    resetPassword: (email: string, code: string, newPassword: string) =>
      ipcRenderer.invoke('auth:resetPassword', email, code, newPassword) as Promise<{
        success: boolean
        message?: string
        error?: string
      }>,
    refreshToken: () =>
      ipcRenderer.invoke('auth:refreshToken') as Promise<{
        success: boolean
        user?: User
      }>,
    logout: () =>
      ipcRenderer.invoke('auth:logout') as Promise<{ success: boolean }>,
    getConnectionInfo: () =>
      ipcRenderer.invoke('auth:getConnectionInfo') as Promise<AuthConnectionInfo>,
  },

  accountSettings: {
    get: () => ipcRenderer.invoke('accountSettings:get') as Promise<AccountSettingsResult>,
    update: (chatModel: ChatModel) => ipcRenderer.invoke('accountSettings:update', chatModel) as Promise<AccountSettingsResult>,
  },

  subscription: {
    getStatus: () =>
      ipcRenderer.invoke('subscription:getStatus') as Promise<{
        success: boolean
        data?: SubscriptionStatus
        error?: string
      }>,
    openCheckout: (plan: 'plus' | 'pro') =>
      ipcRenderer.invoke('subscription:openCheckout', plan) as Promise<{
        success: boolean
        renewed?: boolean
        status?: SubscriptionStatus | null
        error?: string
      }>,
    chatUse: () =>
      ipcRenderer.invoke('subscription:chatUse') as Promise<{
        allowed: boolean
        remaining: number
        error?: string
      }>,
    cancel: () =>
      ipcRenderer.invoke('subscription:cancel') as Promise<{
        success: boolean
        error?: string
      }>,
  },

  sendMessage: (payload: ChatSendPayload) => ipcRenderer.invoke('chat:sendMessage', payload),
  clearHistory: () => ipcRenderer.invoke('chat:clearHistory'),

  getSnapshot: () => ipcRenderer.invoke('system:getSnapshot'),
  getLastSnapshot: () => ipcRenderer.invoke('system:getLastSnapshot'),
  checkWindowsUpdates: () => ipcRenderer.invoke('system:checkWindowsUpdates'),
  runMaintenance: () =>
    ipcRenderer.invoke('system:runMaintenance') as Promise<{
      success: boolean
      data?: SystemMaintenanceReport
      error?: string
    }>,
  getLastMaintenanceReport: () =>
    ipcRenderer.invoke('system:getLastMaintenanceReport') as Promise<{
      success: boolean
      data?: SystemMaintenanceReport | null
      error?: string
    }>,
  startWindowsUpdateConflictFlow: () =>
    ipcRenderer.invoke('system:startWindowsUpdateConflictFlow') as Promise<{
      success: boolean
      sessionId?: string
      error?: string
    }>,
  submitAudioInterfaceAnswer: (sessionId: string, audioInterface: string) =>
    ipcRenderer.invoke('system:submitAudioInterfaceAnswer', sessionId, audioInterface) as Promise<{
      success: boolean
      result?: ConflictResult
      error?: string
    }>,

  events: {
    setAutoRepairEnabled: (enabled: boolean) =>
      ipcRenderer.invoke('events:setAutoRepairEnabled', enabled) as Promise<DiagnosticsResult<EventAutoRepairState>>,
    runAutoRepair: () =>
      ipcRenderer.invoke('events:runAutoRepair') as Promise<DiagnosticsResult<EventAutoRepairState>>,
  },

  diagnostics: {
    getNetworkHealth: () =>
      ipcRenderer.invoke('diagnostics:getNetworkHealth') as Promise<DiagnosticsResult<NetworkHealthSnapshot | null>>,
    measureNetworkNow: () =>
      ipcRenderer.invoke('diagnostics:measureNetworkNow') as Promise<DiagnosticsResult<NetworkHealthSnapshot>>,
    updateNetworkSettings: (settings: Partial<NetworkMonitorSettings>) =>
      ipcRenderer.invoke('diagnostics:updateNetworkSettings', settings) as Promise<DiagnosticsResult<NetworkHealthSnapshot>>,
    clearNetworkHistory: () =>
      ipcRenderer.invoke('diagnostics:clearNetworkHistory') as Promise<DiagnosticsResult<NetworkHealthSnapshot | null>>,
    saveNetworkReport: (days: number) =>
      ipcRenderer.invoke('diagnostics:saveNetworkReport', days) as Promise<DiagnosticsResult<never>>,
    getBootOptimization: () =>
      ipcRenderer.invoke('diagnostics:getBootOptimization') as Promise<DiagnosticsResult<BootOptimizationSnapshot | null>>,
    refreshBootOptimization: (elevated = false) =>
      ipcRenderer.invoke('diagnostics:refreshBootOptimization', elevated) as Promise<DiagnosticsResult<BootOptimizationSnapshot>>,
    setRestorePointAutoCreate: (enabled: boolean) =>
      ipcRenderer.invoke('diagnostics:setRestorePointAutoCreate', enabled) as Promise<DiagnosticsResult<BootOptimizationSnapshot | null>>,
    createRestorePoint: () =>
      ipcRenderer.invoke('diagnostics:createRestorePoint') as Promise<DiagnosticsResult<never>>,
    disableStartupItem: (itemId: string) =>
      ipcRenderer.invoke('diagnostics:disableStartupItem', itemId) as Promise<DiagnosticsResult<BootOptimizationSnapshot>>,
    restoreStartupChange: (changeId: string) =>
      ipcRenderer.invoke('diagnostics:restoreStartupChange', changeId) as Promise<DiagnosticsResult<BootOptimizationSnapshot>>,
    restoreAllStartupChanges: () =>
      ipcRenderer.invoke('diagnostics:restoreAllStartupChanges') as Promise<DiagnosticsResult<BootOptimizationSnapshot>>,
    saveBootReport: () =>
      ipcRenderer.invoke('diagnostics:saveBootReport') as Promise<DiagnosticsResult<never>>,
    onNetworkUpdate: (cb: (snapshot: NetworkHealthSnapshot) => void) => {
      const handler = (_: Electron.IpcRendererEvent, snapshot: NetworkHealthSnapshot) => cb(snapshot)
      ipcRenderer.on('diagnostics:networkUpdate', handler)
      return () => ipcRenderer.removeListener('diagnostics:networkUpdate', handler)
    },
    onBootUpdate: (cb: (snapshot: BootOptimizationSnapshot) => void) => {
      const handler = (_: Electron.IpcRendererEvent, snapshot: BootOptimizationSnapshot) => cb(snapshot)
      ipcRenderer.on('diagnostics:bootUpdate', handler)
      return () => ipcRenderer.removeListener('diagnostics:bootUpdate', handler)
    },
  },

  onMetricsUpdate: (cb: (data: Pick<SystemMetricsUpdate, 'metrics'>) => void) => {
    const handler = (_: Electron.IpcRendererEvent, data: Pick<SystemMetricsUpdate, 'metrics'>) => cb(data)
    ipcRenderer.on('system:metricsUpdate', handler)
    return () => ipcRenderer.removeListener('system:metricsUpdate', handler)
  },

  onProcessesUpdate: (cb: (data: SystemMetricsUpdate['processes']) => void) => {
    const handler = (_: Electron.IpcRendererEvent, data: SystemMetricsUpdate['processes']) => cb(data)
    ipcRenderer.on('system:processesUpdate', handler)
    return () => ipcRenderer.removeListener('system:processesUpdate', handler)
  },

  onEventsUpdate: (cb: (data: EventLogUpdate) => void) => {
    const handler = (_: Electron.IpcRendererEvent, data: EventLogUpdate) => cb(data)
    ipcRenderer.on('system:eventsUpdate', handler)
    return () => ipcRenderer.removeListener('system:eventsUpdate', handler)
  },

  onWindowsUpdateUpdate: (cb: (data: WindowsUpdateUpdate) => void) => {
    const handler = (_: Electron.IpcRendererEvent, data: WindowsUpdateUpdate) => cb(data)
    ipcRenderer.on('system:windowsUpdateUpdate', handler)
    return () => ipcRenderer.removeListener('system:windowsUpdateUpdate', handler)
  },

  onStreamChunk: (cb: (chunk: StreamChunk) => void) => {
    const handler = (_: Electron.IpcRendererEvent, chunk: StreamChunk) => cb(chunk)
    ipcRenderer.on('chat:streamChunk', handler)
    return () => ipcRenderer.removeListener('chat:streamChunk', handler)
  },

  onWindowsUpdateConflictPrompt: (cb: (data: WindowsUpdateConflictPrompt) => void) => {
    const handler = (_: Electron.IpcRendererEvent, data: WindowsUpdateConflictPrompt) => cb(data)
    ipcRenderer.on('chat:windowsUpdateConflictPrompt', handler)
    return () => ipcRenderer.removeListener('chat:windowsUpdateConflictPrompt', handler)
  },

  updater: {
    getState: () =>
      ipcRenderer.invoke('updater:getState') as Promise<AppUpdateState>,
    check: () =>
      ipcRenderer.invoke('updater:check') as Promise<UpdateApplyResult>,
    apply: () =>
      ipcRenderer.invoke('updater:apply') as Promise<UpdateApplyResult>,
    onStateChange: (cb: (state: AppUpdateState) => void) => {
      const handler = (_: Electron.IpcRendererEvent, state: AppUpdateState) => cb(state)
      ipcRenderer.on('app:updateState', handler)
      return () => ipcRenderer.removeListener('app:updateState', handler)
    },
  },

  broadcastGuard: {
    getState: () =>
      ipcRenderer.invoke('broadcast:getState') as Promise<BroadcastGuardActionResult<BroadcastGuardState>>,
    updateSettings: (settings: Partial<BroadcastGuardSettings>) =>
      ipcRenderer.invoke('broadcast:updateSettings', settings) as Promise<BroadcastGuardActionResult<BroadcastGuardState>>,
    runHealthCheck: (micLevel?: MicLevelMeasurement | null) =>
      ipcRenderer.invoke('broadcast:runHealthCheck', micLevel ?? null) as Promise<BroadcastGuardActionResult<BroadcastHealthCheckReport>>,
    refreshAudio: () =>
      ipcRenderer.invoke('broadcast:refreshAudio') as Promise<BroadcastGuardActionResult<BroadcastGuardState>>,
    saveBaseline: () =>
      ipcRenderer.invoke('broadcast:saveBaseline') as Promise<BroadcastGuardActionResult<BroadcastGuardState>>,
    clearBaseline: () =>
      ipcRenderer.invoke('broadcast:clearBaseline') as Promise<BroadcastGuardActionResult<BroadcastGuardState>>,
    restoreBaseline: () =>
      ipcRenderer.invoke('broadcast:restoreBaseline') as Promise<BroadcastGuardActionResult<BroadcastGuardState>>,
    onStateUpdate: (cb: (state: BroadcastGuardState) => void) => {
      const handler = (_: Electron.IpcRendererEvent, state: BroadcastGuardState) => cb(state)
      ipcRenderer.on('broadcast:stateUpdate', handler)
      return () => ipcRenderer.removeListener('broadcast:stateUpdate', handler)
    },
    onAudioAlert: (cb: (alert: AudioGuardAlertPayload) => void) => {
      const handler = (_: Electron.IpcRendererEvent, alert: AudioGuardAlertPayload) => cb(alert)
      ipcRenderer.on('broadcast:audioAlert', handler)
      return () => ipcRenderer.removeListener('broadcast:audioAlert', handler)
    },
  },

  windowMinimize: () => ipcRenderer.send('window:minimize'),
  windowMaximize: () => ipcRenderer.send('window:maximize'),
  windowClose: () => ipcRenderer.send('window:close'),
}

contextBridge.exposeInMainWorld('api', api)

declare global {
  interface Window {
    api: typeof api
  }
}
