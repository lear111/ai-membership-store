import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { after, before, test } from 'node:test'
import { createApp } from '../../src/app.ts'
import { createDatabase } from '../../src/db/client.ts'
import {
  COOKIE_NAME,
  newToken,
  tokenHash,
} from '../../src/modules/auth/security.ts'
import { customerWechatPayment } from '../../src/modules/orders/payment-claim.ts'
import { offlinePaymentService } from '../../src/modules/orders/payments.ts'
import { startExpiryScheduler } from '../../src/modules/subscriptions/scheduler.ts'
import {
  emailWorker,
  queueExpiryReminders,
} from '../../src/modules/notifications/service.ts'
import type { NotificationMessage } from '../../src/modules/notifications/tencent-ses.ts'
import {
  notificationRecords,
  notificationQuery,
} from '../../src/modules/notifications/records.ts'
import { activeCredentials, integrationEnvironment } from './support.ts'
import { renewalFixture } from './renewal-fixture.ts'

const env = integrationEnvironment()
const db = createDatabase(env.DATABASE_URL)
const now = async () =>
  (await db.$queryRaw<{ now: Date }[]>`SELECT UTC_TIMESTAMP(3) now`)[0].now
const createAdmin = async (
  extra: { status?: 'ACTIVE' | 'DISABLED'; notificationEmail?: string } = {},
) =>
  db.user.create({
    data: {
      ...(await activeCredentials()),
      loginEmail: randomUUID() + '@example.test',
      status: 'ACTIVE',
      role: 'ADMIN',
      ...extra,
    },
  })
const adminWithNotice = 'preferred-admin@example.test'
const hour = 3600000
let adminId: string
let fallbackId: string

before(async () => {
  adminId = (await createAdmin({ notificationEmail: adminWithNotice })).id
  fallbackId = (await createAdmin()).id
  await createAdmin({
    status: 'DISABLED',
    notificationEmail: 'disabled@example.test',
  })
  await db.appSettings.upsert({
    where: { id: 1 },
    create: {
      storeName: '隔离验收商店',
      ownerEmail: 'fixture@example.test',
      timezone: 'Asia/Shanghai',
    },
    update: {},
  })
})
after(() => db.$disconnect())

test('database enqueue failure rolls back the claim, version, event and request together', async () => {
  const f = await renewalFixture(db)
  const order = await db.order.create({ data: f.orderData() })
  const claim = customerWechatPayment(db, undefined, true)
  const key = randomUUID()
  const attempt = () =>
    claim.claim(order.id, f.buyer.id, 1, key, 'CUSTOMER', key)
  const sql = (input: string) =>
    execFileSync(
      'docker',
      [
        'exec',
        '-i',
        process.env.FOUNDATION_DB_TEST + '-mysql-1',
        'sh',
        '-c',
        'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --user=root --database=foundation_test',
      ],
      { input, stdio: 'pipe', timeout: 10000 },
    )
  sql(
    "CREATE TRIGGER fixture_email_reject BEFORE INSERT ON EmailNotification FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='FIXTURE_OUTBOX_UNAVAILABLE'",
  )
  try {
    await assert.rejects(attempt, /FIXTURE_OUTBOX_UNAVAILABLE/)
    assert.deepEqual(
      await db.order.findUnique({ where: { id: order.id } }),
      order,
    )
    assert.equal(await db.orderEvent.count({ where: { orderId: order.id } }), 0)
    assert.equal(
      await db.orderRevision.count({ where: { orderId: order.id } }),
      0,
    )
    assert.equal(
      await db.idempotencyRecord.count({ where: { actorUserId: f.buyer.id } }),
      0,
    )
  } finally {
    sql('DROP TRIGGER fixture_email_reject')
  }
})

