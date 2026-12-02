import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { after, before, test } from 'node:test'
import sharp from 'sharp'
import { createApp } from '../../src/app.ts'
import { createDatabase, checkDatabase } from '../../src/db/client.ts'
import {
  COOKIE_NAME,
  newToken,
  tokenHash,
} from '../../src/modules/auth/security.ts'
import { subscriptionService } from '../../src/modules/subscriptions/service.ts'
import { orderTimeoutService } from '../../src/modules/orders/timeout.ts'
import { wechatPaymentService } from '../../src/modules/settings/wechat-payment.ts'
import { renewalFixture } from './renewal-fixture.ts'
import { activeCredentials, integrationEnvironment } from './support.ts'

const env = integrationEnvironment()
const db = createDatabase(env.DATABASE_URL)
const server = createApp(() => checkDatabase(db), { database: db, env }).listen(
  0,
  '127.0.0.1',
)
let api: string
let adminId: string, adminCookie: string
const day = 86400000
async function session(userId: string) {
  const token = newToken()
  await db.session.create({
    data: {
      userId,
      tokenHash: tokenHash(token),
      expiresAt: new Date(Date.now() + day),
    },
  })
  return COOKIE_NAME + '=' + token
}
before(async () => {
  await once(server, 'listening')
  api =
    'http://127.0.0.1:' +
    (server.address() as { port: number }).port +
    '/api/v1'
  const admin = await db.user.create({
    data: {
      ...(await activeCredentials()),
      loginEmail: randomUUID() + '@example.test',
      role: 'ADMIN',
      status: 'ACTIVE',
    },
  })
  adminId = admin.id
  adminCookie = await session(admin.id)
})
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await db.$disconnect()
})

async function request(
  path: string,
  cookie = adminCookie,
  input?: unknown,
  key: string = randomUUID(),
) {
  const response = await fetch(api + path, {
    method: input === undefined ? 'GET' : 'POST',
    headers: {
      cookie,
      origin: env.APP_BASE_URL,
      'Content-Type': 'application/json',
      'X-Requested-With': 'MembershipStore',
      'Idempotency-Key': key,
    },
    body: input === undefined ? undefined : JSON.stringify(input),
  })
  return { status: response.status, body: await response.json() }
}
async function ok(
  path: string,
  cookie = adminCookie,
  input?: unknown,
  key?: string,
) {
  const result = await request(path, cookie, input, key)
  assert([200, 201].includes(result.status), JSON.stringify(result))
  return result.body
}
const customerPath = (id: string) => '/customer/subscriptions/' + id
const manage = (id: string, suffix: string) =>
  '/admin/orders/' + id + '/' + suffix
const loadSubscription = (id: string) =>
  db.subscription.findUniqueOrThrow({ where: { id } })
const recordTime = async () =>
  (await db.$queryRaw<{ now: Date }[]>`SELECT UTC_TIMESTAMP(3) AS now`)[0].now

