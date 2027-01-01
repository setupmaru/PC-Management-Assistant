const assert = require('node:assert/strict')
const { beforeEach, test } = require('node:test')
require('ts-node/register')

function stub(path, exports) {
  const id = require.resolve(path)
  require.cache[id] = { id, filename: id, loaded: true, exports }
}

let row
let updates
const pool = {
  async query(sql) {
    if (sql.includes('SELECT u.plan, u.plan_override')) return { rows: [row] }
    if (sql.includes("UPDATE users SET plan = 'free'")) {
      updates++
      row.plan = 'free'
      return { rows: [] }
    }
    throw new Error(`Unexpected query: ${sql}`)
  },
}

stub('../src/config/db.ts', { __esModule: true, default: pool })
stub('../src/config/app.ts', { makeApiUrl: (path) => `https://example.test${path}` })
stub('../src/config/env.ts', { JWT_ACCESS_SECRET: 'test-secret' })
stub('../src/config/polar.ts', {
  checkoutLinkForPlan: () => null,
  getPolarClient: () => { throw new Error('not used') },
  isPolarApiConfigured: () => false,
  planForProductId: () => null,
  productIdForPlan: () => 'product',
})

const { getSubscriptionStatus } = require('../src/services/subscription.service.ts')

beforeEach(() => {
  updates = 0
  row = {
    plan: 'free',
    plan_override: 'pro',
    plan_override_expires_at: null,
    status: null,
    current_period_end: null,
    cancel_at_period_end: null,
    provider_subscription_id: null,
  }
})

test('관리자 override가 결제 기준 플랜보다 우선한다', async () => {
  const result = await getSubscriptionStatus('user-id')
  assert.equal(result.plan, 'pro')
  assert.equal(updates, 0)
})

test('구독 만료는 base plan만 free로 바꾸고 override를 유지한다', async () => {
  row.plan = 'pro'
  row.plan_override = 'plus'
  row.status = 'canceled'
  row.cancel_at_period_end = true
  row.current_period_end = new Date('2020-01-01T00:00:00.000Z')
  row.provider_subscription_id = 'polar-subscription'

  const result = await getSubscriptionStatus('user-id')
  assert.equal(updates, 1)
  assert.equal(row.plan, 'free')
  assert.equal(row.plan_override, 'plus')
  assert.equal(result.plan, 'plus')
})


test('기간 지정 플랜은 만료 직전까지 적용되고 만료 시 결제 기준으로 돌아간다', async (t) => {
  const now = new Date('2026-12-10T10:00:00.000Z').getTime()
  t.mock.method(Date, 'now', () => now)
  row.plan = 'plus'
  row.plan_override_expires_at = new Date(now + 1)
  assert.equal((await getSubscriptionStatus('user-id')).plan, 'pro')
  row.plan_override_expires_at = new Date(now)
  assert.equal((await getSubscriptionStatus('user-id')).plan, 'plus')
  row.plan_override_expires_at = new Date(now - 1)
  assert.equal((await getSubscriptionStatus('user-id')).plan, 'plus')
  assert.equal(updates, 0)
})

test('지정 기간과 결제 구독이 모두 만료되면 FREE로 돌아간다', async () => {
  row.plan = 'plus'
  row.plan_override_expires_at = new Date('2020-01-01T00:00:00.000Z')
  row.cancel_at_period_end = true
  row.current_period_end = new Date('2020-01-01T00:00:00.000Z')
  row.provider_subscription_id = 'expired'
  assert.equal((await getSubscriptionStatus('user-id')).plan, 'free')
})