test('disabled and historical claims stay silent; each new ordinary or renewal claim queues one task per active ADMIN', async () => {
  const f = await renewalFixture(db)
  await db.user.update({
    where: { id: f.buyer.id },
    data: { notificationEmail: 'customer-notice@example.test' },
  })
  const disabled = customerWechatPayment(db)
  const enabled = customerWechatPayment(db, undefined, true)
  const old = await db.order.create({ data: f.orderData() })
  await disabled.claim(
    old.id,
    f.buyer.id,
    1,
    randomUUID(),
    'CUSTOMER',
    'before-enable',
  )
  assert.equal(await db.emailNotification.count(), 0)
  const ordinary = await db.order.create({
    data: f.orderData({
      kind: 'INITIAL',
      subscriptionId: null,
      renewalDeadlineAt: null,
      createdAt: new Date(+(await now()) - 20 * hour),
    }),
  })
  const renewal = await db.order.create({ data: f.orderData() })
  const zero = await db.order.create({
    data: f.orderData({
      amountFen: 0,
      paymentStatus: 'NOT_REQUIRED',
      fulfillmentStatus: 'PROCESSING',
    }),
  })
  assert.equal(await db.emailNotification.count(), 0)
  await assert.rejects(
    enabled.claim(zero.id, f.buyer.id, 1, randomUUID(), 'CUSTOMER', 'zero'),
    { code: 'ORDER_NOT_PAYABLE' },
  )
  for (const order of [ordinary, renewal]) {
    const key = randomUUID()
    const claim = () =>
      enabled.claim(order.id, f.buyer.id, 1, key, 'CUSTOMER', 'new-event')
    assert.deepEqual(await claim(), await claim())
    const event = await db.orderEvent.findFirstOrThrow({
      where: { orderId: order.id },
    })
    const jobs = await db.emailNotification.findMany({
      where: { referenceId: event.id },
    })
    const active = await db.user.findMany({
      where: { role: 'ADMIN', status: 'ACTIVE' },
      select: { id: true },
    })
    assert.deepEqual(
      jobs.map((j) => j.recipientId).sort(),
      active.map((a) => a.id).sort(),
    )
    assert(
      jobs.every(
        (j) =>
          j.kind ===
          (order.kind === 'RENEWAL'
            ? 'ADMIN_RENEWAL_PAYMENT_CLAIMED'
            : 'ADMIN_ORDER_PAYMENT_CLAIMED'),
      ),
    )
  }

  await db.user.update({
    where: { id: f.buyer.id },
    data: { adminLabel: '客户\r\n备注\u001f甲' },
  })
  const messages: NotificationMessage[] = []
  const send = emailWorker(db, async (message) => {
    messages.push(message)
    return { status: 'REJECTED' }
  })
  await Promise.all([send(), send()])
  const pending = await db.emailNotification.findMany()
  assert(
    pending.every(
      (job) =>
        job.status === 'PENDING' &&
        job.attempts === 1 &&
        job.lastError === 'PROVIDER_REJECTED',
    ),
  )
  assert.equal(messages.length, pending.length)
  assert(messages.some((message) => message.address === adminWithNotice))
  const fallback = await db.user.findUniqueOrThrow({
    where: { id: fallbackId },
  })
  assert(messages.some((message) => message.address === fallback.loginEmail))
  assert(
    messages.every(
      (message) =>
        message.fields.registration_email === f.buyer.loginEmail &&
        message.fields.customer_name === '未设置昵称',
    ),
  )
  for (const message of messages) {
    const order =
      message.kind === 'ADMIN_RENEWAL_PAYMENT_CLAIMED' ? renewal : ordinary
    const title = order === renewal ? '续费订单待核款' : '订单待核款'
    assert.deepEqual(message.adminV13, {
      subject: '【隔离验收商店】' + title + ' · ' + order.orderNo,
      fields: {
        order_no: order.orderNo,
        product_type: '订阅商品',
        customer_display_name: '客户 备注 甲',
        customer_name: '未设置昵称',
        registration_email: f.buyer.loginEmail,
      },
    })
    assert(!('customer_display_name' in message.fields))
  }
  assert.equal(
    (await db.order.findUniqueOrThrow({ where: { id: renewal.id } }))
      .paymentStatus,
    'PENDING_VERIFICATION',
  )
  await db.emailNotification.updateMany({
    where: { status: 'PENDING' },
    data: { availableAt: new Date(0) },
  })
  const accept = emailWorker(db, async () => ({
    status: 'ACCEPTED',
    providerMessageId: 'fixture-receipt',
  }))
  await Promise.all([accept(), accept()])
  await accept()
  assert.equal(
    await db.emailNotification.count({
      where: {
        status: 'ACCEPTED',
        attempts: 2,
        providerMessageId: 'fixture-receipt',
      },
    }),
    pending.length,
  )
})

