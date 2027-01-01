import { ipcMain, BrowserWindow, app, dialog } from 'electron'
import fs from 'fs'
import { registerAccountSettingsIpc } from './account-settings-ipc'
import { registerBroadcastGuardIpc } from './broadcast/broadcast-ipc'
import { net } from 'electron'
import os from 'os'
import path from 'path'
import { DataCollectorService } from './collectors'
import { ClaudeService } from './claude/client'
import { buildSystemPrompt } from './claude/prompt-builder'
import { ChatImageAttachment, ChatSendPayload } from '../shared/chat'
import {
  saveRefreshToken,
  loadRefreshToken,
  clearRefreshToken,
  getDeviceId,
} from './store'
import { NetworkMonitorSettings } from '../shared/diagnostics'

const LOCALHOST_FALLBACK_API_BASE = 'http://localhost:3400/api'
const DEV_DEFAULT_API_BASE = LOCALHOST_FALLBACK_API_BASE
const PACKAGED_DEFAULT_API_BASE = 'https://api.pc-management-assistant.setupmaru.com/api'
const RETIRED_API_HOSTS = new Set(['donas811.synology.me', 'pma-api.setupmaru.com'])
const DEFAULT_LAN_API_BASE = 'http://192.168.0.119:3400/api'
const REMOTE_API_REQUEST_TIMEOUT_MS = 12000
const LOCAL_API_REQUEST_TIMEOUT_MS = 4000
// The server waits up to 60 seconds for OpenAI, plus account checks and transport.
const CHAT_API_REQUEST_TIMEOUT_MS = 75_000
const REMOTE_HEALTHCHECK_TIMEOUT_MS = 8000
const LOCAL_HEALTHCHECK_TIMEOUT_MS = 1500
const CONFIG_BASENAME = 'pc-assistant.config.json'
const MAX_CHAT_ATTACHMENTS = 4
const MAX_CHAT_IMAGE_SIZE_BYTES = 5 * 1024 * 1024
const MAX_CHAT_IMAGE_DATA_URL_LENGTH = 7 * 1024 * 1024
const DEVICE_HEARTBEAT_INTERVAL_MS = 60_000

interface ConflictCheckUpdate {
  title: string
  severity: string
}

interface ConflictEvidence {
  source: string
  title: string
  snippet: string
  url: string
}

interface ConflictResult {
  risk: 'high' | 'possible' | 'none'
  summary: string
  matchedUpdates: ConflictCheckUpdate[]
  evidence: ConflictEvidence[]
  searchedAt: number
}

interface ConflictSession {
  createdAt: number
  updates: ConflictCheckUpdate[]
}

interface ApiConnectionInfo {
  reachable: boolean
  apiRunning: boolean
  databaseRunning: boolean
  activeBase: string
  triedBases: string[]
  error?: string
}

const CONFLICT_SESSION_TTL_MS = 10 * 60 * 1000
const AUDIO_INTERFACE_QUESTION = '무슨 오디오 인터페이스를 쓰시나요?'

let inMemoryAccessToken: string | null = null
let sessionGeneration = 0
let lastReachableApiBase: string | null = null

function assertCurrentSession(generation: number): void {
  if (generation !== sessionGeneration) throw new Error('세션이 변경되었습니다. 다시 시도해주세요.')
}

function invalidateSession(): number {
  sessionGeneration++
  inMemoryAccessToken = null
  clearRefreshToken()
  return sessionGeneration
}

function normalizeBase(base: string): string {
  return base.trim().replace(/\/+$/, '')
}

function ensureApiBase(base: string): string {
  const normalized = normalizeBase(base)
  if (!normalized) return ''
  return normalized.endsWith('/api') ? normalized : `${normalized}/api`
}

function collectApiBases(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .flatMap((item) => collectApiBases(item))
      .filter(Boolean)
  }
  if (typeof value !== 'string') return []

  return value
    .split(/[\r\n,;]+/)
    .map((item) => ensureApiBase(item))
    .filter(Boolean)
    .filter((base) => {
      try {
        return !RETIRED_API_HOSTS.has(new URL(base).hostname)
      } catch {
        return true
      }
    })
}

function dedupeBases(bases: string[]): string[] {
  return Array.from(new Set(bases.map((base) => normalizeBase(base)).filter(Boolean)))
}

function getIpv4Host(base: string): string | null {
  try {
    const hostname = new URL(ensureApiBase(base)).hostname
    return /^(\d{1,3}\.){3}\d{1,3}$/.test(hostname) ? hostname : null
  } catch {
    return null
  }
}

function isPrivateIpv4(ip: string): boolean {
  return ip.startsWith('10.')
    || ip.startsWith('192.168.')
    || /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
}

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1'
}

