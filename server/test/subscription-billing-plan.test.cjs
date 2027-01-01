const assert = require('node:assert/strict')
const { before, after, test } = require('node:test')
const { once } = require('node:events')
require('ts-node/register')
function stub(path, exports) {
  const id = require.resolve(path)
  require.cache[id] = { id, filename: id, loaded: true, exports }
}
let status
let portalCalls = 0
let checkoutCalls = 0
stub('../src/middleware/auth.ts', { requireAuth: (req, _res, next) => {
  req.user = { id: 'user', email: 'user@example.test', plan: 'free' }; next()
} })
stub('../src/config/polar.ts', { isPolarCheckoutConfigured: () => true, isPolarWebhookConfigured: () => true })
stub('../src/services/subscription.service.ts', {
  getSubscriptionStatus: async () => status,
  createCustomerPortalUrl: async () => { portalCalls++; return 'https://example.test/portal' },
  createPolarCheckout: async () => { checkoutCalls++; return 'https://example.test/checkout' },
})
let server, base
before(async () => {
  const express = require('express')
  const app = express()
  app.use(express.json())
  app.use('/subscription', require('../src/routes/subscription.ts').default)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  base = `http://127.0.0.1:${server.address().port}`
})
after(async () => { if (server) await new Promise(resolve => server.close(resolve)) })
test('관리자 FREE 지정은 결제 구독을 새 체크아웃으로 전환하지 않는다', async () => {
  status = { plan: 'free', basePlan: 'plus', status: 'active' }
  const response = await fetch(base + '/subscription/checkout', { method: 'POST' })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { url: 'https://example.test/portal', portal: true })
  assert.equal(portalCalls, 1)
  assert.equal(checkoutCalls, 0)
})
test('관리자 PRO 지정은 종료된 결제 구독을 활성 구독으로 취급하지 않는다', async () => {
  status = { plan: 'pro', basePlan: 'free', status: 'canceled' }
  const response = await fetch(base + '/subscription/checkout', { method: 'POST' })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { url: 'https://example.test/checkout' })
  assert.equal(portalCalls, 1)
  assert.equal(checkoutCalls, 1)
})