test('expiry window ignores record age; administrators and customers apply separate states and charge snapshots', async () => {
  const clock = await now()
  const due = async () =>
    renewalFixture(db, new Date(+clock + 47 * hour + 55 * 60000))
  const unpaid = await due(),
    pending = await due(),
    paid = await due(),
    zero = await due(),
    renewed = await due()
  const outside = await renewalFixture(db, new Date(+clock + 49 * hour))
  const expired = await renewalFixture(db, new Date(+clock - hour))
  const order = (f: typeof unpaid, extra = {}) =>
    db.order.create({ data: f.orderData(extra) })
  const without = await due()
  const archivedProfile = await due()
  await db.user.update({
    where: { id: archivedProfile.buyer.id },
    data: {
      loginEmail: null,
      status: 'PENDING_ACTIVATION',
      passwordHash: null,
      activatedAt: null,
    },
  })
  await db.subscription.update({
    where: { id: archivedProfile.subscription.id },
    data: { sourceType: 'SYSTEM' },
  })
  const original = await order(unpaid, {
    kind: 'INITIAL',
    subscriptionId: null,
    renewalDeadlineAt: null,
    internalNote: '仅订单内部可见',
    formData: { fixture: '仅订单表单可见' },
  })
  await db.subscription.update({
    where: { id: unpaid.subscription.id },
    data: {
      sourceType: 'ORDER',
      sourceOrderId: original.id,
      adminAlias: '邮箱\r\n甲',
      note: '仅订阅内部可见',
      formData: { fixture: '仅订阅表单可见' },
    },
  })
  await order(unpaid, { fulfillmentStatus: 'COMPLETED' })
  await order(unpaid, { fulfillmentStatus: 'COMPLETED' })
  await order(without, { fulfillmentStatus: 'EXPIRED' })
  await order(without, { fulfillmentStatus: 'CANCELLED', cancelledAt: clock })
  await db.subscription.update({
    where: { id: pending.subscription.id },
    data: { userId: unpaid.buyer.id, productId: unpaid.product.id },
  })
  const unpaidOrder = await order(unpaid, { amountFen: 811 })
  const pendingOrder = await order(pending, {
    userId: unpaid.buyer.id,
    createdByUserId: unpaid.buyer.id,
    productId: unpaid.product.id,
    paymentStatus: 'PENDING_VERIFICATION',
  })
  const paidOrder = await order(paid, {
    paymentStatus: 'PAID',
    fulfillmentStatus: 'PROCESSING',
  })
  const zeroOrder = await order(zero, {
    paymentStatus: 'NOT_REQUIRED',
    fulfillmentStatus: 'PROCESSING',
    amountFen: 0,
  })
  const completed = await order(renewed, { fulfillmentStatus: 'COMPLETED' })
  await db.subscription.update({
    where: { id: renewed.subscription.id },
    data: {
      earlyRenewalUsed: true,
      earlyRenewedPeriodStartAt: renewed.subscription.currentPeriodStartAt,
      earlyRenewalOrderId: completed.id,
    },
  })
  await db.subscription.update({
    where: { id: unpaid.subscription.id },
    data: { createdAt: new Date('2024-01-05T00:00:00Z') },
  })
  await db.user.update({
    where: { id: unpaid.buyer.id },
    data: {
      notificationEmail: 'preferred-customer@example.test',
      adminLabel: '内部标记',
      username: '客户昵称',
    },
  })
  await db.user.update({
    where: { id: paid.buyer.id },
    data: { username: '缺备注昵称' },
  })
  const count = (
    f: typeof unpaid,
    kind:
      | 'ADMIN_SUBSCRIPTION_EXPIRY_REMINDER'
      | 'CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER',
  ) =>
    db.emailNotification.count({
      where: { referenceId: f.subscription.id, kind },
    })
  await Promise.all([queueExpiryReminders(db), queueExpiryReminders(db)])
  assert.equal(await queueExpiryReminders(db), 0)
  const admins = await db.user.count({
    where: { role: 'ADMIN', status: 'ACTIVE' },
  })
  for (const f of [unpaid, pending, paid, zero, without, archivedProfile])
    assert.equal(await count(f, 'ADMIN_SUBSCRIPTION_EXPIRY_REMINDER'), admins)
  for (const f of [renewed, outside, expired])
    assert.equal(
      await db.emailNotification.count({
        where: { referenceId: f.subscription.id },
      }),
      0,
    )
  assert.equal(await count(unpaid, 'CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER'), 1)
  for (const f of [pending, paid, zero])
    assert.equal(await count(f, 'CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER'), 0)
  const messages: NotificationMessage[] = []
  const emit = emailWorker(db, async (message) => {
    messages.push(message)
    return { status: 'ACCEPTED', providerMessageId: 'fixture-window' }
  })
  await emit()
  const customer = messages.find(
    (message) => message.fields.subscription_id === unpaid.subscription.id,
  )
  assert.equal(customer?.address, 'preferred-customer@example.test')
  assert.equal(customer?.subject, '【隔离验收商店】订阅续费提醒')
  assert.equal(customer?.adminV13, undefined)
  assert.deepEqual(customer?.fields, {
    product_name: unpaid.subscription.productNameSnapshot,
    renewal_period: unpaid.subscription.termSnapshot,
    renewal_amount: '8.11',
    subscription_id: unpaid.subscription.id,
  })
  const expiry = (fixture: typeof unpaid) => {
    const message = messages.find(
      (m) => m.adminV13?.fields.subscription_id === fixture.subscription.id,
    )
    assert(message?.adminV13)
    return { legacy: message.fields, ...message.adminV13 }
  }
  const first = expiry(unpaid)
  assert.equal(first.legacy.customer_email, 'preferred-customer@example.test')
  assert.equal(
    first.subject,
    '【隔离验收商店】订阅即将到期 · 内部标记 · 邮箱 甲',
  )
  const ordinary = messages.find(
    (m) => m.adminV13?.fields.subscription_id === unpaid.subscription.id,
  )
  assert.equal(
    ordinary?.subject,
    first.subject +
      ' · 原单 ' +
      original.orderNo +
      ' · 续费待付款 ' +
      unpaidOrder.orderNo,
  )
  assert(!JSON.stringify(customer).includes('邮箱'))
  const related = await notificationRecords(
    db,
    notificationQuery.parse({ orderNo: original.orderNo }),
  )
  assert.equal(related.total, admins + 1)
  assert(
    related.items.every(
      (row) =>
        row.renewal?.id === unpaidOrder.id && row.order?.id === original.id,
    ),
  )
  assert.match(first.fields.expires_at, /Asia\/Shanghai/)
  assert.deepEqual(first.fields, {
    customer_display_name: '内部标记',
    customer_name: '客户昵称',
    registration_email: unpaid.buyer.loginEmail,
    source_order_no: original.orderNo,
    product_name: unpaid.subscription.productNameSnapshot,
    subscription_period: unpaid.subscription.termSnapshot,
    expires_at: first.legacy.expires_at,
    renewal_status: '待付款',
    renewal_order_line: '\n续费订单号　' + unpaidOrder.orderNo,
    subscription_id: unpaid.subscription.id,
  })
  for (const [fixture, status, orderNo] of [
    [pending, '待核款', pendingOrder.orderNo],
    [paid, '待履约', paidOrder.orderNo],
    [zero, '待履约', zeroOrder.orderNo],
    [without, '暂无有效续费单', ''],
    [archivedProfile, '暂无有效续费单', ''],
  ] as const) {
    const { fields } = expiry(fixture)
    assert.equal(
      fields.source_order_no,
      fixture === archivedProfile ? '—' : '手动创建',
    )
    assert.equal(fields.renewal_status, status)
    assert.equal(
      fields.renewal_order_line,
      orderNo ? '\n续费订单号　' + orderNo : '',
    )
  }
  assert.equal(
    expiry(pending).fields.registration_email,
    unpaid.buyer.loginEmail,
  )
  assert.equal(expiry(paid).fields.customer_display_name, '缺备注昵称')
  assert.equal(
    expiry(zero).fields.customer_display_name,
    zero.buyer.loginEmail?.split('@')[0],
  )
  assert.equal(
    expiry(archivedProfile).fields.customer_display_name,
    '档案 ' + archivedProfile.buyer.id.slice(0, 8),
  )
  assert.equal(expiry(archivedProfile).fields.registration_email, '—')
  for (const privateText of [
    '仅订单内部可见',
    '仅订阅内部可见',
    '仅订单表单可见',
    '仅订阅表单可见',
  ])
    assert(!JSON.stringify(messages).includes(privateText))
})