test('owned quote, repricing, WeChat claim, exact receipt and one fulfillment through HTTP', async () => {
  const f = await renewalFixture(db)
  const owner = await session(f.buyer.id)
  const other = await session((await renewalFixture(db)).buyer.id)
  const quote = customerPath(f.subscription.id)
  assert.equal((await request(quote + '/renewal-quote', other)).status, 404)
  assert.equal(
    (
      await request(quote + '/renewal-orders', other, {
        displayedAmountFen: 1750,
      })
    ).status,
    404,
  )
  assert.equal(
    (await ok(quote + '/renewal-quote', owner)).quote.amountFen,
    1750,
  )
  assert.equal(
    await db.order.count({ where: { subscriptionId: f.subscription.id } }),
    0,
  )
  await db.subscription.update({
    where: { id: f.subscription.id },
    data: { renewalPriceFen: 999 },
  })
  const change = await ok(quote + '/renewal-orders', owner, {
    displayedAmountFen: 1750,
  })
  assert.equal(change.quote.amountFen, 999)
  const key = randomUUID()
  const { order } = await ok(
    quote + '/renewal-orders',
    owner,
    { displayedAmountFen: 999 },
    key,
  )
  assert.deepEqual(
    (
      await ok(
        quote + '/renewal-orders',
        owner,
        { displayedAmountFen: 999 },
        key,
      )
    ).order,
    order,
  )
  const buyerOrder = '/customer/orders/' + order.id
  await db.appSettings.upsert({
    where: { id: 1 },
    create: { storeName: 'Fixture', ownerEmail: 'support@example.test' },
    update: {},
  })
  const qr = wechatPaymentService(db, env.WECHAT_QR_STORAGE_DIR)
  const actor = { actorAdminId: adminId, requestId: randomUUID() }
  await qr.upload(
    await sharp({
      create: { width: 64, height: 64, channels: 3, background: 'white' },
    })
      .png()
      .toBuffer(),
    actor,
  )
  await qr.setEnabled(true, actor)
  const qrResponse = await fetch(api + buyerOrder + '/wechat-qr', {
    headers: { cookie: owner },
  })
  assert.equal(qrResponse.status, 200)
  assert.match(qrResponse.headers.get('content-type') ?? '', /^image\/png/)
  assert.equal((await request(buyerOrder + '/wechat-qr', other)).status, 404)
  assert.equal(
    (
      await request(buyerOrder + '/payment-claim', other, {
        expectedVersion: 1,
      })
    ).status,
    404,
  )
  const claim = await ok(buyerOrder + '/payment-claim', owner, {
    expectedVersion: 1,
  })
  assert.equal(claim.order.paymentStatus, 'PENDING_VERIFICATION')
  assert.equal(
    await db.paymentTransaction.count({ where: { orderId: order.id } }),
    0,
  )
  const payment = {
    channel: 'WECHAT',
    occurredAt: (await recordTime()).toISOString(),
  }
  const wrong = await ok(
    manage(order.id, 'payment-transactions'),
    adminCookie,
    { ...payment, amountFen: 998, expectedVersion: 2 },
  )
  const transaction = (id: string, op: string) =>
    '/admin/payment-transactions/' + id + '/' + op
  assert.equal(
    (
      await request(
        transaction(wrong.paymentTransaction.id, 'confirm'),
        adminCookie,
        { expectedVersion: 3 },
      )
    ).body.error.code,
    'PAYMENT_AMOUNT_MISMATCH',
  )
  await ok(transaction(wrong.paymentTransaction.id, 'fail'), adminCookie, {
    expectedVersion: 3,
    reason: '证据核对未发现相符款项',
  })
  const right = await ok(
    manage(order.id, 'payment-transactions'),
    adminCookie,
    { ...payment, amountFen: 999, expectedVersion: 4 },
  )
  assert.equal(
    (
      await request(
        transaction(right.paymentTransaction.id, 'confirm'),
        owner,
        { expectedVersion: 5 },
      )
    ).status,
    403,
  )
  const paid = await ok(
    transaction(right.paymentTransaction.id, 'confirm'),
    adminCookie,
    { expectedVersion: 5 },
  )
  assert.equal(paid.order.paymentStatus, 'PAID')
  assert.deepEqual(
    (await loadSubscription(f.subscription.id)).expiresAt,
    f.subscription.expiresAt,
  )
  const fulfillKey = randomUUID()
  const fulfilledAt = (await recordTime()).toISOString()
  const [a, b] = await Promise.all(
    [1, 2].map(() =>
      ok(
        manage(order.id, 'fulfill'),
        adminCookie,
        { expectedVersion: 6, fulfilledAt },
        fulfillKey,
      ),
    ),
  )
  assert.deepEqual(a, b)
  assert.equal(a.order.fulfillmentStatus, 'COMPLETED')
  const after = await loadSubscription(f.subscription.id)
  assert(after.expiresAt > f.subscription.expiresAt)
  assert.deepEqual(after.startedAt, f.subscription.startedAt)
  assert.deepEqual(after.sourceOrderId, f.subscription.sourceOrderId)
  assert.equal(after.earlyRenewalOrderId, order.id)
  assert.equal(
    await db.subscriptionEvent.count({
      where: { orderId: order.id, eventType: 'RENEWED' },
    }),
    1,
  )
})

