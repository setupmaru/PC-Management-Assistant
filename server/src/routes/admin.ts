import { Request, Response, Router } from 'express'
import type { PoolClient } from 'pg'

import pool from '../config/db'
import { requireBackofficeToken } from '../middleware/backofficeAuth'
import { getSubscriptionStatus } from '../services/subscription.service'

const router = Router()

interface DeviceRow {
  id: string
  device_id: string
  name: string
  platform: string
  os_version: string | null
  app_version: string | null
  metrics: Record<string, unknown>
  last_seen_at: Date
  created_at: Date
  owner_email: string
  owner_plan: string
  online: boolean
}

type Plan = 'free' | 'plus' | 'pro'

interface AdminUserRow {
  id: string
  email: string
  base_plan: Plan
  plan_override: Plan | null
  plan_override_expires_at: Date | null
  effective_plan: Plan
  email_verified: boolean
  device_count: string
  created_at: Date
  updated_at: Date
}

interface PlanRow {
  id: string
  email: string
  base_plan: Plan
  plan_override: Plan | null
  plan_override_expires_at: Date | null
  effective_plan: Plan
  updated_at: Date
}

const PLANS = new Set<Plan>(['free', 'plus', 'pro'])
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PAGE_SIZE = 25

function adminUser(row: AdminUserRow) {
  return {
    id: row.id,
    email: row.email,
    basePlan: row.base_plan,
    planOverride: row.plan_override,
    planOverrideExpiresAt: row.plan_override_expires_at?.toISOString() ?? null,
    effectivePlan: row.effective_plan,
    emailVerified: row.email_verified,
    deviceCount: Number(row.device_count),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  }
}

function planUser(row: PlanRow) {
  return {
    id: row.id,
    email: row.email,
    basePlan: row.base_plan,
    planOverride: row.plan_override,
    planOverrideExpiresAt: row.plan_override_expires_at?.toISOString() ?? null,
    effectivePlan: row.effective_plan,
    updatedAt: row.updated_at.toISOString(),
  }
}