function isLocalOnlyBase(base: string): boolean {
  try {
    const hostname = new URL(ensureApiBase(base)).hostname
    return isLoopbackHost(hostname) || isPrivateIpv4(hostname)
  } catch {
    return false
  }
}

function isSame24Subnet(a: string, b: string): boolean {
  const aParts = a.split('.')
  const bParts = b.split('.')
  return aParts.length === 4
    && bParts.length === 4
    && aParts[0] === bParts[0]
    && aParts[1] === bParts[1]
    && aParts[2] === bParts[2]
}

function shouldPreferLanBase(base: string): boolean {
  const host = getIpv4Host(base)
  if (!host || !isPrivateIpv4(host)) return false

  const interfaces = os.networkInterfaces()
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (!entry || entry.internal || entry.family !== 'IPv4') continue
      if (isSame24Subnet(entry.address, host)) return true
    }
  }

  return false
}

function getDefaultApiBase(): string {
  return app.isPackaged ? PACKAGED_DEFAULT_API_BASE : DEV_DEFAULT_API_BASE
}

function loadApiBasesFromConfig(): string[] {
  const readJson = (filePath: string): Record<string, unknown> | null => {
    try {
      if (!fs.existsSync(filePath)) return null
      return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>
    } catch {
      return null
    }
  }

  const candidates = dedupeBases([
    path.join(app.getPath('userData'), CONFIG_BASENAME),
    path.join(path.dirname(app.getPath('exe')), CONFIG_BASENAME),
    path.join(process.resourcesPath, CONFIG_BASENAME),
    path.join(process.resourcesPath, 'app', CONFIG_BASENAME),
    path.join(app.getAppPath(), CONFIG_BASENAME),
    path.join(path.dirname(app.getAppPath()), CONFIG_BASENAME),
    path.resolve(process.cwd(), CONFIG_BASENAME),
  ])

  for (const filePath of candidates) {
    const data = readJson(filePath)
    if (!data) continue

    const bases = dedupeBases([
      ...collectApiBases(data.API_BASES ?? data.apiBases),
      ...collectApiBases(data.API_BASE ?? data.apiBase),
      ...collectApiBases(data.PUBLIC_BASE_URL ?? data.publicBaseUrl),
      ...collectApiBases(data.LAN_API_BASE ?? data.lanApiBase),
      ...collectApiBases(data.LOCAL_API_BASE ?? data.localApiBase),
    ])
    if (bases.length > 0) return bases
  }

  return []
}

function getLocalApiBases(): string[] {
  const interfaces = os.networkInterfaces()
  const bases: string[] = []

  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (!entry || entry.internal || entry.family !== 'IPv4') continue
      bases.push(ensureApiBase(`http://${entry.address}:3400`))
    }
  }

  return dedupeBases(bases)
}

function getApiBaseCandidates(): string[] {
  const configBases = loadApiBasesFromConfig()
  const localBases = getLocalApiBases()
  const remoteConfigBases = configBases.filter((base) => !isLocalOnlyBase(base))
  const localConfigBases = configBases.filter((base) => isLocalOnlyBase(base))
  const lanBases = dedupeBases([
    ...(shouldPreferLanBase(DEFAULT_LAN_API_BASE) ? [DEFAULT_LAN_API_BASE] : []),
    ...collectApiBases(process.env.LAN_API_BASE).filter((base) => shouldPreferLanBase(base)),
    ...localConfigBases.filter((base) => shouldPreferLanBase(base)),
  ])

  const remoteEnvBases = dedupeBases([
    ...collectApiBases(process.env.API_BASES),
    ...collectApiBases(process.env.API_BASE),
    ...collectApiBases(process.env.PUBLIC_BASE_URL),
  ])
  const localCandidateBases = dedupeBases([
    ...collectApiBases(process.env.LOCAL_API_BASE),
    ...lanBases,
    LOCALHOST_FALLBACK_API_BASE,
    ...localBases,
    ...localConfigBases,
  ])

  return dedupeBases([
    lastReachableApiBase ?? '',
    ...(app.isPackaged ? [...remoteEnvBases, ...remoteConfigBases, getDefaultApiBase()] : []),
    ...localCandidateBases,
    ...remoteEnvBases,
    ...remoteConfigBases,
    getDefaultApiBase(),
  ])
}

function getRequestTimeoutMs(base: string): number {
  return isLocalOnlyBase(base) ? LOCAL_API_REQUEST_TIMEOUT_MS : REMOTE_API_REQUEST_TIMEOUT_MS
}

function getHealthcheckTimeoutMs(base: string): number {
  return isLocalOnlyBase(base) ? LOCAL_HEALTHCHECK_TIMEOUT_MS : REMOTE_HEALTHCHECK_TIMEOUT_MS
}

