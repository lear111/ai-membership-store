import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { after, before, test } from 'node:test'
import { createApp } from '../../src/app.ts'
import { createDatabase, checkDatabase } from '../../src/db/client.ts'
import { operationalStatus } from '../../src/http/operational-status.ts'
import {
  COOKIE_NAME,
  newToken,
  tokenHash,
} from '../../src/modules/auth/security.ts'
import { queueExpiryReminders } from '../../src/modules/notifications/service.ts'
import { subscriptionService } from '../../src/modules/subscriptions/service.ts'
import { renewalFixture } from './renewal-fixture.ts'
import { activeCredentials, integrationEnvironment } from './support.ts'

const env = integrationEnvironment()
const db = createDatabase(env.DATABASE_URL)
const logs: string[] = []
// Only the request handler and outbox scanner are exercised. No sender is started.
const server = createApp(
  () => checkDatabase(db),
  {
    database: db,
    env: { ...env, EMAIL_NOTIFICATIONS_ENABLED: 'true' },
  },
  operationalStatus(null, (line) => logs.push(line)),
).listen(0, '127.0.0.1')
const hour = 3600000
const now = async () =>
  (await db.$queryRaw<{ now: Date }[]>`SELECT UTC_TIMESTAMP(3) AS now`)[0].now
const adminPath = '/admin/subscriptions'
let api: string, admin: string, adminId: string
async function session(userId: string) {
  const token = newToken()
  await db.session.create({
    data: {
      userId,
      tokenHash: tokenHash(token),
      expiresAt: new Date(Date.now() + hour),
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
  const user = await db.user.create({
    data: {
      ...(await activeCredentials()),
      role: 'ADMIN',
      status: 'ACTIVE',
      loginEmail: randomUUID() + '@example.test',
    },
  })
  adminId = user.id
  admin = await session(adminId)
})
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await db.$disconnect()
})