test('a failed payment verification restores the same deferred reminder and sends it only once', async () => {
  const f = await renewalFixture(db, new Date(+(await now()) + 4 * hour))
  const order = await db.order.create({ data: f.orderData() })
  await queueExpiryReminders(db)
  const where = { referenceId: f.subscription.id, recipientId: f.buyer.id }
  const queued = await db.emailNotification.findFirstOrThrow({ where })
  const claim = await customerWechatPayment(db).claim(
    order.id,
    f.buyer.id,
    order.version,
    randomUUID(),
    'CUSTOMER',
    'fixture-deferred-claim',
  )
  assert.equal(claim.order.paymentStatus, 'PENDING_VERIFICATION')

  const calls: NotificationMessage[] = []
  const worker = emailWorker(db, async (message) => {
    calls.push(message)
    return message.kind === 'CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER'
      ? { status: 'ACCEPTED', providerMessageId: 'fixture-deferred-receipt' }
      : { status: 'UNKNOWN' }
  })
  await worker()
  const deferred = await db.emailNotification.findUniqueOrThrow({
    where: { id: queued.id },
  })
  assert.equal(deferred.status, 'PENDING')
  assert.equal(deferred.attempts, 0)
  assert.equal(deferred.startedAt, null)
  assert(deferred.availableAt > (await now()))
  assert(
    !calls.some(
      (message) => message.fields.subscription_id === f.subscription.id,
    ),
  )

  const payments = offlinePaymentService(db)
  const recorded = await payments.write(
    {
      operation: 'PAYMENT_RECORDED',
      id: order.id,
      input: {
        expectedVersion: claim.order.version,
        amountFen: order.amountFen,
        channel: 'WECHAT',
        occurredAt: (await now()).toISOString(),
      },
    },
    adminId,
    randomUUID(),
    'fixture-deferred-record',
  )
  const failed = await payments.write(
    {
      operation: 'PAYMENT_FAILED',
      id: recorded.paymentTransaction.id,
      input: {
        expectedVersion: recorded.order.version,
        reason: '验收流水未实际到账',
      },
    },
    adminId,
    randomUUID(),
    'fixture-deferred-fail',
  )
  assert.equal(failed.order.paymentStatus, 'UNPAID')
  assert.equal(failed.paymentTransaction.status, 'FAILED')
  assert.equal(await queueExpiryReminders(db), 0)

  // Advance only this job's due time to exercise the next sweep without sleeping.
  await db.emailNotification.update({
    where: { id: queued.id },
    data: { availableAt: await now() },
  })
  const initialCalls = calls.length
  await Promise.all([worker(), worker()])
  await worker()
  assert.equal(calls.length, initialCalls + 1)
  assert.equal(calls.at(-1)?.fields.subscription_id, f.subscription.id)
  const [accepted] = await db.emailNotification.findMany({ where })
  assert.equal(await db.emailNotification.count({ where }), 1)
  assert.equal(accepted.id, queued.id)
  assert.equal(accepted.attempts, 1)
  assert.equal(accepted.status, 'ACCEPTED')
  assert.equal(accepted.providerMessageId, 'fixture-deferred-receipt')
  const admins = await db.emailNotification.findMany({
    where: { referenceId: f.subscription.id, recipientId: { not: f.buyer.id } },
  })
  assert(admins.length > 0)
  assert(admins.every((job) => job.status === 'UNKNOWN' && job.attempts === 1))
})