function buildUrl(base: string, path: string): string {
  if (/^https?:\/\//i.test(path)) return path
  if (path.startsWith('/')) return `${base}${path}`
  return `${base}/${path}`
}

async function performApiRequest(url: string, options: RequestInit = {}): Promise<Response> {
  return net.fetch(url, options)
}

class ApiFetchError extends Error {
  base: string
  attemptedBases: string[]
  cause: unknown

  constructor(base: string, cause: unknown, attemptedBases: string[]) {
    const message = cause instanceof Error ? cause.message : String(cause)
    super(message)
    this.base = base
    this.cause = cause
    this.attemptedBases = attemptedBases
  }
}

async function apiFetch(path: string, options: RequestInit = {}): Promise<Response> {
  const isChatCompletion = path === '/chat/completions'
  const bases = getApiBaseCandidates()
  if (bases.length === 0) {
    throw new Error('API base is not configured. Set API_BASE or PUBLIC_BASE_URL.')
  }

  let lastError: unknown = new Error('No API bases available')

  for (const base of bases) {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(),
      isChatCompletion ? CHAT_API_REQUEST_TIMEOUT_MS : getRequestTimeoutMs(base))

    try {
      const response = await performApiRequest(buildUrl(base, path), {
        ...options,
        signal: options.signal ?? controller.signal,
      })
      lastReachableApiBase = base
      return response
    } catch (err) {
      // Replaying a chat POST can generate another answer and consume quota again.
      // Keep the original failure instead of replacing it with a fallback error.
      if (isChatCompletion) {
        if (controller.signal.aborted) {
          throw new Error('AI 응답 대기시간을 초과했습니다. 잠시 후 다시 시도해주세요.')
        }
        throw new ApiFetchError(base, err, [base])
      }
      lastError = err
    } finally {
      clearTimeout(timeoutId)
    }
  }

  throw new ApiFetchError(bases[0], lastError, bases)
}

async function authenticatedFetch(path: string, options: RequestInit = {}): Promise<Response> {
  const generation = sessionGeneration
  const makeReq = (token: string) =>
    apiFetch(path, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(options.headers ?? {}),
      },
    })

  if (!inMemoryAccessToken) throw new Error('로그인이 필요합니다.')

  let res = await makeReq(inMemoryAccessToken)
  assertCurrentSession(generation)
  if (res.status === 401) {
    const refreshToken = loadRefreshToken()
    if (!refreshToken) throw new Error('로그인이 필요합니다.')

    const refreshRes = await apiFetch('/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    })

    assertCurrentSession(generation)
    if (!refreshRes.ok) {
      invalidateSession()
      throw new Error('세션이 만료되었습니다. 다시 로그인해주세요.')
    }

    const data = (await refreshRes.json()) as { accessToken: string }
    assertCurrentSession(generation)
    inMemoryAccessToken = data.accessToken
    res = await makeReq(inMemoryAccessToken)
    assertCurrentSession(generation)
  }

  return res
}

async function syncManagedDevice(collector: DataCollectorService): Promise<void> {
  if (!inMemoryAccessToken) return

  const metrics = collector.getLastSnapshot().metrics
  if (!metrics) return

  try {
    const response = await authenticatedFetch('/devices/heartbeat', {
      method: 'POST',
      body: JSON.stringify({
        deviceId: getDeviceId(),
        name: os.hostname(),
        platform: process.platform,
        osVersion: `${os.type()} ${os.release()}`,
        appVersion: app.getVersion(),
        metrics,
      }),
    })

    if (!response.ok) {
      const data = await response.json().catch(() => ({})) as { error?: string }
      console.error(`[devices] Sync failed (${response.status}): ${data.error ?? 'Unknown error'}`)
    }
  } catch (error) {
    console.error('[devices] Sync failed:', error instanceof Error ? error.message : error)
  }
}

function formatNetworkError(err: unknown): string {
  const base = (err && typeof err === 'object' && 'base' in err)
    ? String((err as { base: string }).base)
    : ''
  const attemptedBases = (err && typeof err === 'object' && 'attemptedBases' in err)
    ? (err as { attemptedBases: string[] }).attemptedBases
    : []
  const msg = err instanceof Error ? err.message : String(err)
  const lower = msg.toLowerCase()
  const suffix = attemptedBases.length > 0
    ? ` (tried: ${attemptedBases.join(', ')})`
    : base
      ? ` (base: ${base})`
      : ''
  if (lower.includes('api base is not configured')) {
    return `API base is not configured. Set API_BASE or PUBLIC_BASE_URL.${suffix}`
  }
  if (lower.includes('econnreset')) return `Connection was reset by the server.${suffix}`
  if (lower.includes('econnrefused')) return `Connection refused. Is the API server running?${suffix}`
  if (lower.includes('aborted')) return `API request timed out.${suffix}`
  return `Failed to connect to the API server: ${msg}.${suffix}`
}