router.get('/managed-pcs', requireBackofficeToken, async (_req: Request, res: Response) => {
  try {
    const [devicesResult, usersResult] = await Promise.all([
      pool.query<DeviceRow>(
        `SELECT d.id,
                d.device_id,
                d.name,
                d.platform,
                d.os_version,
                d.app_version,
                d.metrics,
                d.last_seen_at,
                d.created_at,
                u.email AS owner_email,
                CASE WHEN u.plan_override IS NOT NULL AND (u.plan_override_expires_at IS NULL OR u.plan_override_expires_at > NOW()) THEN u.plan_override ELSE u.plan END AS owner_plan,
                d.last_seen_at >= NOW() - INTERVAL '5 minutes' AS online
           FROM managed_devices d
           JOIN users u ON u.id = d.user_id
          ORDER BY d.last_seen_at DESC
          LIMIT 1000`
      ),
      pool.query<{ registered_users: string }>(
        `SELECT COUNT(*)::text AS registered_users
           FROM users
          WHERE email_verified_at IS NOT NULL`
      ),
    ])

    const devices = devicesResult.rows.map((row) => ({
      id: row.id,
      deviceId: row.device_id,
      name: row.name,
      platform: row.platform,
      osVersion: row.os_version,
      appVersion: row.app_version,
      ownerEmail: row.owner_email,
      ownerPlan: row.owner_plan,
      metrics: row.metrics,
      online: row.online,
      lastSeenAt: row.last_seen_at.toISOString(),
      createdAt: row.created_at.toISOString(),
    }))

    res.json({
      status: 'ok',
      api: { reachable: true },
      db: { reachable: true },
      summary: {
        registeredUsers: Number(usersResult.rows[0]?.registered_users ?? 0),
        totalDevices: devices.length,
        onlineDevices: devices.filter((device) => device.online).length,
      },
      devices,
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    console.error('[admin] Managed PC query failed:', error)
    res.status(503).json({
      status: 'degraded',
      api: { reachable: true },
      db: { reachable: false },
      error: 'PC 관리 데이터를 조회하지 못했습니다.',
      timestamp: new Date().toISOString(),
    })
  }
})

router.get('/users', requireBackofficeToken, async (req: Request, res: Response) => {
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : ''
  const rawPage = typeof req.query.page === 'string' ? req.query.page : '1'
  if ((req.query.search !== undefined && typeof req.query.search !== 'string')
    || (req.query.page !== undefined && typeof req.query.page !== 'string')
    || search.length > 200 || !/^[1-9]\d{0,5}$/.test(rawPage)) {
    res.status(400).json({ status: 'error', error: '검색어나 페이지 번호를 확인해주세요.' })
    return
  }

  const page = Number(rawPage)
  if (!Number.isSafeInteger(page)) {
    res.status(400).json({ status: 'error', error: '페이지 번호를 확인해주세요.' })
    return
  }

  try {
    const pattern = `%${search}%`
    const [usersResult, countResult] = await Promise.all([
      pool.query<AdminUserRow>(
        `SELECT u.id,
                u.email,
                u.plan AS base_plan,
                u.plan_override,
                u.plan_override_expires_at,
                CASE WHEN u.plan_override IS NOT NULL AND (u.plan_override_expires_at IS NULL OR u.plan_override_expires_at > NOW()) THEN u.plan_override ELSE u.plan END AS effective_plan,
                u.email_verified_at IS NOT NULL AS email_verified,
                COUNT(d.id)::text AS device_count,
                u.created_at,
                u.updated_at
           FROM users u
           LEFT JOIN managed_devices d ON d.user_id = u.id
          WHERE ($1 = '' OR u.email ILIKE $2)
          GROUP BY u.id
          ORDER BY u.created_at DESC, u.id DESC
          LIMIT $3 OFFSET $4`,
        [search, pattern, PAGE_SIZE, (page - 1) * PAGE_SIZE]
      ),
      pool.query<{ total: string }>(
        `SELECT COUNT(*)::text AS total
           FROM users
          WHERE ($1 = '' OR email ILIKE $2)`,
        [search, pattern]
      ),
    ])

    res.json({
      status: 'ok',
      users: usersResult.rows.map(adminUser),
      pagination: {
        page,
        pageSize: PAGE_SIZE,
        total: Number(countResult.rows[0]?.total ?? 0),
      },
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    console.error('[admin] User query failed:', error)
    res.status(503).json({ status: 'error', error: '사용자 플랜 정보를 조회하지 못했습니다.' })
  }
})

router.patch('/users/:id/plan', requireBackofficeToken, async (req: Request, res: Response) => {
  const { id } = req.params
  const { planOverride, expectedBasePlan, expectedOverride, durationDays, expectedOverrideExpiresAt } = req.body ?? {}
  const validOverride = planOverride === null || PLANS.has(planOverride)
  const validExpectedOverride = expectedOverride === null || PLANS.has(expectedOverride)
  if (
    !UUID_PATTERN.test(id)
    || !validOverride
    || !PLANS.has(expectedBasePlan)
    || !validExpectedOverride
    || !(durationDays === null || (Number.isInteger(durationDays) && durationDays >= 1 && durationDays <= 3650))
    || (planOverride === null && durationDays !== null)
    || !(expectedOverrideExpiresAt === null
      || (typeof expectedOverrideExpiresAt === 'string' && Number.isFinite(Date.parse(expectedOverrideExpiresAt))
        && new Date(expectedOverrideExpiresAt).toISOString() === expectedOverrideExpiresAt))
    || (expectedOverride === null && expectedOverrideExpiresAt !== null)
  ) {
    res.status(400).json({ status: 'error', error: '플랜 변경 요청을 확인해주세요.' })
    return
  }

  let client: PoolClient | undefined
  try {
    client = await pool.connect()
    await client.query('BEGIN')
    const previousResult = await client.query<PlanRow>(
      `SELECT id, email, plan AS base_plan, plan_override, plan_override_expires_at,
              CASE WHEN plan_override IS NOT NULL AND (plan_override_expires_at IS NULL OR plan_override_expires_at > NOW()) THEN plan_override ELSE plan END AS effective_plan, updated_at
         FROM users
        WHERE id = $1 FOR UPDATE`,
      [id]
    )
    const previous = previousResult.rows[0]
    if (!previous) {
      await client.query('ROLLBACK')
      res.status(404).json({ status: 'error', error: '사용자를 찾을 수 없습니다.' })
      return
    }

    const result = await client.query<PlanRow>(
      `UPDATE users
          SET plan_override = $2::varchar,
              plan_override_expires_at = CASE WHEN $2::varchar IS NULL OR $5::integer IS NULL THEN NULL
                ELSE date_trunc('milliseconds', NOW()) + $5::integer * INTERVAL '24 hours' END,
              updated_at = NOW()
        WHERE id = $1
          AND plan = $3
          AND plan_override IS NOT DISTINCT FROM $4
          AND plan_override_expires_at IS NOT DISTINCT FROM $6::timestamptz
        RETURNING id, email, plan AS base_plan, plan_override, plan_override_expires_at,
                  CASE WHEN plan_override IS NOT NULL AND (plan_override_expires_at IS NULL OR plan_override_expires_at > NOW()) THEN plan_override ELSE plan END AS effective_plan, updated_at`,
      [id, planOverride, expectedBasePlan, expectedOverride, durationDays, expectedOverrideExpiresAt]
    )
    let updated = result.rows[0]
    if (!updated) {
      await client.query('ROLLBACK')
      res.status(409).json({
        status: 'error',
        code: 'PLAN_CONFLICT',
        error: '플랜이 다른 요청에서 변경됐습니다. 새로고침 후 다시 시도해주세요.',
      })
      return
    }

    if (planOverride === null) {
      // Reuse billing expiry rules inside the same transaction before restoring automatic access.
      await getSubscriptionStatus(id, client)
      const current = await client.query<PlanRow>(
        `SELECT id, email, plan AS base_plan, plan_override, plan_override_expires_at,
                CASE WHEN plan_override IS NOT NULL AND (plan_override_expires_at IS NULL OR plan_override_expires_at > NOW()) THEN plan_override ELSE plan END AS effective_plan, updated_at
           FROM users WHERE id = $1`,
        [id]
      )
      updated = current.rows[0]
    }
    await client.query('COMMIT')

    console.info(
      `[admin] Plan override changed: userId=${updated.id} base=${updated.base_plan} override=${updated.plan_override ?? 'auto'}`
    )
    res.json({
      status: 'ok',
      user: planUser(updated),
      previous: planUser(previous),
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {})
    console.error('[admin] Plan override update failed:', error)
    res.status(503).json({ status: 'error', error: '사용자 플랜을 변경하지 못했습니다.' })
  } finally {
    client?.release()
  }
})

router.delete('/managed-pcs/:id', requireBackofficeToken, async (req: Request, res: Response) => {
  const { id } = req.params

  if (!UUID_PATTERN.test(id)) {
    res.status(400).json({ status: 'error', error: '올바르지 않은 장비 ID입니다.' })
    return
  }

  try {
    const result = await pool.query<{ id: string; device_id: string }>(
      `DELETE FROM managed_devices
        WHERE id = $1
        RETURNING id, device_id`,
      [id]
    )

    if (result.rowCount === 0) {
      res.status(404).json({ status: 'error', error: '장비를 찾을 수 없습니다.' })
      return
    }

    const deleted = result.rows[0]
    console.info(`[admin] Managed PC deleted: id=${deleted.id} deviceId=${deleted.device_id}`)
    res.json({
      status: 'ok',
      deleted: { id: deleted.id, deviceId: deleted.device_id },
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    console.error('[admin] Managed PC delete failed:', error)
    res.status(503).json({
      status: 'error',
      error: 'PC를 삭제하지 못했습니다.',
      timestamp: new Date().toISOString(),
    })
  }
})

export default router