test(
  'stopping the scheduler completes the active email and leaves the next one queued',
  { timeout: 15000 },
  async () => {
    const f = await renewalFixture(db)
    const order = await db.order.create({ data: f.orderData() })
    await customerWechatPayment(db, undefined, true).claim(
      order.id,
      f.buyer.id,
      order.version,
      randomUUID(),
      'CUSTOMER',
      'fixture-stop-claim',
    )
    const event = await db.orderEvent.findFirstOrThrow({
      where: { orderId: order.id },
    })
    const jobs = { referenceId: event.id }
    const queued = await db.emailNotification.count({ where: jobs })
    assert(queued > 1)
    const gates = new EventEmitter()
    const entered = once(gates, 'entered')
    const completed = once(gates, 'completed')
    const release = once(gates, 'release')
    let calls = 0
    let errors = 0
    const worker = emailWorker(db, async () => {
      calls++
      gates.emit('entered')
      await release
      return { status: 'ACCEPTED', providerMessageId: 'fixture-stop-receipt' }
    })
    const stop = startExpiryScheduler(
      async (signal) => {
        try {
          await worker(signal)
          return 0
        } finally {
          gates.emit('completed')
        }
      },
      () => {
        errors++
      },
    )
    try {
      await Promise.race([entered, completed])
      assert.equal(calls, 1)
      const stopping = stop()
      assert.equal(
        await db.emailNotification.count({
          where: { ...jobs, status: 'SENDING' },
        }),
        1,
      )
      gates.emit('release')
      await stopping
      assert.equal(errors, 0)
      assert.equal(calls, 1)
      assert.equal(
        await db.emailNotification.count({
          where: { ...jobs, status: 'ACCEPTED' },
        }),
        1,
      )
      assert.equal(
        await db.emailNotification.count({
          where: { ...jobs, status: 'PENDING', attempts: 0 },
        }),
        queued - 1,
      )
    } finally {
      gates.emit('release')
      await stop()
    }
  },
)