async function getApiConnectionInfo(): Promise<ApiConnectionInfo> {
  const triedBases = getApiBaseCandidates()
  if (triedBases.length === 0) {
    return {
      reachable: false,
      apiRunning: false,
      databaseRunning: false,
      activeBase: '',
      triedBases: [],
      error: 'API base is not configured.',
    }
  }

  let lastError: unknown = new Error('No API bases available')

  for (const base of triedBases) {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), getHealthcheckTimeoutMs(base))

    try {
      const response = await performApiRequest(buildUrl(base, '/health'), {
        signal: controller.signal,
      })
      const health = await response.json().catch(() => ({})) as {
        api?: string | { reachable?: boolean }
        database?: string | { reachable?: boolean }
        db?: { reachable?: boolean }
      }
      const apiRunning = health.api === 'ok'
        || (typeof health.api === 'object' && health.api?.reachable === true)
        || response.status === 200
        || response.status === 503
      const databaseRunning = health.database === 'ok'
        || (typeof health.database === 'object' && health.database?.reachable === true)
        || health.db?.reachable === true
      lastReachableApiBase = base
      return {
        reachable: apiRunning && databaseRunning,
        apiRunning,
        databaseRunning,
        activeBase: base,
        triedBases,
        error: apiRunning && databaseRunning
          ? undefined
          : `Health check failed with status ${response.status}.`,
      }
    } catch (err) {
      lastError = err
    } finally {
      clearTimeout(timeoutId)
    }
  }

  return {
    reachable: false,
    apiRunning: false,
    databaseRunning: false,
    activeBase: triedBases[0],
    triedBases,
    error: formatNetworkError(new ApiFetchError(triedBases[0], lastError, triedBases)),
  }
}

async function preflightApiHealthCheck(): Promise<void> {
  const info = await getApiConnectionInfo()
  if (!info.activeBase) {
    console.error('[api] API base is not configured')
    return
  }

  console.log(`[api] Candidate API bases: ${info.triedBases.join(', ')}`)
  if (info.reachable) {
    console.log(`[api] Health check OK (${info.activeBase})`)
  } else {
    console.error(`[api] Health check error: ${info.error ?? 'Unknown error'}`)
  }
}

function pushAssistantMessage(win: BrowserWindow, text: string): void {
  win.webContents.send('chat:streamChunk', { text, done: false })
  win.webContents.send('chat:streamChunk', { text: '', done: true })
}

function isChatImageAttachment(value: unknown): value is ChatImageAttachment {
  if (!value || typeof value !== 'object') return false

  const attachment = value as Partial<ChatImageAttachment>
  return (
    typeof attachment.id === 'string' &&
    typeof attachment.name === 'string' &&
    typeof attachment.mimeType === 'string' &&
    attachment.mimeType.startsWith('image/') &&
    typeof attachment.dataUrl === 'string' &&
    attachment.dataUrl.startsWith('data:image/') &&
    attachment.dataUrl.length <= MAX_CHAT_IMAGE_DATA_URL_LENGTH &&
    typeof attachment.size === 'number' &&
    Number.isFinite(attachment.size) &&
    attachment.size > 0 &&
    attachment.size <= MAX_CHAT_IMAGE_SIZE_BYTES
  )
}

function normalizeChatPayload(value: unknown): ChatSendPayload {
  const payload = (value && typeof value === 'object') ? value as Partial<ChatSendPayload> : {}
  const text = typeof payload.text === 'string' ? payload.text : ''
  const attachments = Array.isArray(payload.attachments)
    ? payload.attachments.filter(isChatImageAttachment).slice(0, MAX_CHAT_ATTACHMENTS)
    : []

  return { text, attachments }
}

function formatConflictResultMessage(audioInterface: string, result: ConflictResult): string {
  const riskLabel = result.risk === 'high'
    ? '충돌 가능성 높음'
    : result.risk === 'possible'
      ? '충돌 가능성 있음'
      : '충돌 징후 없음'

  const lines: string[] = [
    `### Windows Update x ${audioInterface}`,
    `- 결과: **${riskLabel}**`,
    `- 요약: ${result.summary}`,
  ]

  if (result.matchedUpdates.length > 0) {
    lines.push('- 관련 업데이트:')
    for (const update of result.matchedUpdates.slice(0, 5)) {
      lines.push(`  - [${update.severity}] ${update.title}`)
    }
  }

  if (result.evidence.length > 0) {
    lines.push('- 참고 근거:')
    for (const item of result.evidence.slice(0, 3)) {
      lines.push(`  - [${item.source}] [${item.title}](${item.url})`)
    }
  } else {
    lines.push('- 참고 근거: 검색 결과에서 명확한 충돌 언급을 찾지 못했습니다.')
  }

  lines.push('- 안내: 이 결과는 공개 웹 언급 기반 추정이며, 설치 전 복원 지점 생성을 권장합니다.')
  return lines.join('\n')
}

