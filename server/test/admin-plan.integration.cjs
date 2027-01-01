const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { execFileSync } = require('node:child_process')
const { mkdtempSync, rmSync } = require('node:fs')
const { once } = require('node:events')
const root = require('node:path').resolve(__dirname, '..')
const req = createRequire(root + '/package.json')
req('ts-node/register')
assert.ok(process.env.PG_TEST_BINDIR, 'Set PG_TEST_BINDIR; only an isolated database is used')
const bin = process.env.PG_TEST_BINDIR + '/'
const dir = mkdtempSync('/tmp/pc-plan-integration-')
const run = (name, args) => execFileSync(bin + name, args, { stdio: ['ignore', 'pipe', 'pipe'] })
const stub = (path, exports) => {
  const id = req.resolve(root + path)
  req.cache[id] = { id, filename: id, loaded: true, exports }
}
let started = false, pool, server
;(async () => {
  try {
    run('initdb', ['-D', dir + '/data', '-A', 'trust', '--no-locale'])
    run('pg_ctl', ['-D', dir + '/data', '-l', dir + '/log', '-o', `-k ${dir} -h '' -p 55440`, '-w', 'start'])
    started = true
    run('psql', ['-h', dir, '-p', '55440', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-f', root + '/schema.sql'])
    pool = new (req('pg').Pool)({ host: dir, port: 55440, database: 'postgres' })
    stub('/src/config/db.ts', { __esModule: true, default: pool })
    stub('/src/config/env.ts', { BACKOFFICE_API_TOKEN: 'isolated-test-token', JWT_ACCESS_SECRET: 'test-only', JWT_REFRESH_SECRET: 'test-refresh' })
    stub('/src/config/app.ts', { makeApiUrl: path => 'https://example.test' + path })
    stub('/src/config/polar.ts', {
      checkoutLinkForPlan: () => null, getPolarClient: () => { throw new Error('No payment API in tests') },
      isPolarApiConfigured: () => false, planForProductId: id => id === 'product-plus' ? 'plus' : 'pro',
      productIdForPlan: () => 'product-plus',
    })
    stub('/src/services/email.service.ts', { sendEmailVerificationCode: async () => {}, sendPasswordResetCode: async () => {} })
    const userId = '00000000-0000-4000-8000-000000000001'
    await pool.query("INSERT INTO users(id,email,password_hash,plan,email_verified_at) VALUES ($1,'isolated@example.test','dummy','plus',NOW())", [userId])
    await pool.query('UPDATE users SET password_hash=$1 WHERE id=$2', [await req('bcryptjs').hash('test-password', 4), userId])
    const express = req('express')
    const app = express()
    app.use(express.json())
    app.use('/api/admin', req(root + '/src/routes/admin.ts').default)
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}`
    async function call(path, body, token = 'isolated-test-token') {
      const res = await fetch(base + path, {
        method: body ? 'PATCH' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      return { status: res.status, body: await res.json() }
    }
    const path = `/api/admin/users/${userId}/plan`
    assert.equal((await call('/api/admin/users', undefined, 'wrong')).status, 401)
    const list = await call('/api/admin/users?search=isolated&page=1')
    assert.equal(list.status, 200)
    assert.equal(list.body.users[0].deviceCount, 0)
    assert.equal(list.body.users[0].basePlan, 'plus')
    const changed = await call(path, { planOverride: 'pro', expectedBasePlan: 'plus', expectedOverride: null, expectedOverrideExpiresAt: null, durationDays: null })
    assert.equal(changed.status, 200)
    assert.equal(changed.body.user.effectivePlan, 'pro')
    assert.equal(changed.body.previous.effectivePlan, 'plus')
    assert.equal((await call(path, { planOverride: 'free', expectedBasePlan: 'plus', expectedOverride: null, expectedOverrideExpiresAt: null, durationDays: null })).status, 409)
    const subscription = req(root + '/src/services/subscription.service.ts')
    // Finite plans are enforced by real PostgreSQL reads and subscription/login/refresh paths.
    const durationStart = Date.now()
    const finite = await call(path, { planOverride: 'pro', expectedBasePlan: 'plus', expectedOverride: 'pro',
      expectedOverrideExpiresAt: null, durationDays: 30 })
    assert.equal(finite.status, 200)
    const expiry = finite.body.user.planOverrideExpiresAt
    assert.ok(Date.parse(expiry) >= durationStart + 30 * 86400000)
    assert.ok(Date.parse(expiry) <= Date.now() + 30 * 86400000)
    const auth = req(root + '/src/services/auth.service.ts')
    const loggedIn = await auth.loginUser('isolated@example.test', 'test-password')
    assert.equal(loggedIn.user.plan, 'pro')
    assert.equal((await subscription.getSubscriptionStatus(userId)).plan, 'pro')
    const renewed = await call(path, { planOverride: 'pro', expectedBasePlan: 'plus', expectedOverride: 'pro',
      expectedOverrideExpiresAt: expiry, durationDays: 7 })
    assert.equal(renewed.status, 200)
    assert.equal((await call(path, { planOverride: 'pro', expectedBasePlan: 'plus', expectedOverride: 'pro',
      expectedOverrideExpiresAt: expiry, durationDays: 90 })).status, 409)
    await pool.query("UPDATE users SET plan_override_expires_at=date_trunc('milliseconds', NOW())-INTERVAL '1 second' WHERE id=$1", [userId])
    const expiredList = await call('/api/admin/users')
    assert.equal(expiredList.body.users[0].effectivePlan, 'plus')
    assert.equal((await subscription.getSubscriptionStatus(userId)).plan, 'plus')
    assert.equal((await auth.loginUser('isolated@example.test', 'test-password')).user.plan, 'plus')
    assert.equal((await auth.refreshAccessToken(loggedIn.tokens.refreshToken)).user.plan, 'plus')
    const unlimited = await call(path, { planOverride: 'pro', expectedBasePlan: 'plus', expectedOverride: 'pro',
      expectedOverrideExpiresAt: expiredList.body.users[0].planOverrideExpiresAt, durationDays: null })
    assert.equal(unlimited.status, 200)
    assert.equal(unlimited.body.user.planOverrideExpiresAt, null)
    assert.equal((await subscription.getSubscriptionStatus(userId)).plan, 'pro')
    const event = {
      id: 'isolated-sub', productId: 'product-plus', customerId: 'isolated-customer',
      metadata: { userId }, customer: { externalId: userId }, status: 'active',
      createdAt: new Date(), modifiedAt: new Date(), currentPeriodEnd: new Date(Date.now() + 86400000),
      cancelAtPeriodEnd: false,
    }
    await subscription.syncPolarSubscription(event)
    assert.equal((await subscription.getSubscriptionStatus(userId)).plan, 'pro')
    assert.equal((await pool.query('SELECT plan_override FROM users WHERE id=$1', [userId])).rows[0].plan_override, 'pro')
    await pool.query("UPDATE subscriptions SET status='canceled', cancel_at_period_end=TRUE, current_period_end=NOW()-INTERVAL '1 day' WHERE user_id=$1", [userId])
    const restored = await call(path, { planOverride: null, expectedBasePlan: 'plus', expectedOverride: 'pro', expectedOverrideExpiresAt: null, durationDays: null })
    assert.equal(restored.status, 200)
    assert.equal(restored.body.user.basePlan, 'free')
    assert.equal(restored.body.user.effectivePlan, 'free')
    assert.equal(restored.body.user.planOverride, null)
    assert.equal(restored.body.previous.planOverride, 'pro')
    const db = (await pool.query('SELECT plan,plan_override FROM users WHERE id=$1', [userId])).rows[0]
    assert.deepEqual(db, { plan: 'free', plan_override: null })
    console.log('PASS: isolated PostgreSQL + Express: finite duration, renewal, expiry CAS, expired list/login/refresh/subscription, unlimited, Polar preservation, automatic restore.')
  } finally {
    if (server) await new Promise(resolve => server.close(resolve))
    if (pool) await pool.end()
    if (started) run('pg_ctl', ['-D', dir + '/data', '-m', 'fast', '-w', 'stop'])
    rmSync(dir, { recursive: true, force: true })
  }
})().catch(error => { console.error(error); process.exitCode = 1 })