async function expired(
  paymentStatus: 'UNPAID' | 'PAID' | 'NOT_REQUIRED' = 'UNPAID',
) {
  const observed = await recordTime()
  const deadline = new Date(+observed - 60_000)
  const occurredAt = new Date(+deadline - 1000)
  const f = await renewalFixture(db, deadline)
  const order = await db.order.create({
    data: f.orderData({
      createdAt: new Date(+deadline - day),
      paymentStatus,
      fulfillmentStatus:
        paymentStatus === 'UNPAID' ? 'NOT_STARTED' : 'PROCESSING',
      amountFen: paymentStatus === 'NOT_REQUIRED' ? 0 : 1750,
      ...(paymentStatus === 'PAID'
        ? { paidAt: occurredAt, paymentConfirmedAt: occurredAt }
        : {}),
    }),
  })
  if (paymentStatus === 'PAID')
    await db.paymentTransaction.create({
      data: {
        orderId: order.id,
        kind: 'PAYMENT',
        channel: 'WECHAT',
        amountFen: 1750,
        status: 'CONFIRMED',
        occurredAt,
        confirmedAt: occurredAt,
        createdByAdminId: adminId,
        confirmedByAdminId: adminId,
      },
    })
  return {
    order,
    f,
    occurredAt,
    performedAt: new Date(+deadline - 1).toISOString(),
  }
}

test('expired positive and zero orders preserve real completion times and restore only automatic expiry', async () => {
  for (const status of ['PAID', 'NOT_REQUIRED'] as const) {
    const { order, f, performedAt } = await expired(status)
    await subscriptionService(db).autoTerminate()
    assert.equal(
      (await loadSubscription(f.subscription.id)).status,
      'TERMINATED',
    )
    assert.equal(
      (
        await request(manage(order.id, 'fulfill'), adminCookie, {
          expectedVersion: 1,
          fulfilledAt: performedAt,
        })
      ).status,
      409,
    )
    const merged = await ok(
      manage(order.id, 'renewal-reconciliation'),
      adminCookie,
      {
        expectedVersion: 1,
        outcome: 'COMPLETED',
        fulfilledAt: performedAt,
        reason: '供应商记录证明截止前完成',
      },
    )
    assert.equal(merged.order.fulfilledAt, performedAt)
    assert.equal(merged.order.paymentStatus, status)
    assert.equal((await loadSubscription(f.subscription.id)).status, 'ACTIVE')
    const finished = await db.orderEvent.findFirstOrThrow({
      where: { orderId: order.id, eventType: 'COMPLETED' },
    })
    assert(finished.createdAt > new Date(performedAt))
    assert.equal(
      (
        await request(manage(order.id, 'renewal-reconciliation'), adminCookie, {
          expectedVersion: merged.order.version,
          outcome: 'REFUND_PENDING',
          reason: '重复结案',
        })
      ).status,
      409,
    )
  }
})