export function registerIpcHandlers(
  win: BrowserWindow,
  collector: DataCollectorService,
  claude: ClaudeService,
): void {
  registerAccountSettingsIpc(ipcMain, authenticatedFetch)
  const broadcastGuard = typeof registerBroadcastGuardIpc === 'function'
    ? registerBroadcastGuardIpc(ipcMain, win, collector, authenticatedFetch)
    : null
  const conflictSessions = new Map<string, ConflictSession>()

  preflightApiHealthCheck().catch(() => {})
  setInterval(() => {
    void syncManagedDevice(collector)
  }, DEVICE_HEARTBEAT_INTERVAL_MS).unref()

  ipcMain.handle('auth:login', async (_event, email: string, password: string) => {
    const generation = invalidateSession()
    try {
      const res = await apiFetch('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      })
      const data = await res.json() as {
        accessToken?: string
        refreshToken?: string
        user?: { id: string; email: string; plan: string }
        error?: string
        code?: string
        verificationRequired?: boolean
      }
      assertCurrentSession(generation)
      if (!res.ok) {
        return {
          success: false,
          error: data.error ?? '로그인 실패',
          verificationRequired: data.verificationRequired ?? data.code === 'EMAIL_NOT_VERIFIED',
          email,
        }
      }

      inMemoryAccessToken = data.accessToken ?? null
      if (data.refreshToken) saveRefreshToken(data.refreshToken)
      void syncManagedDevice(collector)
      return { success: true, user: data.user }
    } catch (err) {
      return { success: false, error: formatNetworkError(err) }
    }
  })

  ipcMain.handle('auth:register', async (_event, email: string, password: string) => {
    const generation = invalidateSession()
    try {
      const res = await apiFetch('/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      })
      const data = await res.json() as {
        accessToken?: string
        refreshToken?: string
        user?: { id: string; email: string; plan: string }
        error?: string
        verificationRequired?: boolean
        message?: string
      }
      assertCurrentSession(generation)
      if (!res.ok) return { success: false, error: data.error ?? '회원가입 실패' }

      inMemoryAccessToken = data.accessToken ?? null
      if (data.refreshToken) saveRefreshToken(data.refreshToken)
      void syncManagedDevice(collector)
      return {
        success: true,
        user: data.user,
        verificationRequired: data.verificationRequired ?? false,
        email: data.user?.email ?? email,
        message: data.message,
      }
    } catch (err) {
      return { success: false, error: formatNetworkError(err) }
    }
  })

  ipcMain.handle('auth:verifyEmail', async (_event, email: string, code: string) => {
    const generation = invalidateSession()
    try {
      const res = await apiFetch('/auth/verify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, code }),
      })
      const data = await res.json() as {
        accessToken?: string
        refreshToken?: string
        user?: { id: string; email: string; plan: string }
        error?: string
      }
      assertCurrentSession(generation)
      if (!res.ok || !data.accessToken || !data.refreshToken || !data.user) {
        return { success: false, error: data.error ?? '이메일 인증 실패' }
      }

      inMemoryAccessToken = data.accessToken
      saveRefreshToken(data.refreshToken)
      void syncManagedDevice(collector)
      return { success: true, user: data.user }
    } catch (err) {
      return { success: false, error: formatNetworkError(err) }
    }
  })

  ipcMain.handle('auth:resendVerification', async (_event, email: string) => {
    try {
      const res = await apiFetch('/auth/resend-verification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      })
      const data = await res.json() as {
        success?: boolean
        message?: string
        error?: string
        retryAfterSeconds?: number
      }
      if (!res.ok) {
        return {
          success: false,
          error: data.error ?? '인증번호 재전송 실패',
          retryAfterSeconds: data.retryAfterSeconds,
        }
      }
      return { success: true, message: data.message }
    } catch (err) {
      return { success: false, error: formatNetworkError(err) }
    }
  })

  ipcMain.handle('auth:requestPasswordReset', async (_event, email: string) => {
    try {
      const res = await apiFetch('/auth/forgot-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      })
      const data = await res.json() as { success?: boolean; message?: string; error?: string }
      if (!res.ok) return { success: false, error: data.error ?? '인증번호 전송 실패' }
      return { success: true, message: data.message }
    } catch (err) {
      return { success: false, error: formatNetworkError(err) }
    }
  })

  ipcMain.handle(
    'auth:resetPassword',
    async (_event, email: string, code: string, newPassword: string) => {
      try {
        const res = await apiFetch('/auth/reset-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, code, newPassword }),
        })
        const data = await res.json() as { success?: boolean; message?: string; error?: string }
        if (!res.ok) return { success: false, error: data.error ?? '비밀번호 재설정 실패' }
        return { success: true, message: data.message }
      } catch (err) {
        return { success: false, error: formatNetworkError(err) }
      }
    }
  )

  ipcMain.handle('auth:refreshToken', async () => {
    const generation = sessionGeneration
    try {
      const refreshToken = loadRefreshToken()
      if (!refreshToken) return { success: false }

      const res = await apiFetch('/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      })
      const data = await res.json() as {
        accessToken?: string
        user?: { id: string; email: string; plan: string }
      }

      assertCurrentSession(generation)
      if (!res.ok || !data.accessToken) {
        invalidateSession()
        return { success: false }
      }

      inMemoryAccessToken = data.accessToken
      void syncManagedDevice(collector)
      return { success: true, user: data.user }
    } catch {
      return { success: false }
    }
  })

  ipcMain.handle('auth:getConnectionInfo', async () => {
    try {
      return await getApiConnectionInfo()
    } catch (err) {
      return {
        reachable: false,
        apiRunning: false,
        databaseRunning: false,
        activeBase: '',
        triedBases: getApiBaseCandidates(),
        error: err instanceof Error ? err.message : String(err),
      } satisfies ApiConnectionInfo
    }
  })

  ipcMain.handle('auth:logout', async () => {
    const accessToken = inMemoryAccessToken
    const refreshToken = loadRefreshToken()
    // Invalidate before awaiting the server; a late logout must not clear a new login.
    invalidateSession()
    broadcastGuard?.enforceSubscriptionState(false)
    if (accessToken && refreshToken) {
      await apiFetch('/auth/logout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ refreshToken }),
      }).catch(() => {})
    }
    return { success: true }
  })

  ipcMain.handle('subscription:getStatus', async () => {
    try {
      const res = await authenticatedFetch('/subscription/status')
      const data = await res.json()
      if (!res.ok) return { success: false, error: data.error }
      broadcastGuard?.enforceSubscriptionState(data?.plan === 'plus' || data?.plan === 'pro')
      return { success: true, data }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  ipcMain.handle('subscription:openCheckout', async (_event, plan: 'plus' | 'pro' = 'pro') => {
    try {
      const res = await authenticatedFetch('/subscription/checkout', {
        method: 'POST',
        body: JSON.stringify({ plan }),
      })
      const data = await res.json() as {
        url?: string
        renewed?: boolean
        error?: string
      }
      if (!res.ok) return { success: false, error: data.error }

      if (data.url) {
        const popup = new BrowserWindow({
          parent: win,
          modal: true,
          width: 900,
          height: 720,
          title: `${plan === 'plus' ? 'Plus' : 'Pro'} 구독 결제`,
          autoHideMenuBar: true,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
          },
        })
        popup.setMenu(null)

        popup.webContents.setWindowOpenHandler(() => ({
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 500,
            height: 700,
            autoHideMenuBar: true,
            webPreferences: { nodeIntegration: false, contextIsolation: true },
          },
        }))

        popup.loadURL(data.url)

        return new Promise<{ success: boolean; status?: unknown }>((resolve) => {
          popup.on('closed', async () => {
            try {
              const statusRes = await authenticatedFetch('/subscription/status')
              const statusData = await statusRes.json()
              resolve({ success: true, status: statusData })
            } catch {
              resolve({ success: true, status: null })
            }
          })
        })
      }

      if (data.renewed) {
        try {
          const statusRes = await authenticatedFetch('/subscription/status')
          const statusData = await statusRes.json()
          return { success: true, renewed: true, status: statusData }
        } catch {
          return { success: true, renewed: true, status: null }
        }
      }

      return { success: false, error: 'Invalid checkout response' }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  ipcMain.handle('subscription:chatUse', async () => {
    try {
      const res = await authenticatedFetch('/subscription/chat-use', { method: 'POST' })
      const data = await res.json() as { allowed: boolean; remaining: number; error?: string }
      if (!res.ok) return { allowed: false, remaining: 0, error: data.error }
      return data
    } catch (err) {
      return { allowed: false, remaining: 0, error: String(err) }
    }
  })

  ipcMain.handle('subscription:cancel', async () => {
    try {
      const res = await authenticatedFetch('/subscription/cancel', { method: 'POST' })
      const data = await res.json() as { success?: boolean; error?: string }
      if (!res.ok) return { success: false, error: data.error }
      return { success: true }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  ipcMain.handle('chat:sendMessage', async (_event, rawPayload: ChatSendPayload) => {
    try {
      const payload = normalizeChatPayload(rawPayload)
      if (!payload.text.trim() && payload.attachments.length === 0) {
        return { success: false, error: '메시지 내용이 비어 있습니다.' }
      }

      const snapshot = await collector.getFreshSnapshot()
      const systemPrompt = buildSystemPrompt(snapshot, broadcastGuard?.getPromptSummary() ?? null)
      await claude.streamMessage(payload, systemPrompt, async (request) => {
        const response = await authenticatedFetch('/chat/completions', {
          method: 'POST',
          body: JSON.stringify(request),
        })
        const data = await response.json().catch(() => ({})) as {
          text?: string
          error?: string
        }
        if (!response.ok || !data.text) {
          throw new Error(data.error ?? 'AI 서버 요청에 실패했습니다.')
        }
        return data.text
      })
      return { success: true }
    } catch (err) {
      console.error('[chat] Request failed:', err)
      const errorMsg = err instanceof ApiFetchError
        ? 'AI 서버에 연결하지 못했습니다. 네트워크 연결을 확인한 뒤 다시 시도해주세요.'
        : err instanceof Error ? err.message : String(err)
      win.webContents.send('chat:streamChunk', {
        text: `\n\n> **오류**: ${errorMsg}`,
        done: true,
      })
      return { success: false, error: errorMsg }
    }
  })

  ipcMain.handle('chat:clearHistory', async () => {
    claude.clearHistory()
    return { success: true }
  })

  ipcMain.handle('system:getSnapshot', async () => {
    try {
      const snapshot = await collector.getFreshSnapshot()
      void syncManagedDevice(collector)
      return { success: true, data: snapshot }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  ipcMain.handle('system:getLastSnapshot', () => {
    return { success: true, data: collector.getLastSnapshot() }
  })

  ipcMain.handle('events:setAutoRepairEnabled', async (_event, enabled: boolean) => {
    if (typeof enabled !== 'boolean') {
      return { success: false, error: '자동 복구 설정값이 올바르지 않습니다.' }
    }
    try {
      return { success: true, data: await collector.setEventAutoRepairEnabled(enabled) }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('events:runAutoRepair', async () => {
    try {
      return { success: true, data: await collector.runEventAutoRepair() }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('system:checkWindowsUpdates', async () => {
    try {
      win.webContents.send('system:windowsUpdateUpdate', {
        ...collector.getLastSnapshot().windowsUpdate,
        isChecking: true,
      })
      const result = await collector.checkWindowsUpdates()
      win.webContents.send('system:windowsUpdateUpdate', result)
      return { success: true, data: result }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  ipcMain.handle('system:runMaintenance', async () => {
    try {
      const report = await collector.runSystemMaintenance()
      return { success: true, data: report }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  ipcMain.handle('system:getLastMaintenanceReport', async () => {
    return {
      success: true,
      data: collector.getLastMaintenanceReport(),
    }
  })

  ipcMain.handle('diagnostics:getNetworkHealth', () => {
    return { success: true, data: collector.getNetworkHealth() }
  })

  ipcMain.handle('diagnostics:measureNetworkNow', async () => {
    try {
      return { success: true, data: await collector.measureNetworkNow() }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('diagnostics:updateNetworkSettings', async (_event, settings: Partial<NetworkMonitorSettings>) => {
    try {
      if (settings.autoWeeklyReport === true) {
        const res = await authenticatedFetch('/subscription/status')
        const status = await res.json() as { plan?: string; error?: string }
        if (!res.ok || status.plan !== 'pro') {
          return { success: false, error: status.error ?? '자동 주간 리포트는 Pro 플랜에서 사용할 수 있습니다.' }
        }
      }
      return { success: true, data: await collector.updateNetworkSettings(settings) }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('diagnostics:clearNetworkHistory', () => {
    try {
      return { success: true, data: collector.clearNetworkHistory() }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('diagnostics:saveNetworkReport', async (_event, days: number) => {
    try {
      const stamp = new Date().toISOString().slice(0, 10)
      const result = await dialog.showSaveDialog(win, {
        title: '네트워크 리포트 저장',
        defaultPath: path.join(app.getPath('documents'), `network-report-${stamp}.md`),
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      })
      if (result.canceled || !result.filePath) return { success: false, error: '저장이 취소되었습니다.' }
      fs.writeFileSync(result.filePath, collector.createNetworkReport(days), 'utf8')
      return { success: true, message: result.filePath }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('diagnostics:getBootOptimization', () => {
    return { success: true, data: collector.getBootOptimization() }
  })

  ipcMain.handle('diagnostics:refreshBootOptimization', async (_event, elevated?: boolean) => {
    try {
      return { success: true, data: await collector.refreshBootOptimization(elevated === true) }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('diagnostics:setRestorePointAutoCreate', (_event, enabled: boolean) => {
    try {
      return { success: true, data: collector.setRestorePointAutoCreate(enabled) }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('diagnostics:createRestorePoint', async () => {
    try {
      await collector.createSystemRestorePoint()
      return { success: true, message: '시스템 복원 지점을 만들었습니다.' }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('diagnostics:disableStartupItem', async (_event, itemId: string) => {
    try {
      return { success: true, data: await collector.disableStartupItem(String(itemId)) }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('diagnostics:restoreStartupChange', async (_event, changeId: string) => {
    try {
      return { success: true, data: await collector.restoreStartupChange(String(changeId)) }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('diagnostics:restoreAllStartupChanges', async () => {
    try {
      return { success: true, data: await collector.restoreAllStartupChanges() }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('diagnostics:saveBootReport', async () => {
    try {
      const stamp = new Date().toISOString().slice(0, 10)
      const result = await dialog.showSaveDialog(win, {
        title: '부팅 최적화 리포트 저장',
        defaultPath: path.join(app.getPath('documents'), `boot-optimization-${stamp}.md`),
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      })
      if (result.canceled || !result.filePath) return { success: false, error: '저장이 취소되었습니다.' }
      fs.writeFileSync(result.filePath, collector.createBootReport(), 'utf8')
      return { success: true, message: result.filePath }
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('system:startWindowsUpdateConflictFlow', async () => {
    try {
      const latest = collector.getLastSnapshot().windowsUpdate
      const updates = (latest?.updates ?? []).map((u) => ({
        title: u.Title,
        severity: u.Severity,
      }))

      if (updates.length === 0) {
        return { success: false, error: 'No pending Windows updates to analyze.' }
      }

      const now = Date.now()
      for (const [id, session] of conflictSessions.entries()) {
        if (now - session.createdAt > CONFLICT_SESSION_TTL_MS) {
          conflictSessions.delete(id)
        }
      }

      const sessionId = `wu-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
      conflictSessions.set(sessionId, { createdAt: now, updates })

      win.webContents.send('chat:windowsUpdateConflictPrompt', {
        sessionId,
        question: AUDIO_INTERFACE_QUESTION,
      })
      return { success: true, sessionId }
    } catch (err) {
      return { success: false, error: String(err) }
    }
  })

  ipcMain.handle('system:submitAudioInterfaceAnswer', async (_event, sessionId: string, audioInterface: string) => {
    const session = conflictSessions.get(sessionId)
    if (!session) {
      const msg = '충돌 분석 세션이 만료되었습니다. 업데이트 버튼을 다시 눌러주세요.'
      pushAssistantMessage(win, msg)
      return { success: false, error: msg }
    }

    if (Date.now() - session.createdAt > CONFLICT_SESSION_TTL_MS) {
      conflictSessions.delete(sessionId)
      const msg = '충돌 분석 세션이 만료되었습니다. 업데이트 버튼을 다시 눌러주세요.'
      pushAssistantMessage(win, msg)
      return { success: false, error: msg }
    }

    const normalizedAudio = String(audioInterface ?? '').trim()
    if (normalizedAudio.length < 2) {
      const msg = '오디오 인터페이스 이름을 2글자 이상 입력해주세요.'
      pushAssistantMessage(win, msg)
      return { success: false, error: msg }
    }

    try {
      const res = await authenticatedFetch('/windows-update/conflict-check', {
        method: 'POST',
        body: JSON.stringify({
          audioInterface: normalizedAudio,
          updates: session.updates,
        }),
      })

      const data = await res.json() as { result?: ConflictResult; error?: string }
      if (!res.ok || !data.result) {
        const msg = data.error ?? '충돌 분석 서버 응답이 올바르지 않습니다.'
        pushAssistantMessage(win, msg)
        return { success: false, error: msg }
      }

      conflictSessions.delete(sessionId)
      const message = formatConflictResultMessage(normalizedAudio, data.result)
      pushAssistantMessage(win, message)
      return { success: true, result: data.result }
    } catch (err) {
      const msg = `충돌 분석 중 오류가 발생했습니다: ${err instanceof Error ? err.message : String(err)}`
      pushAssistantMessage(win, msg)
      return { success: false, error: msg }
    }
  })
}
