const assert = require('node:assert/strict')
const { after, before, beforeEach, test } = require('node:test')
const { once } = require('node:events')
require('ts-node/register')

function stub(path, exports) {
  const id = require.resolve(path)
  require.cache[id] = { id, filename: id, loaded: true, exports }
}

stub('../src/config/env.ts', { BACKOFFICE_API_TOKEN: 'backoffice-test-token' })

const userId = '0f8c7a52-3b1e-4d7a-9c55-2a1b3c4d5e6f'
let account
let expires = false
let failExpiry = false
let savedAccount

function planRow() {
  return {
    id: account.id,
    email: account.email,
    base_plan: account.plan,
    plan_override: account.planOverride,
    plan_override_expires_at: account.planOverrideExpiresAt,
    effective_plan: account.planOverride && (!account.planOverrideExpiresAt || account.planOverrideExpiresAt > new Date()) ? account.planOverride : account.plan,
    email_verified: true,
    device_count: '0',
    created_at: account.createdAt,
    updated_at: account.updatedAt,
  }
}

const pool = {
  async connect() { return this },
  release() {},
  async query(sql, values) {
    if (sql === 'BEGIN') { savedAccount = structuredClone(account); return {} }
    if (sql === 'COMMIT') return {}
    if (sql === 'ROLLBACK') { account = savedAccount; return {} }
    if (sql.includes('COUNT(*)::text AS total')) return { rows: [{ total: '1' }] }
    if (sql.includes('COUNT(d.id)::text AS device_count')) {
      assert.deepEqual(values, ['', '%%', 25, 0])
      return { rows: [planRow()] }
    }
    if (sql.includes('SELECT id, email, plan AS base_plan')) {
      return { rows: values[0] === account.id ? [planRow()] : [] }
    }
    if (sql.includes('UPDATE users') && sql.includes('plan_override IS NOT DISTINCT FROM')) {
      const [id, nextOverride, expectedBasePlan, expectedOverride, durationDays, expectedOverrideExpiresAt] = values
      if (
        id !== account.id
        || account.plan !== expectedBasePlan
        || account.planOverride !== expectedOverride
        || (account.planOverrideExpiresAt?.toISOString() ?? null) !== expectedOverrideExpiresAt
      ) return { rows: [] }
      account.planOverrideExpiresAt = durationDays === null ? null : new Date(Date.now() + durationDays * 86400000)
      account.planOverride = nextOverride
      account.updatedAt = new Date('2026-12-10T04:00:01.000Z')
      return { rows: [planRow()] }
    }
    throw new Error(`Unexpected query: ${sql}`)
  },
}

stub('../src/config/db.ts', { __esModule: true, default: pool })
stub('../src/services/subscription.service.ts', {
  getSubscriptionStatus: async (_id, database) => {
    assert.equal(database, pool, 'Expiry must be part of the plan transaction')
    if (failExpiry) throw new Error('simulated expiry database failure')
    if (expires) account.plan = 'free'
    return { plan: account.planOverride ?? account.plan }
  },
})

const express = require('express')
let server
let base

before(async () => {
  const app = express()
  app.use(express.json())
  app.use('/api/admin', require('../src/routes/admin.ts').default)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  base = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve))
})

beforeEach(() => {
  expires = false
  failExpiry = false
  account = {
    id: userId,
    email: 'member@example.com',
    plan: 'plus',
    planOverride: null,
    planOverrideExpiresAt: null,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: new Date('2026-12-01T00:00:00.000Z'),
  }
})

async function request(path, { method = 'GET', body, token = 'backoffice-test-token' } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: await response.json() }
}

test('관리자 사용자 목록은 장비가 없는 계정과 플랜 원본/override/유효값을 구분한다', async () => {
  const result = await request('/api/admin/users')
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.pagination, { page: 1, pageSize: 25, total: 1 })
  assert.deepEqual(result.body.users[0], {
    id: userId,
    email: 'member@example.com',
    basePlan: 'plus',
    planOverride: null,
    planOverrideExpiresAt: null,
    effectivePlan: 'plus',
    emailVerified: true,
    deviceCount: 0,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  })
})

test('플랜 override 변경과 자동 복원은 base plan을 유지한다', async () => {
  const changed = await request(`/api/admin/users/${userId}/plan`, {
    method: 'PATCH',
    body: { planOverride: 'pro', expectedBasePlan: 'plus', expectedOverride: null, expectedOverrideExpiresAt: null, durationDays: null },
  })
  assert.equal(changed.status, 200)
  assert.equal(changed.body.user.basePlan, 'plus')
  assert.equal(changed.body.user.planOverride, 'pro')
  assert.equal(changed.body.user.effectivePlan, 'pro')

  const restored = await request(`/api/admin/users/${userId}/plan`, {
    method: 'PATCH',
    body: { planOverride: null, expectedBasePlan: 'plus', expectedOverride: 'pro', expectedOverrideExpiresAt: null, durationDays: null },
  })
  assert.equal(restored.status, 200)
  assert.equal(restored.body.user.basePlan, 'plus')
  assert.equal(restored.body.user.planOverride, null)
  assert.equal(restored.body.user.effectivePlan, 'plus')
})