test('out-of-window payment endpoints reject and reconciliation preserves full receipts through refund failure and retry', async () => {
  const { order, f } = await expired()
  const owner = await session(f.buyer.id)
  assert.equal(
    (
      await request('/customer/orders/' + order.id + '/payment-claim', owner, {
        expectedVersion: 1,
      })
    ).status,
    409,
  )
  assert.equal(
    (await request('/customer/orders/' + order.id + '/wechat-qr', owner))
      .status,
    404,
  )
  const occurredAt = (await recordTime()).toISOString()
  const receipt = {
    amountFen: 1750,
    channel: 'WECHAT',
    occurredAt,
    externalReference: 'isolated-verified',
  }
  const close = {
    expectedVersion: 1,
    outcome: 'REFUND_PENDING',
    reason: '已核实实收，未完成服务',
  }
  const incorrect = await db.paymentTransaction.create({
    data: {
      orderId: order.id,
      kind: 'PAYMENT',
      channel: 'WECHAT',
      status: 'PENDING',
      amountFen: 999,
      occurredAt: order.createdAt,
      createdByAdminId: adminId,
      note: '原始误登记，须保留',
    },
  })
  for (const amountFen of [1749, 1751]) {
    assert.equal(
      (
        await request(manage(order.id, 'renewal-reconciliation'), adminCookie, {
          ...close,
          receipt: { ...receipt, amountFen },
        })
      ).body.error.code,
      'PAYMENT_AMOUNT_MISMATCH',
    )
    assert.equal(
      await db.paymentTransaction.count({
        where: { orderId: order.id, status: 'CONFIRMED' },
      }),
      0,
    )
  }
  const settled = await ok(
    manage(order.id, 'renewal-reconciliation'),
    adminCookie,
    { ...close, receipt, failedAttemptIds: [incorrect.id] },
  )
  const retained = await db.paymentTransaction.findUniqueOrThrow({
    where: { id: incorrect.id },
  })
  assert.equal(retained.status, 'FAILED')
  assert.equal(retained.note, incorrect.note)
  assert.equal(retained.amountFen, incorrect.amountFen)
  assert.equal(settled.order.paymentStatus, 'REFUND_PENDING')
  assert.equal(settled.order.paidAt, occurredAt)
  assert.deepEqual(
    (await loadSubscription(f.subscription.id)).expiresAt,
    f.subscription.expiresAt,
  )
  const register = async (expectedVersion: number) =>
    ok(manage(order.id, 'refunds'), adminCookie, {
      ...receipt,
      expectedVersion,
    })
  const first = await register(settled.order.version)
  const failed = await ok(
    '/admin/payment-transactions/' +
      first.paymentTransaction.id +
      '/fail-refund',
    adminCookie,
    {
      reason: '外部退款未成功',
      expectedVersion: first.order.version,
    },
  )
  const second = await register(failed.order.version)
  const refund = await ok(
    '/admin/payment-transactions/' +
      second.paymentTransaction.id +
      '/confirm-refund',
    adminCookie,
    { expectedVersion: second.order.version },
  )
  assert.equal(refund.order.paymentStatus, 'REFUNDED')
  assert.equal(
    await db.paymentTransaction.count({
      where: { orderId: order.id, kind: 'PAYMENT', status: 'CONFIRMED' },
    }),
    1,
  )
})

test('manual termination is never cleared and expired no-payment closure is replayable', async () => {
  const { order, f, performedAt } = await expired('NOT_REQUIRED')
  await db.subscription.update({
    where: { id: f.subscription.id },
    data: {
      status: 'TERMINATED',
      terminatedAt: new Date(performedAt),
      terminationReason: '管理员终止',
    },
  })
  assert.equal(
    (
      await request(manage(order.id, 'renewal-reconciliation'), adminCookie, {
        expectedVersion: 1,
        outcome: 'COMPLETED',
        fulfilledAt: performedAt,
        reason: '终止后尝试补登记',
      })
    ).status,
    409,
  )
  const intent = {
    expectedVersion: 1,
    outcome: 'NO_PAYMENT',
    reason: '复核未实收且未续上',
  }
  const key = randomUUID()
  const closed = await ok(
    manage(order.id, 'renewal-reconciliation'),
    adminCookie,
    intent,
    key,
  )
  assert.equal(closed.order.fulfillmentStatus, 'CANCELLED')
  assert.equal(closed.order.paymentStatus, 'NOT_REQUIRED')
  assert.deepEqual(
    await ok(
      manage(order.id, 'renewal-reconciliation'),
      adminCookie,
      intent,
      key,
    ),
    closed,
  )
  assert.equal(
    (await loadSubscription(f.subscription.id)).terminationReason,
    '管理员终止',
  )
})