async function request(
  path: string,
  body?: unknown,
  cookie = admin,
  key: string = randomUUID(),
  origin = env.APP_BASE_URL,
) {
  const response = await fetch(api + path, {
    method: !body ? 'GET' : path.endsWith('/follow-up') ? 'PATCH' : 'POST',
    headers: {
      cookie,
      origin,
      'Content-Type': 'application/json',
      'X-Requested-With': 'MembershipStore',
      'Idempotency-Key': key,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}
async function get(path: string, cookie = admin) {
  const result = await request(path, undefined, cookie)
  assert.equal(result.status, 200)
  return result.body
}

test('active windows intersect filters, exclude expired and terminated rows, and page by expiry then ID', async () => {
  const instant = await now()
  const at = (hours: number) => new Date(+instant + hours * hour)
  const { buyer, subscription } = await renewalFixture(db, at(24))
  const rows = [0, 1, 1, 4, 25, 48, 49, 168, 169].map((offset, i) => ({
    ...subscription,
    id: randomUUID(),
    expiresAt: at(offset),
    status: i === 3 ? ('TERMINATED' as const) : ('ACTIVE' as const),
    formData: {},
    formSchemaSnapshot: { version: 1, fields: [] },
  }))
  await db.subscription.createMany({ data: rows })
  const base = adminPath + '?userId=' + buyer.id
  const ids = (list: { items: { id: string }[] }) =>
    list.items.map((row) => row.id)
  const first = [...[rows[1].id, rows[2].id].sort(), subscription.id]
  const second = [...first, rows[4].id, rows[5].id]
  const third = [...second, rows[6].id, rows[7].id]
  for (const [expiry, expected] of [
    ['NEXT_24H', first],
    ['NEXT_48H', second],
    ['UPCOMING', third],
  ] as const) {
    const page = await get(base + '&expiry=' + expiry)
    assert.deepEqual(ids(page), expected)
    assert.equal(page.total, expected.length)
    assert.equal(
      page.items[0].remainingSeconds,
      Math.ceil((+at(1) - Date.parse(page.serverNow)) / 1000),
    )
    assert.deepEqual(
      ids(await get(base + '&status=ACTIVE&expiry=' + expiry)),
      expected,
    )
  }
  assert.deepEqual(
    ids(await get(base + '&expiry=UPCOMING&pageSize=2&page=2')),
    third.slice(2, 4),
  )
  assert.deepEqual(
    ids(
      await get(
        base +
          '&expiry=NEXT_48H&from=' +
          at(25).toISOString() +
          '&to=' +
          at(25).toISOString(),
      ),
    ),
    [rows[4].id],
  )
  assert.deepEqual(ids(await get(base + '&expiry=EXPIRED')), [rows[0].id])
  assert.equal(
    (await get(base + '&expiry=UPCOMING&status=TERMINATED')).total,
    0,
  )
  assert.equal((await request(base + '&expiry=INVALID')).status, 400)
})

test('admin-only follow-up is isolated by subscription, replayable and private even with an in-flight renewal', async () => {
  const f = await renewalFixture(db, new Date(+(await now()) + 8 * hour))
  const id = f.subscription.id
  const path = adminPath + '/' + id
  const patch = path + '/follow-up'
  const owner = await session(f.buyer.id)
  const order = await db.order.create({
    data: f.orderData({ paymentStatus: 'PENDING_VERIFICATION' }),
  })
  const sibling = await db.subscription.create({
    data: {
      ...f.subscription,
      id: randomUUID(),
      formData: {},
      formSchemaSnapshot: { version: 1, fields: [] },
    },
  })
  const alias = '独立别名-' + randomUUID()
  const input = { version: 1, adminAlias: alias, followUpStatus: 'INTERESTED' }
  assert.equal((await request(patch, input, '')).status, 401)
  assert.equal((await request(patch, input, owner)).status, 403)
  assert.equal(
    (await request(patch, input, admin, randomUUID(), 'http://wrong.example'))
      .status,
    403,
  )
  assert.equal(
    (await request(patch, { ...input, renewalPriceFen: 1 })).status,
    400,
  )
  assert.equal(
    (await request(patch, { ...input, adminAlias: alias + '\n' })).status,
    400,
  )
  const key = randomUUID()
  const change = () => request(patch, input, admin, key)
  const [a, b] = await Promise.all([change(), change()])
  assert.equal(a.status, 200)
  assert.deepEqual(a, b)
  assert.deepEqual(await change(), a)
  assert.equal(
    (await request(patch, { ...input, adminAlias: null }, admin, key)).body
      .error.code,
    'IDEMPOTENCY_CONFLICT',
  )
  assert.equal((await request(patch, input)).status, 409)
  const result = await get(adminPath + '?search=' + encodeURIComponent(alias))
  assert.equal(result.total, 1)
  assert.equal(result.items[0].id, id)
  assert.equal(result.items[0].adminAlias, alias)
  assert.equal(result.items[0].followUpStatus, 'INTERESTED')
  assert.equal(result.items[0].renewalOrder.id, order.id)
  assert.equal(result.items[0].customerReminder.blockedBy, 'VERIFYING')
  const detail = (await get(path)).subscription
  assert.equal(detail.adminAlias, alias)
  assert.equal(detail.version, 2)
  const updated = await db.subscription.findUniqueOrThrow({ where: { id } })
  assert.deepEqual(updated, {
    ...f.subscription,
    adminAlias: alias,
    followUpStatus: 'INTERESTED',
    version: 2,
    updatedAt: updated.updatedAt,
  })
  assert.deepEqual(
    await db.subscription.findUnique({ where: { id: sibling.id } }),
    sibling,
  )
  assert.deepEqual(
    await db.order.findUnique({ where: { id: order.id } }),
    order,
  )
  assert.equal(
    await db.paymentTransaction.count({ where: { orderId: order.id } }),
    0,
  )
  for (const url of [
    '/customer/subscriptions',
    '/customer/subscriptions/' + id,
    '/customer/orders/' + order.id,
  ]) {
    const data = JSON.stringify(await get(url, owner))
    assert(!data.includes(alias))
    assert(!data.includes('adminAlias') && !data.includes('followUpStatus'))
  }
  const events = (await get(path + '/events')).items
  const audits = await db.adminAuditLog.findMany({
    where: { entityType: 'Subscription', entityId: id },
  })
  assert.equal(events.length, 1)
  assert.equal(audits.length, 1)
  assert.equal(events[0].afterJson.followUpStatus, 'INTERESTED')
  assert(!JSON.stringify([events, audits, logs]).includes(alias))
  const race = await Promise.all(
    ['DECLINED', 'CONTACTED'].map((followUpStatus) =>
      request(patch, { version: 2, followUpStatus }),
    ),
  )
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409])
  assert.equal(
    (await request(patch, { version: 3, adminAlias: null })).status,
    200,
  )
  assert.equal((await get(path)).subscription.adminAlias, null)
  assert.equal(
    (await get(adminPath + '?search=' + encodeURIComponent(alias))).total,
    0,
  )
})

test('direct renewal resets follow-up once and preserves alias, audit failure rolls back the entire edit', async () => {
  const { subscription } = await renewalFixture(db)
  const id = subscription.id
  const path = adminPath + '/' + id
  const key = randomUUID()
  const service = subscriptionService(db)
  const input = {
    version: 1,
    adminAlias: '保留别名',
    followUpStatus: 'CONTACTED' as const,
  }
  // An impossible audit requestId exceeds the database length only after the subscription and event writes.
  await assert.rejects(
    service.followUp(id, input, adminId, 'x'.repeat(100), key),
  )
  assert.deepEqual(
    await db.subscription.findUnique({ where: { id } }),
    subscription,
  )
  assert.equal(
    await db.subscriptionEvent.count({ where: { subscriptionId: id } }),
    0,
  )
  assert.equal(
    (await request(path + '/follow-up', input, admin, key)).status,
    200,
  )
  const renewKey = randomUUID()
  const renew = () =>
    request(
      path + '/renew',
      {
        version: 2,
        reason: '测试直接续订',
        newExpiresAt: new Date(
          +subscription.expiresAt + 24 * hour,
        ).toISOString(),
      },
      admin,
      renewKey,
    )
  const saved = await renew()
  assert.equal(saved.status, 200)
  assert.equal(saved.body.subscription.followUpStatus, 'PENDING')
  assert.equal(saved.body.subscription.adminAlias, input.adminAlias)
  assert.equal(
    (
      await request(path + '/follow-up', {
        version: 3,
        followUpStatus: 'DECLINED',
      })
    ).status,
    200,
  )
  assert.deepEqual(await renew(), saved)
  assert.equal((await get(path)).subscription.followUpStatus, 'DECLINED')
})

test('on-time and late-registered renewal completion reset follow-up; closing without payment does not', async () => {
  const clock = await now()
  for (const operation of ['fulfill', 'COMPLETED', 'NO_PAYMENT']) {
    const onTime = operation === 'fulfill'
    const f = await renewalFixture(
      db,
      new Date(+clock + (onTime ? hour : -hour)),
    )
    const id = f.subscription.id
    const deadline = f.subscription.expiresAt
    const alias = '原订阅别名'
    await db.subscription.update({
      where: { id },
      data: { adminAlias: alias, followUpStatus: 'CONTACTED' },
    })
    const order = await db.order.create({
      data: f.orderData({
        createdAt: new Date(+clock - 2 * hour),
        ...(operation !== 'NO_PAYMENT' && {
          paymentStatus: 'NOT_REQUIRED',
          fulfillmentStatus: 'PROCESSING',
          amountFen: 0,
        }),
      }),
    })
    const path =
      '/admin/orders/' +
      order.id +
      '/' +
      (onTime ? 'fulfill' : 'renewal-reconciliation')
    const result = await request(path, {
      expectedVersion: 1,
      ...(!onTime && { outcome: operation, reason: '到期核对' }),
      ...(operation !== 'NO_PAYMENT' && {
        fulfilledAt: new Date(Math.min(+clock, +deadline - 1)).toISOString(),
      }),
    })
    assert.equal(result.status, 200, result.body.error?.code)
    const saved = await db.subscription.findUniqueOrThrow({ where: { id } })
    assert.equal(saved.adminAlias, alias)
    assert.equal(
      saved.followUpStatus,
      operation === 'NO_PAYMENT' ? 'CONTACTED' : 'PENDING',
    )
    assert.equal(saved.version, operation === 'NO_PAYMENT' ? 1 : 2)
  }
})

test('current-cycle reminders match the real scanner, ignore other recipients and old periods, and resolve only effective orders', async () => {
  const clock = await now()
  const f = await renewalFixture(db, new Date(+clock + 32 * hour))
  const path = adminPath + '/' + f.subscription.id
  const original = await db.order.create({
    data: f.orderData({
      kind: 'INITIAL',
      subscriptionId: null,
      renewalDeadlineAt: null,
    }),
  })
  await db.subscription.update({
    where: { id: f.subscription.id },
    data: { sourceType: 'ORDER', sourceOrderId: original.id },
  })
  const order = await db.order.create({ data: f.orderData() })
  for (const extra of [
    { fulfillmentStatus: 'CANCELLED' as const, cancelledAt: clock },
    { fulfillmentStatus: 'COMPLETED' as const },
    { fulfillmentStatus: 'EXPIRED' as const },
    { renewalDeadlineAt: clock, createdAt: new Date(+clock - hour) },
  ])
    await db.order.create({ data: f.orderData(extra) })
  const target = {
    kind: 'CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER' as const,
    referenceId: f.subscription.id,
    cycle: '1:' + f.subscription.currentPeriodStartAt!.toISOString(),
    recipientId: f.buyer.id,
  }
  await db.emailNotification.createMany({
    data: [
      { ...target, cycle: 'previous', status: 'ACCEPTED', acceptedAt: clock },
      {
        ...target,
        recipientId: adminId,
        status: 'ACCEPTED',
        acceptedAt: clock,
      },
      {
        ...target,
        kind: 'ADMIN_SUBSCRIPTION_EXPIRY_REMINDER',
        recipientId: adminId,
        status: 'ACCEPTED',
        acceptedAt: clock,
      },
    ],
  })
  const initial = (await get(path)).subscription
  assert.equal(initial.customerReminder.status, null)
  assert.equal(initial.customerReminder.blockedBy, null)
  assert.deepEqual(initial.sourceOrder, {
    id: original.id,
    orderNo: original.orderNo,
  })
  assert.equal(initial.renewalOrder.id, order.id)
  assert.equal(initial.renewalOrder.orderNo, order.orderNo)
  await queueExpiryReminders(db)
  const where = { kind_referenceId_cycle_recipientId: target }
  assert.equal(
    (await db.emailNotification.findUniqueOrThrow({ where })).status,
    'PENDING',
  )
  assert.equal(
    (await get(path)).subscription.customerReminder.status,
    'PENDING',
  )
  for (const status of [
    'SENDING',
    'FAILED',
    'UNKNOWN',
    'SKIPPED',
    'ACCEPTED',
  ] as const) {
    await db.emailNotification.update({
      where,
      data: { status, acceptedAt: status === 'ACCEPTED' ? clock : null },
    })
    const list = await get(
      adminPath + '?sourceType=ORDER&userId=' + f.buyer.id + '&expiry=NEXT_48H',
    )
    assert.equal(list.total, 1)
    assert.equal(list.items[0].customerReminder.status, status)
  }
  await db.subscription.update({
    where: { id: f.subscription.id },
    data: { billingRevision: 2 },
  })
  assert.equal((await get(path)).subscription.customerReminder.status, null)
})