test('오래된 base/override 기대값은 409로 거절한다', async () => {
  account.planOverride = 'free'
  const result = await request(`/api/admin/users/${userId}/plan`, {
    method: 'PATCH',
    body: { planOverride: 'pro', expectedBasePlan: 'plus', expectedOverride: null, expectedOverrideExpiresAt: null, durationDays: null },
  })
  assert.equal(result.status, 409)
  assert.equal(result.body.code, 'PLAN_CONFLICT')
  assert.equal(account.planOverride, 'free')
})

test('인증과 입력 검증이 DB 변경보다 먼저 적용된다', async () => {
  assert.equal((await request('/api/admin/users', { token: 'wrong' })).status, 401)
  assert.equal((await request('/api/admin/users?page=0')).status, 400)
  assert.equal((await request(`/api/admin/users/not-a-uuid/plan`, {
    method: 'PATCH',
    body: { planOverride: 'enterprise', expectedBasePlan: 'plus', expectedOverride: null, expectedOverrideExpiresAt: null, durationDays: null },
  })).status, 400)
  assert.equal(account.planOverride, null)
})


test('자동 복원은 만료된 결제 플랜을 정리한 결과를 반환한다', async () => {
  account.planOverride = 'pro'
  expires = true
  const result = await request(`/api/admin/users/${userId}/plan`, {
    method: 'PATCH',
    body: { planOverride: null, expectedBasePlan: 'plus', expectedOverride: 'pro', expectedOverrideExpiresAt: null, durationDays: null },
  })
  assert.equal(result.status, 200)
  assert.equal(result.body.previous.planOverride, 'pro')
  assert.equal(result.body.previous.basePlan, 'plus')
  assert.equal(result.body.user.basePlan, 'free')
  assert.equal(result.body.user.effectivePlan, 'free')
  assert.equal(result.body.user.planOverride, null)
})

test('자동 복원 중 구독 조회 실패는 override 변경까지 롤백한다', async () => {
  account.planOverride = 'pro'
  failExpiry = true
  const result = await request(`/api/admin/users/${userId}/plan`, {
    method: 'PATCH',
    body: { planOverride: null, expectedBasePlan: 'plus', expectedOverride: 'pro', expectedOverrideExpiresAt: null, durationDays: null },
  })
  assert.equal(result.status, 503)
  assert.equal(account.planOverride, 'pro')
  assert.equal(account.plan, 'plus')
})

test('기간 지정, 같은 플랜 기간 재설정, 오래된 만료일 거절과 자동 복원', async () => {
  const command = { planOverride: 'pro', expectedBasePlan: 'plus', expectedOverride: null,
    expectedOverrideExpiresAt: null, durationDays: 30 }
  const before = Date.now()
  const first = await request(`/api/admin/users/${userId}/plan`, { method: 'PATCH', body: command })
  assert.equal(first.status, 200)
  const expiry = first.body.user.planOverrideExpiresAt
  assert.ok(Date.parse(expiry) >= before + 30 * 86400000)
  assert.ok(Date.parse(expiry) <= Date.now() + 30 * 86400000)
  const renewed = await request(`/api/admin/users/${userId}/plan`, { method: 'PATCH',
    body: { ...command, expectedOverride: 'pro', expectedOverrideExpiresAt: expiry, durationDays: 7 } })
  assert.equal(renewed.status, 200)
  const stale = await request(`/api/admin/users/${userId}/plan`, { method: 'PATCH',
    body: { ...command, expectedOverride: 'pro', expectedOverrideExpiresAt: expiry, durationDays: 90 } })
  assert.equal(stale.status, 409)
  const restored = await request(`/api/admin/users/${userId}/plan`, { method: 'PATCH',
    body: { ...command, planOverride: null, durationDays: null, expectedOverride: 'pro',
      expectedOverrideExpiresAt: renewed.body.user.planOverrideExpiresAt } })
  assert.equal(restored.status, 200)
  assert.equal(restored.body.user.planOverrideExpiresAt, null)
})

test('잘못된 기간과 이전 만료일을 DB 쓰기 전에 거절', async () => {
  const command = { planOverride: 'plus', expectedBasePlan: 'plus', expectedOverride: null,
    expectedOverrideExpiresAt: null, durationDays: 30 }
  for (const durationDays of [undefined, 0, -1, 1.5, 3651, '30']) {
    assert.equal((await request(`/api/admin/users/${userId}/plan`, {
      method: 'PATCH', body: { ...command, durationDays },
    })).status, 400)
  }
  for (const expectedOverrideExpiresAt of [undefined, 'garbage', '2026-01-01', 2]) {
    assert.equal((await request(`/api/admin/users/${userId}/plan`, {
      method: 'PATCH', body: { ...command, expectedOverrideExpiresAt },
    })).status, 400)
  }
  assert.equal(account.planOverride, null)
})