test('late verification cannot justify pre-cutoff fulfillment and reconciliation outcomes serialize', async () => {
  const { order, performedAt, occurredAt } = await expired('PAID')
  const verifiedAfterCutoff = await recordTime()
  await db.paymentTransaction.updateMany({
    where: { orderId: order.id },
    data: { confirmedAt: verifiedAfterCutoff },
  })
  await db.order.update({
    where: { id: order.id },
    data: {
      paymentConfirmedAt: verifiedAfterCutoff,
      version: { increment: 1 },
    },
  })
  const path = manage(order.id, 'renewal-reconciliation')
  const complete = {
    outcome: 'COMPLETED',
    expectedVersion: 2,
    fulfilledAt: performedAt,
    reason: '验证不允许收款后倒填履约',
  }
  assert.equal((await request(path, adminCookie, complete)).status, 409)
  assert.equal(
    (
      await ok(path, adminCookie, {
        outcome: 'REFUND_PENDING',
        expectedVersion: 2,
        reason: '已核实全额到账',
      })
    ).order.paidAt,
    occurredAt.toISOString(),
  )

  const racing = await expired('PAID')
  const endpoint = manage(racing.order.id, 'renewal-reconciliation')
  await orderTimeoutService(db)()
  const frozen = await db.order.findUniqueOrThrow({
    where: { id: racing.order.id },
  })
  assert.equal(frozen.fulfillmentStatus, 'EXPIRED')
  const stale = await request(endpoint, adminCookie, {
    ...complete,
    expectedVersion: racing.order.version,
    fulfilledAt: racing.performedAt,
  })
  assert.equal(stale.body.error.code, 'VERSION_CONFLICT')
  const [completed, refund] = await Promise.all([
    request(endpoint, adminCookie, {
      ...complete,
      expectedVersion: frozen.version,
      fulfilledAt: racing.performedAt,
    }),
    request(endpoint, adminCookie, {
      outcome: 'REFUND_PENDING',
      expectedVersion: frozen.version,
      reason: '已核实全额到账',
    }),
  ])
  assert.deepEqual(
    [completed.status, refund.status].sort(),
    [200, 409],
    JSON.stringify(
      [completed, refund].map((result) => ({
        status: result.status,
        code: result.body.error?.code,
      })),
    ),
  )
  const entitlement = await loadSubscription(racing.f.subscription.id)
  assert.equal(
    entitlement.earlyRenewalOrderId,
    completed.status === 200 ? racing.order.id : null,
  )
  assert.equal(
    await db.orderEvent.count({
      where: {
        orderId: racing.order.id,
        eventType: { in: ['COMPLETED', 'CANCELLED'] },
      },
    }),
    1,
  )
})

test('repurchase is offered after natural expiry only once unresolved renewal orders are settled', async () => {
  const { order, f } = await expired()
  const customer = await session(f.buyer.id)
  const quotePath = customerPath(f.subscription.id) + '/renewal-quote'
  assert.equal(
    (await ok(quotePath, customer)).order.fulfillmentStatus,
    'EXPIRED',
  )
  const detail = await ok('/customer/orders/' + order.id, customer)
  assert.equal(
    detail.order.renewalDeadlineAt,
    f.subscription.expiresAt.toISOString(),
  )
  assert(Date.parse(detail.order.renewalClockAt) >= +f.subscription.expiresAt)
  await subscriptionService(db).autoTerminate()
  await ok(manage(order.id, 'renewal-reconciliation'), adminCookie, {
    expectedVersion: 1,
    outcome: 'NO_PAYMENT',
    reason: '未收款也未履约',
  })
  assert.equal(
    (await request(quotePath, customer)).body.error.code,
    'RENEWAL_SUBSCRIPTION_EXPIRED',
  )
})