test('direct renewal preview is administrator-only, read-only and preserves the 31st calendar anchor', async () => {
  const f = await renewalFixture(db, new Date('2031-02-28T08:00:00.000Z'))
  const existing = await db.subscription.update({
    where: { id: f.subscription.id },
    data: {
      billingAnchorAt: new Date('2031-01-31T08:00:00.000Z'),
      servicePeriodCountSnapshot: 1,
    },
  })
  async function cookie(userId: string) {
    const token = newToken()
    await db.session.create({
      data: {
        userId,
        tokenHash: tokenHash(token),
        expiresAt: new Date(+(await now()) + hour),
      },
    })
    return COOKIE_NAME + '=' + token
  }
  const adminCookie = await cookie(adminId)
  const customerCookie = await cookie(f.buyer.id)
  const server = createApp(async () => {}, { database: db, env }).listen(
    0,
    '127.0.0.1',
  )
  await once(server, 'listening')
  const addr = server.address() as { port: number }
  const base =
    'http://127.0.0.1:' +
    addr.port +
    '/api/v1/admin/subscriptions/' +
    f.subscription.id
  try {
    const records = new URL('/api/v1/admin/notifications', base)
    assert.equal((await fetch(records)).status, 401)
    assert.equal(
      (await fetch(records, { headers: { cookie: customerCookie } })).status,
      403,
    )
    const admin = { headers: { cookie: adminCookie } }
    const response = await fetch(records, admin)
    assert.equal(response.status, 200)
    assert.doesNotMatch(
      await response.text(),
      /providerMessageId|lastError|loginEmail|notificationEmail|fixture-receipt/,
    )
    const preview = base + '/direct-renewal-preview'
    assert.equal(
      (await fetch(preview, { headers: { cookie: customerCookie } })).status,
      403,
    )
    const quote = await fetch(preview, { headers: { cookie: adminCookie } })
    assert.equal(quote.status, 200)
    assert.equal(
      (await quote.json()).suggestedExpiresAt,
      '2031-03-31T08:00:00.000Z',
    )
    assert.deepEqual(
      await db.subscription.findUnique({ where: { id: existing.id } }),
      existing,
    )
    const manual = '2031-03-25T08:00:00.000Z'
    const submit = await fetch(base + '/renew', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        origin: env.APP_BASE_URL,
        'Content-Type': 'application/json',
        'X-Requested-With': 'MembershipStore',
      },
      body: JSON.stringify({
        version: existing.version,
        newExpiresAt: manual,
        reason: '按实际供应时间验收',
      }),
    })
    assert.equal(submit.status, 200)
    assert.equal(
      (
        await db.subscription.findUniqueOrThrow({ where: { id: existing.id } })
      ).expiresAt.toISOString(),
      manual,
    )
    assert.equal(
      await db.order.count({ where: { subscriptionId: existing.id } }),
      0,
    )
    await db.subscription.update({
      where: { id: existing.id },
      data: { billingAnchorAt: null },
    })
    const historical = await fetch(preview, {
      headers: { cookie: adminCookie },
    })
    assert.equal((await historical.json()).suggestedExpiresAt, null)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('urgent reminders recheck claims, preserve the sent order and deduplicate each active administrator per cycle', async () => {
  const clock = await now()
  const near = () => renewalFixture(db, new Date(+clock + 5 * hour))
  const late = await near(),
    free = await near(),
    fulfilled = await near(),
    paid = await near()
  const outside = await renewalFixture(db, new Date(+clock + 7 * hour))
  const kind = 'ADMIN_SUBSCRIPTION_EXPIRY_URGENT' as const
  const urgent = (f: typeof late) => ({ kind, referenceId: f.subscription.id })
  const enabled = await db.user.count({
    where: { role: 'ADMIN', status: 'ACTIVE' },
  })
  await db.user.update({
    where: { id: late.buyer.id },
    data: { adminLabel: '内部称呼' },
  })
  await db.subscription.update({
    where: { id: late.subscription.id },
    data: { adminAlias: '账号\n一' },
  })
  const order = await db.order.create({ data: late.orderData() })
  for (const f of [outside, paid])
    await db.order.create({
      data: f.orderData({
        paymentStatus: 'PAID',
        fulfillmentStatus: 'PROCESSING',
      }),
    })
  await db.order.create({
    data: free.orderData({
      amountFen: 0,
      paymentStatus: 'NOT_REQUIRED',
      fulfillmentStatus: 'PROCESSING',
    }),
  })
  await db.order.create({
    data: fulfilled.orderData({
      paymentStatus: 'PAID',
      fulfillmentStatus: 'COMPLETED',
    }),
  })
  await queueExpiryReminders(db)
  for (const f of [late, fulfilled, outside])
    assert.equal(await db.emailNotification.count({ where: urgent(f) }), 0)
  for (const f of [paid, free])
    assert.equal(
      await db.emailNotification.count({ where: urgent(f) }),
      enabled,
    )
  await customerWechatPayment(db).claim(
    order.id,
    late.buyer.id,
    order.version,
    randomUUID(),
    'CUSTOMER',
    'fixture-late',
  )
  await Promise.all([queueExpiryReminders(db), queueExpiryReminders(db)])
  assert.equal(
    await db.emailNotification.count({ where: urgent(late) }),
    enabled,
  )

  // 发送前已退回待付款，先暂缓；同一账期换单再申报，发送时以实际续费单为准。
  await db.order.update({
    where: { id: order.id },
    data: { paymentStatus: 'UNPAID', version: { increment: 1 } },
  })
  const sent: NotificationMessage[] = []
  let reject = true
  const worker = emailWorker(db, async (message) => {
    if (message.kind === kind) {
      sent.push(message)
      if (
        reject &&
        message.adminV13?.fields.subscription_id === late.subscription.id
      )
        return { status: 'REJECTED' }
    }
    return { status: 'ACCEPTED', providerMessageId: 'synthetic-only' }
  })
  await worker()
  await worker()
  assert.equal(
    await db.emailNotification.count({
      where: {
        ...urgent(late),
        status: 'PENDING',
        attempts: 0,
        lastError: 'NO_URGENT_RENEWAL',
      },
    }),
    enabled,
  )
  for (const f of [paid, free])
    assert.equal(
      sent.filter(
        (m) =>
          m.adminV13?.fields.subscription_id === f.subscription.id &&
          m.subject.includes('紧急 · 续费待履约'),
      ).length,
      enabled,
    )
  await db.order.update({
    where: { id: order.id },
    data: {
      fulfillmentStatus: 'CANCELLED',
      cancelledAt: await now(),
      version: { increment: 1 },
    },
  })
  const replacement = await db.order.create({
    data: late.orderData({ paymentStatus: 'PENDING_VERIFICATION' }),
  })
  async function recheck() {
    await db.emailNotification.updateMany({
      where: urgent(late),
      data: { availableAt: new Date(0) },
    })
    await Promise.all([worker(), worker()])
  }
  await recheck()
  assert.equal(
    await db.emailNotification.count({
      where: {
        ...urgent(late),
        status: 'PENDING',
        attempts: 1,
        lastError: 'PROVIDER_REJECTED',
      },
    }),
    enabled,
  )
  reject = false
  await recheck()
  await queueExpiryReminders(db)
  await worker()
  const messages = sent.filter(
    (m) => m.adminV13?.fields.subscription_id === late.subscription.id,
  )
  assert.equal(messages.length, enabled * 2)
  for (const message of messages) {
    const subject =
      '【隔离验收商店】紧急 · 续费待核款 ' +
      replacement.orderNo +
      ' · 内部称呼 · 账号 一'
    assert.equal(message.adminV13?.subject, subject)
    assert.equal(message.subject, subject + ' · 手动创建')
    assert(!message.subject.includes(order.orderNo))
    assert(!('customer_display_name' in message.fields))
  }
  const results = await notificationRecords(
    db,
    notificationQuery.parse({
      kind,
      status: 'ACCEPTED',
      orderNo: replacement.orderNo,
      pageSize: '1',
    }),
  )
  assert.equal(results.total, enabled)
  assert.equal(results.items.length, 1)
  assert.equal(results.items[0].customerName, '内部称呼')
  assert.equal(results.items[0].renewal?.id, replacement.id)
  assert.equal(results.items[0].attempts, 2)
  assert(!JSON.stringify(results).includes('synthetic-only'))
})
