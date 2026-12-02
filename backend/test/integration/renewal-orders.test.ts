import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import { createDatabase } from '../../src/db/client.ts'
import { ApiError } from '../../src/http/errors.ts'
import { Prisma } from '../../src/generated/prisma/client.ts'
import { orderCancellationService } from '../../src/modules/orders/cancel.ts'
import {
  renewalOrderCreationService,
  renewalQuoteService,
} from '../../src/modules/orders/create-renewal.ts'
import { orderReadService } from '../../src/modules/orders/service.ts'
import { listAdminOrders } from '../../src/modules/orders/schemas.ts'
import {
  buildOrderSnapshot,
  orderSnapshotV1,
} from '../../src/modules/orders/revisions.ts'
import { orderTimeoutService } from '../../src/modules/orders/timeout.ts'
import { subscriptionService } from '../../src/modules/subscriptions/service.ts'
import { renewalFixture } from './renewal-fixture.ts'
import { activeCredentials, integrationEnvironment } from './support.ts'

const db = createDatabase(integrationEnvironment().DATABASE_URL)
function orderConfirmation(database: typeof db) {
  const confirm = renewalOrderCreationService(database)
  return async (...args: Parameters<typeof confirm>) => {
    const result = await confirm(...args)
    assert(result.order)
    return { order: result.order }
  }
}
const create = orderConfirmation(db)
const sweep = orderTimeoutService(db)
const cancel = orderCancellationService(db)
const day = 86_400_000
after(() => db.$disconnect())

const hasCode = (code: string) => (error: unknown) =>
  error instanceof ApiError && error.code === code
const customer = { scope: 'storefront', actorRole: 'CUSTOMER' } as const
type Fixture = Awaited<ReturnType<typeof renewalFixture>>
const orders = (f: Fixture) =>
  db.order.findMany({
    where: { subscriptionId: f.subscription.id },
    orderBy: { id: 'asc' },
  })
const confirm = (f: Fixture, key = randomUUID()) =>
  create(f.buyer.id, f.subscription.id, key, f.terms.amountFen)
const newFixture = () => renewalFixture(db)
async function dbTime() {
  const [row] = await db.$queryRaw<
    { now: Date }[]
  >`SELECT UTC_TIMESTAMP(3) AS now`
  return row.now
}
function interceptTransactions(
  invoke: <T>(
    tx: Prisma.TransactionClient,
    action: (tx: Prisma.TransactionClient) => Promise<T>,
  ) => Promise<T>,
) {
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property === '$transaction')
        return <T>(
          action: (tx: Prisma.TransactionClient) => Promise<T>,
          options: { isolationLevel?: Prisma.TransactionIsolationLevel },
        ) => target.$transaction((tx) => invoke(tx, action), options)
      return Reflect.get(target, property, receiver)
    },
  })
}

test('fresh 17-migration database enforces creator combinations with FK and old guards retained', async () => {
  const f = await newFixture()
  const other = await newFixture()
  const [history] = await db.$queryRaw<{ n: bigint }[]>`
    SELECT COUNT(*) AS n FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
  `
  assert.equal(Number(history.n), 17)
  const [engine] = await db.$queryRaw<
    { version: string }[]
  >`SELECT VERSION() AS version`
  assert.match(engine.version, /^8\.4\./)
  console.info('Isolated database engine: MySQL ' + engine.version)
  for (const extra of [
    { source: 'ADMIN', createdByUserId: null, createdByAdminId: f.buyer.id },
    { hidden: true },
    { subscriptionId: null },
    {
      productTypeSnapshot: 'ONE_TIME',
      servicePeriodUnitSnapshot: null,
      servicePeriodCountSnapshot: null,
    },
    { createdByUserId: null },
    { createdByUserId: other.buyer.id },
    { createdByAdminId: f.buyer.id },
    { kind: 'INITIAL' },
  ] as const)
    await assert.rejects(
      db.order.create({ data: f.orderData(extra) }),
      /Order_creator_check|Order_renewal_deadline_check/,
    )
  await assert.rejects(
    db.order.create({ data: f.orderData({ subscriptionId: randomUUID() }) }),
    /foreign key/i,
  )
  await assert.rejects(
    db.order.create({
      data: f.orderData({ renewalRequestHash: 'f'.repeat(64) }),
    }),
    /Order_renewal_snapshot_check/,
  )
  assert.deepEqual(await orders(f), [])
  const row = await db.order.create({ data: f.orderData() })
  await assert.rejects(
    db.order.create({ data: f.orderData({ renewalDeadlineAt: null }) }),
    /RENEWAL_DEADLINE_REQUIRED/,
  )
  const snapshot = buildOrderSnapshot(row)
  delete snapshot.order.renewalDeadlineAt
  await assert.rejects(
    db.orderRevision.create({
      data: {
        orderId: row.id,
        version: 1,
        snapshotSchemaVersion: 1,
        snapshotJson: snapshot,
        actorType: 'USER',
        actorUserId: f.buyer.id,
      },
    }),
    /REVISION_RENEWAL_DEADLINE_MISMATCH/,
  )
  assert.equal(row.subscriptionId, f.subscription.id)
  await assert.rejects(
    db.order.delete({ where: { id: row.id } }),
    /ORDER_DELETE_FORBIDDEN/,
  )
})

test('explicit subscription and trusted terms create a frozen, atomic V1 without changing entitlement', async () => {
  const f = await newFixture()
  const other = await newFixture()
  const second = await db.subscription.create({
    data: {
      userId: f.buyer.id,
      productId: f.product.id,
      sourceType: 'ADMIN',
      productNameSnapshot: 'Another subscription',
      productTypeSnapshot: 'SUBSCRIPTION',
      priceSnapshotFen: 100,
      termSnapshot: 'Another period',
      renewalPriceFen: 100,
      startedAt: f.subscription.startedAt,
      expiresAt: f.subscription.expiresAt,
    },
  })
  assert.deepEqual(await orders(f), [])
  await assert.rejects(
    create(other.buyer.id, f.subscription.id, randomUUID(), f.terms.amountFen),
    hasCode('NOT_FOUND'),
  )
  const disabled = await db.user.update({
    where: { id: other.buyer.id },
    data: { status: 'DISABLED' },
  })
  await assert.rejects(
    create(
      disabled.id,
      other.subscription.id,
      randomUUID(),
      other.terms.amountFen,
    ),
    hasCode('ACCOUNT_NOT_ELIGIBLE'),
  )
  const key = randomUUID()
  await db.product.update({
    where: { id: f.product.id },
    data: { priceFen: 3100 },
  })
  const lower = await dbTime()
  const response = await confirm(f, key)
  const upper = await dbTime()
  const [order] = await orders(f)
  assert(order.createdAt >= lower && order.createdAt <= upper)
  assert.equal(
    Date.parse(response.order.expiresAt!),
    f.subscription.expiresAt.getTime(),
  )
  assert.equal(order.id, response.order.id)
  assert.match(order.orderNo, /^[1-9][0-9]{8}$/)
  assert.equal(order.subscriptionId, f.subscription.id)
  assert.equal(order.productId, f.product.id)
  assert.equal(order.source, 'USER')
  assert.equal(order.kind, 'RENEWAL')
  assert.equal(order.hidden, false)
  assert.equal(order.createdByUserId, f.buyer.id)
  assert.equal(order.amountFen, f.terms.amountFen)
  assert.equal(order.priceSnapshotFen, f.subscription.priceSnapshotFen)
  assert.equal(order.renewalPriceSnapshotFen, f.terms.amountFen)
  assert.equal(order.servicePeriodCountSnapshot, f.terms.servicePeriodCount)
  assert.equal(order.paymentStatus, 'UNPAID')
  assert.equal(order.fulfillmentStatus, 'NOT_STARTED')
  assert.equal(order.formData, null)
  assert.equal(order.renewalPeriodStartAt, null)
  const [revision] = await db.orderRevision.findMany({
    where: { orderId: order.id },
  })
  const history = orderSnapshotV1.parse(revision.snapshotJson)
  assert.equal(revision.version, 1)
  assert.equal(revision.actorUserId, f.buyer.id)
  assert.equal(history.order.subscriptionId, f.subscription.id)
  assert.equal(history.order.priceSnapshotFen, f.subscription.priceSnapshotFen)
  assert.equal(history.order.renewalPriceSnapshotFen, f.terms.amountFen)
  assert.equal(
    await db.orderEvent.count({
      where: { orderId: order.id, eventType: 'ORDER_CREATED' },
    }),
    1,
  )
  assert.equal(
    await db.paymentTransaction.count({ where: { orderId: order.id } }),
    0,
  )
  assert.equal(
    await db.adminAuditLog.count({ where: { entityId: order.id } }),
    0,
  )
  assert.equal(
    await db.order.count({ where: { subscriptionId: second.id } }),
    0,
  )
  assert.deepEqual(
    await db.subscription.findUnique({ where: { id: f.subscription.id } }),
    f.subscription,
  )
  assert.deepEqual(await confirm(f, key), response)
  await assert.rejects(
    create(f.buyer.id, second.id, key, f.terms.amountFen),
    hasCode('IDEMPOTENCY_CONFLICT'),
  )
  await assert.rejects(
    confirm({ ...f, terms: { ...f.terms, amountFen: 1751 } }, key),
    hasCode('IDEMPOTENCY_CONFLICT'),
  )
})

test('different and identical keys race on the same subscription and leave one unmodified order', async () => {
  const f = await newFixture()
  const first = randomUUID(),
    second = randomUUID(),
    third = randomUUID()
  const results = await Promise.all(
    [first, second, first, third, second].map((key) => confirm(f, key)),
  )
  assert(results.every((result) => result.order.id === results[0].order.id))
  const reused = await confirm(f)
  assert.deepEqual(reused, results[0])
  const [row] = await orders(f)
  assert.equal((await orders(f)).length, 1)
  assert.equal(row.version, 1)
  assert.equal(await db.orderRevision.count({ where: { orderId: row.id } }), 1)
  assert.equal(await db.orderEvent.count({ where: { orderId: row.id } }), 1)
  assert.equal(
    await db.idempotencyRecord.count({ where: { actorUserId: f.buyer.id } }),
    4,
  )
})

test('quotes are scoped to the owned subscription and preserve a confirmed order after repricing', async () => {
  const f = await newFixture()
  const other = await newFixture()
  const preview = renewalQuoteService(db)
  const confirmPrice = renewalOrderCreationService(db)
  const { id: target, userId } = f.subscription
  const sibling = await db.subscription.create({
    data: {
      userId,
      productId: f.product.id,
      sourceType: 'ADMIN',
      billingRevision: 1,
      billingAnchorAt: f.subscription.expiresAt,
      billingTimezone: 'UTC',
      earlyRenewalUsed: false,
      currentPeriodStartAt: f.subscription.currentPeriodStartAt,
      currentPeriodEndAt: f.subscription.currentPeriodEndAt,
      productNameSnapshot: 'Sibling subscription',
      productTypeSnapshot: 'SUBSCRIPTION',
      termSnapshot: 'One year',
      priceSnapshotFen: 700,
      renewalPriceFen: 700,
      servicePeriodUnitSnapshot: 'YEAR',
      servicePeriodCountSnapshot: 1,
      startedAt: f.subscription.startedAt,
      expiresAt: f.subscription.expiresAt,
    },
  })
  assert.equal((await preview(userId, sibling.id)).quote?.amountFen, 700)
  await assert.rejects(preview(other.buyer.id, target), hasCode('NOT_FOUND'))
  const shown = await preview(userId, target)
  assert.deepEqual(shown.quote, {
    subscriptionId: target,
    productName: f.subscription.productNameSnapshot,
    expiresAt: f.subscription.expiresAt.toISOString(),
    amountFen: 1750,
    termLabel: f.subscription.termSnapshot,
    servicePeriodUnit: 'MONTH',
    servicePeriodCount: 2,
  })
  const key = randomUUID()
  let requesting!: () => void
  const lockAttempt = new Promise<void>((resolve) => {
    requesting = resolve
  })
  const instrumented = interceptTransactions(async (tx, action) => {
    return action(
      new Proxy(tx, {
        get(target, property, receiver) {
          if (property === '$queryRaw')
            return (sql: TemplateStringsArray, ...values: unknown[]) => {
              if (sql.join('').includes('SELECT id FROM Subscription'))
                requesting()
              return target.$queryRaw(sql, ...values)
            }
          return Reflect.get(target, property, receiver)
        },
      }),
    )
  })
  let waiting!: ReturnType<typeof confirmPrice>
  await db.$transaction(async (tx) => {
    await tx.subscription.update({
      where: { id: target },
      data: { renewalPriceFen: 999 },
    })
    waiting = renewalOrderCreationService(instrumented)(
      userId,
      target,
      key,
      shown.quote!.amountFen,
    )
    await lockAttempt
  })
  const changed = await waiting
  assert.equal(changed.quote?.amountFen, 999)
  assert.deepEqual(await orders(f), [])
  const newKey = randomUUID()
  const saved = await confirmPrice(userId, target, newKey, 999)
  assert.equal(saved.order?.amountFen, 999)
  await db.subscription.update({
    where: { id: target },
    data: { renewalPriceFen: 123 },
  })
  assert.deepEqual(await confirmPrice(userId, target, key, 1750), changed)
  await assert.rejects(
    confirmPrice(userId, target, key, 999),
    hasCode('IDEMPOTENCY_CONFLICT'),
  )
  assert.deepEqual(await confirmPrice(userId, target, newKey, 999), saved)
  assert.deepEqual(await preview(userId, target), saved)
  assert.deepEqual(await confirmPrice(userId, target, randomUUID(), 123), saved)
  assert.equal((await orders(f)).length, 1)
  assert.equal((await preview(userId, sibling.id)).quote?.amountFen, 700)
  assert.equal(
    await db.order.count({ where: { subscriptionId: sibling.id } }),
    0,
  )
})

test('legacy periods are never guessed during preview or confirmation', async () => {
  const f = await newFixture()
  const preview = renewalQuoteService(db)
  await db.subscription.update({
    where: { id: f.subscription.id },
    data: { servicePeriodUnitSnapshot: null, servicePeriodCountSnapshot: null },
  })
  await assert.rejects(
    preview(f.buyer.id, f.subscription.id),
    hasCode('RENEWAL_PERIOD_UNAVAILABLE'),
  )
  await assert.rejects(confirm(f), hasCode('RENEWAL_PERIOD_UNAVAILABLE'))
  assert.deepEqual(await orders(f), [])
})

test('a confirmed zero quote creates and reuses a payment-free processing order', async () => {
  const f = await newFixture()
  const { id, userId } = f.subscription
  const sub = await db.subscription.update({
    where: { id },
    data: { renewalPriceFen: 0 },
  })
  const confirmPrice = renewalOrderCreationService(db)
  const changed = await confirmPrice(userId, id, randomUUID(), 1750)
  assert.equal(changed.quote?.amountFen, 0)
  assert.deepEqual(await orders(f), [])
  const result = await confirmPrice(userId, id, randomUUID(), 0)
  assert(result.order)
  assert.equal(result.order.expiresAt, sub.expiresAt.toISOString())
  assert.deepEqual(await confirmPrice(userId, id, randomUUID(), 1750), result)
  const [order] = await orders(f)
  assert.equal(order.paymentStatus, 'NOT_REQUIRED')
  assert.equal(order.fulfillmentStatus, 'PROCESSING')
  assert.equal(order.amountFen, 0)
  assert.equal(order.renewalPriceSnapshotFen, 0)
  assert.equal(order.paidAt, null)
  assert.equal(order.paymentConfirmedAt, null)
  assert.equal(
    await db.paymentTransaction.count({ where: { orderId: order.id } }),
    0,
  )
  assert.deepEqual(
    await db.subscription.findUniqueOrThrow({ where: { id } }),
    sub,
  )
})

test('locking reads retry a real InnoDB deadlock under the shared Serializable transaction', async () => {
  const f = await newFixture()
  const unrelated = await newFixture()
  let locked!: () => void
  let acquiring!: () => void
  const ready = new Promise<void>((resolve) => {
    locked = resolve
  })
  const lockAttempt = new Promise<void>((resolve) => {
    acquiring = resolve
  })
  let attempts = 0
  const contender = db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM Subscription WHERE id = ${f.subscription.id} FOR UPDATE`
      await tx.product.update({
        where: { id: unrelated.product.id },
        data: { sortOrder: { increment: 1 } },
      })
      locked()
      await lockAttempt
      await tx.$queryRaw`SELECT id FROM User WHERE id = ${f.buyer.id} FOR UPDATE`
    },
    { timeout: 12_000 },
  )
  const wrapped = interceptTransactions(async (tx, action) => {
    attempts++
    return action(
      new Proxy(tx, {
        get(target, property, receiver) {
          if (property === '$queryRaw')
            return (sql: TemplateStringsArray, ...values: unknown[]) => {
              const execution = target.$queryRaw(sql, ...values)
              if (sql.join('').includes('SELECT id FROM Subscription'))
                acquiring()
              return execution
            }
          return Reflect.get(target, property, receiver)
        },
      }),
    )
  })
  await ready
  const [response] = await Promise.all([
    orderConfirmation(wrapped)(
      f.buyer.id,
      f.subscription.id,
      randomUUID(),
      f.terms.amountFen,
    ),
    contender,
  ])
  assert(
    attempts > 1,
    'Expected a database deadlock and a retried application transaction',
  )
  assert.deepEqual(
    (await orders(f)).map((row) => row.id),
    [response.order.id],
  )
})

function atTime(time: Date) {
  return orderConfirmation(
    interceptTransactions(async (tx, action) => {
      await tx.$executeRaw`SET timestamp = ${time.getTime() / 1000}`
      try {
        return await action(tx)
      } finally {
        await tx.$executeRaw`SET timestamp = DEFAULT`
      }
    }),
  )
}

test('seven-day window freezes the subscription deadline and expires once at exact equality', async () => {
  const deadline = new Date('2031-07-10T20:00:00Z')
  for (const lead of [7 * day, 2 * 3600000]) {
    const f = await renewalFixture(db, deadline)
    const confirmAt = (time: number, key = randomUUID()) =>
      atTime(new Date(time))(
        f.buyer.id,
        f.subscription.id,
        key,
        f.terms.amountFen,
      )
    await assert.rejects(
      confirmAt(+deadline - 7 * day - 1),
      hasCode('RENEWAL_WINDOW_CLOSED'),
    )
    const key = randomUUID()
    const first = await confirmAt(+deadline - lead, key)
    assert.equal(first.order.expiresAt, deadline.toISOString())
    assert.deepEqual(await confirmAt(+deadline - 1), first)
    const expired = await confirmAt(+deadline)
    assert.equal(expired.order.fulfillmentStatus, 'EXPIRED')
    assert.equal(expired.order.paymentStatus, 'UNPAID')
    assert.deepEqual(await confirmAt(+deadline), expired)
    assert.deepEqual(await confirmAt(+deadline, key), first)
    assert.equal(
      await db.orderRevision.count({ where: { orderId: first.order.id } }),
      2,
    )
    await assert.rejects(
      db.order.update({
        where: { id: first.order.id },
        data: {
          renewalDeadlineAt: new Date(+deadline + 1),
          version: { increment: 1 },
        },
      }),
      /RENEWAL_DEADLINE_IMMUTABLE/,
    )
  }
})

test('unlisted products can renew, while archive prevents creation and replacement', async () => {
  const f = await newFixture()
  assert.equal(f.product.listed, false)
  assert.equal(f.product.archivedAt, null)
  const key = randomUUID()
  const first = await confirm(f, key)
  const archived = await newFixture()
  for (const product of [f.product, archived.product]) {
    await db.product.update({
      where: { id: product.id },
      data: { archivedAt: await dbTime() },
    })
  }
  await assert.rejects(confirm(archived), hasCode('PRODUCT_ARCHIVED'))
  assert.deepEqual(await orders(archived), [])
  assert.deepEqual(await confirm(f, key), first)
  assert.deepEqual(await confirm(f), first)
  await db.order.update({
    where: { id: first.order.id },
    data: {
      fulfillmentStatus: 'CANCELLED',
      cancelledAt: await dbTime(),
      version: { increment: 1 },
    },
  })
  await assert.rejects(confirm(f), hasCode('PRODUCT_ARCHIVED'))
  assert.equal((await orders(f)).length, 1)
})

async function paymentAdmin() {
  return db.user.create({
    data: {
      ...(await activeCredentials()),
      role: 'ADMIN',
      status: 'ACTIVE',
      loginEmail: randomUUID() + '@example.test',
    },
  })
}

async function paidRenewal(f: Fixture, past: Date, adminId: string) {
  const paid = await db.order.create({
    data: f.orderData({
      createdAt: past,
      paymentStatus: 'PAID',
      fulfillmentStatus: 'PROCESSING',
      paidAt: past,
      paymentConfirmedAt: new Date(past.getTime() + 1000),
    }),
  })
  const receipt = {
    orderId: paid.id,
    kind: 'PAYMENT',
    status: 'CONFIRMED',
    channel: 'CASH',
    amountFen: paid.amountFen,
    occurredAt: paid.paidAt!,
    confirmedAt: paid.paymentConfirmedAt!,
    createdByAdminId: adminId,
    confirmedByAdminId: adminId,
  } satisfies Prisma.PaymentTransactionUncheckedCreateInput
  return { paid, receipt }
}

test('paid renewal becomes reusable exactly at its database UTC confirmation time', async () => {
  const f = await newFixture()
  const { paid, receipt } = await paidRenewal(
    f,
    new Date((await dbTime()).getTime() - 10000),
    (await paymentAdmin()).id,
  )
  await db.paymentTransaction.create({ data: receipt })
  const args = [
    f.buyer.id,
    f.subscription.id,
    randomUUID(),
    f.terms.amountFen,
  ] as const
  const oneMillisecondBefore = new Date(receipt.confirmedAt.getTime() - 1)
  await assert.rejects(
    atTime(oneMillisecondBefore)(...args),
    hasCode('RENEWAL_ORDER_CONFLICT'),
  )
  assert.deepEqual(await orders(f), [paid])
  assert.equal(
    await db.idempotencyRecord.count({ where: { actorUserId: f.buyer.id } }),
    0,
  )
  assert.equal((await atTime(receipt.confirmedAt)(...args)).order.id, paid.id)
  assert.deepEqual(await orders(f), [paid])
})

test('inconsistent payment evidence blocks reuse and replacement of paid renewals', async (t) => {
  const past = new Date((await dbTime()).getTime() - 2 * day)
  const admin = await paymentAdmin()
  const cases: Record<
    string,
    Partial<Prisma.PaymentTransactionUncheckedCreateInput>[]
  > = {
    missing: [],
    amount: [{ amountFen: 1 }],
    occurrence: [{ occurredAt: new Date(past.getTime() - 1) }],
    confirmation: [{ confirmedAt: new Date(past.getTime() + 1001) }],
    duplicate: [{}, {}],
    pending: [
      {},
      { status: 'PENDING', confirmedAt: null, confirmedByAdminId: null },
    ],
    refund: [{}, { kind: 'REFUND' }],
  }
  for (const [name, overrides] of Object.entries(cases)) {
    await t.test(name, async () => {
      const f = await newFixture()
      const { paid, receipt } = await paidRenewal(f, past, admin.id)
      for (const extra of overrides) {
        await db.paymentTransaction.create({ data: { ...receipt, ...extra } })
      }
      await assert.rejects(confirm(f), hasCode('RENEWAL_ORDER_CONFLICT'))
      assert.deepEqual(await orders(f), [paid])
      assert.equal(
        await db.idempotencyRecord.count({
          where: { actorUserId: f.buyer.id },
        }),
        0,
      )
    })
  }
})

test('unexpired pending and older confirmed paid renewals are reused, and a refund blocks creation', async () => {
  const now = await dbTime()
  const f = await newFixture(),
    g = await newFixture(),
    h = await newFixture()
  const pending = await db.order.create({
    data: f.orderData({ paymentStatus: 'PENDING_VERIFICATION' }),
  })
  const past = new Date(now.getTime() - 2 * day)
  const { paid, receipt } = await paidRenewal(
    g,
    past,
    (await paymentAdmin()).id,
  )
  await db.paymentTransaction.create({ data: receipt })
  const refund = await db.order.create({
    data: h.orderData({
      createdAt: past,
      paymentStatus: 'REFUND_PENDING',
      fulfillmentStatus: 'CANCELLED',
      paidAt: past,
      paymentConfirmedAt: past,
      cancelledAt: now,
    }),
  })
  assert.equal((await confirm(f)).order.id, pending.id)
  assert.equal((await confirm(g)).order.id, paid.id)
  await assert.rejects(confirm(h), hasCode('RENEWAL_REFUND_PENDING'))
  await sweep()
  assert.deepEqual(await orders(g), [paid])
  assert.deepEqual(await orders(h), [refund])
  const history = await db.order.update({
    where: { id: refund.id },
    data: { version: { increment: 1 }, paymentStatus: 'REFUNDED' },
  })
  assert.notEqual((await confirm(h)).order.id, history.id)
  assert.equal((await orders(h)).length, 2)
  assert.deepEqual(await orders(f), [pending])
})

test('worker and confirmation race, only SYSTEM may cancel renewals, and expiry history is not duplicated', async () => {
  const f = await newFixture()
  const now = await dbTime()
  const old = await db.order.create({
    data: f.orderData({
      createdAt: new Date(now.getTime() - day),
      renewalDeadlineAt: now,
      paymentStatus: 'PENDING_VERIFICATION',
    }),
  })
  for (const access of [customer, { scope: 'management' } as const])
    await assert.rejects(
      cancel(
        access,
        { expectedVersion: old.version, reason: 'Fictional cancellation' },
        old.id,
        f.buyer.id,
        randomUUID(),
        randomUUID(),
      ),
      hasCode('ORDER_NOT_CANCELLABLE'),
    )
  const [response, one, two] = await Promise.all([confirm(f), sweep(), sweep()])
  assert.equal(one.failed + two.failed, 0)
  assert.equal((await sweep()).failed, 0)
  const records = await orders(f)
  assert.equal(records.length, 1)
  assert.equal(records.find((row) => row.id === old.id)?.version, 2)
  assert.equal(
    records.find((row) => row.id === old.id)?.fulfillmentStatus,
    'EXPIRED',
  )
  assert.equal(
    records.find((row) => row.id === response.order.id)?.fulfillmentStatus,
    'EXPIRED',
  )
  assert.equal(
    await db.orderEvent.count({
      where: { orderId: old.id, eventType: 'FULFILLMENT_CHANGED' },
    }),
    1,
  )
  assert.equal(await db.orderRevision.count({ where: { orderId: old.id } }), 1)
  assert.deepEqual(
    await db.subscription.findUnique({ where: { id: f.subscription.id } }),
    f.subscription,
  )
  const workerOnly = await newFixture()
  const unpaid = await db.order.create({
    data: workerOnly.orderData({
      createdAt: new Date(now.getTime() - day),
      renewalDeadlineAt: now,
    }),
  })
  assert.equal((await sweep()).failed, 0)
  assert.equal(
    (await db.order.findUniqueOrThrow({ where: { id: unpaid.id } }))
      .fulfillmentStatus,
    'EXPIRED',
  )
  assert.equal((await confirm(workerOnly)).order.id, unpaid.id)
})

test('failing final idempotency write rolls back expiry, replacement, history and preserves entitlement', async () => {
  const f = await newFixture()
  const before = await db.order.create({
    data: f.orderData({
      createdAt: new Date((await dbTime()).getTime() - day),
      renewalDeadlineAt: await dbTime(),
    }),
  })
  const key = randomUUID()
  const project = process.env.FOUNDATION_DB_TEST
  const sql = (statement: string) =>
    execFileSync(
      'docker',
      [
        'exec',
        '-i',
        project + '-mysql-1',
        'sh',
        '-c',
        'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysql --user=root --database=foundation_test',
      ],
      { input: statement, stdio: 'pipe', timeout: 10_000 },
    )
  try {
    sql(
      "CREATE TRIGGER T28_test_failure BEFORE INSERT ON IdempotencyRecord FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ISOLATED_T28_FAILURE';",
    )
    await assert.rejects(confirm(f, key), /ISOLATED_T28_FAILURE/)
  } finally {
    sql('DROP TRIGGER IF EXISTS T28_test_failure;')
  }
  assert.deepEqual(await orders(f), [before])
  assert.equal(await db.orderEvent.count({ where: { orderId: before.id } }), 0)
  assert.equal(
    await db.orderRevision.count({ where: { orderId: before.id } }),
    0,
  )
  assert.equal(
    await db.idempotencyRecord.count({
      where: {
        actorUserId: f.buyer.id,
        keyHash: createHash('sha256').update(key).digest('hex'),
      },
    }),
    0,
  )
  assert.deepEqual(
    await db.subscription.findUnique({ where: { id: f.subscription.id } }),
    f.subscription,
  )
  assert.equal((await confirm(f, key)).order.id, before.id)
})

test('manual edit and direct renewal block open obligations, then reset the calendar anchor after closure', async () => {
  const api = subscriptionService(db),
    admin = await paymentAdmin()
  const f = await newFixture()
  const saved = await confirm(f)
  const expiresAt = new Date(+f.subscription.expiresAt + day)
  const change = {
    version: f.subscription.version,
    reason: 'Verified calendar correction',
  }
  const edit = () =>
    api.edit(
      f.subscription.id,
      { ...change, expiresAt },
      admin.id,
      randomUUID(),
    )
  const renew = () =>
    api.renew(
      f.subscription.id,
      { ...change, newExpiresAt: expiresAt },
      admin.id,
      randomUUID(),
    )
  for (const state of [
    { paymentStatus: 'UNPAID', fulfillmentStatus: 'NOT_STARTED' },
    { paymentStatus: 'PENDING_VERIFICATION', fulfillmentStatus: 'NOT_STARTED' },
    { paymentStatus: 'PAID', fulfillmentStatus: 'EXPIRED' },
    { paymentStatus: 'REFUND_PENDING', fulfillmentStatus: 'CANCELLED' },
  ] as const) {
    await db.order.update({
      where: { id: saved.order.id },
      data: { ...state, version: { increment: 1 } },
    })
    await assert.rejects(edit(), hasCode('RENEWAL_UNRESOLVED'))
    await assert.rejects(renew(), hasCode('RENEWAL_UNRESOLVED'))
  }
  await db.order.update({
    where: { id: saved.order.id },
    data: { paymentStatus: 'REFUNDED', version: { increment: 1 } },
  })
  const { subscription } = await edit()
  assert.deepEqual(subscription.billingAnchorAt, expiresAt.toISOString())
  assert.equal(subscription.billingRevision, 2)
  assert.equal(subscription.earlyRenewalUsed, false)
  const [historical] = await orders(f)
  assert.deepEqual(historical.renewalDeadlineAt, f.subscription.expiresAt)
})

test('missing billing data and an already consumed current period block self-service', async () => {
  const f = await newFixture(),
    quote = () => renewalQuoteService(db)(f.buyer.id, f.subscription.id)
  for (const data of [
    { billingTimezone: null },
    { billingTimezone: 'Wrong/Zone' },
    { billingAnchorAt: null },
  ]) {
    await db.subscription.update({
      where: { id: f.subscription.id },
      data: {
        billingTimezone: 'UTC',
        billingAnchorAt: f.subscription.billingAnchorAt,
        ...data,
      },
    })
    await assert.rejects(quote(), hasCode('RENEWAL_BILLING_INCOMPLETE'))
    await assert.rejects(confirm(f), hasCode('RENEWAL_BILLING_INCOMPLETE'))
  }
  const completed = await db.order.create({
    data: f.orderData({ fulfillmentStatus: 'COMPLETED' }),
  })
  const end = new Date(+f.subscription.expiresAt - 3 * day)
  await db.subscription.update({
    where: { id: f.subscription.id },
    data: {
      billingAnchorAt: f.subscription.billingAnchorAt,
      earlyRenewalUsed: true,
      earlyRenewedPeriodStartAt: f.subscription.currentPeriodStartAt,
      earlyRenewalOrderId: completed.id,
      currentPeriodEndAt: end,
    },
  })
  await assert.rejects(quote(), hasCode('RENEWAL_ALREADY_USED'))
  const next = await atTime(end)(
    f.buyer.id,
    f.subscription.id,
    randomUUID(),
    f.terms.amountFen,
  )
  assert.notEqual(next.order.id, completed.id)
})

test('expired reads and scans preserve pending, confirmed and zero-payment facts; closed orders skip expiry', async () => {
  const now = await dbTime(),
    past = new Date(+now - day),
    admin = await paymentAdmin()
  const read = orderReadService(db)
  for (const paymentStatus of [
    'PENDING_VERIFICATION',
    'PAID',
    'NOT_REQUIRED',
  ] as const) {
    const f = await newFixture()
    const paid = paymentStatus === 'PAID',
      zero = paymentStatus === 'NOT_REQUIRED'
    const row = await db.order.create({
      data: f.orderData({
        amountFen: zero ? 0 : f.terms.amountFen,
        paymentStatus,
        fulfillmentStatus:
          paymentStatus === 'PENDING_VERIFICATION'
            ? 'NOT_STARTED'
            : 'PROCESSING',
        paidAt: paid ? past : null,
        paymentConfirmedAt: paid ? past : null,
        renewalDeadlineAt: now,
        createdAt: past,
      }),
    })
    if (!zero)
      await db.paymentTransaction.create({
        data: {
          orderId: row.id,
          kind: 'PAYMENT',
          channel: 'CASH',
          amountFen: row.amountFen,
          status: paid ? 'CONFIRMED' : 'PENDING',
          occurredAt: past,
          confirmedAt: paid ? past : null,
          createdByAdminId: admin.id,
          confirmedByAdminId: paid ? admin.id : null,
        },
      })
    const facts = () =>
      db.paymentTransaction.findMany({ where: { orderId: row.id } })
    const before = await facts()
    assert.equal(
      (await read.detailCustomer(f.buyer.id, row.id)).fulfillmentStatus,
      'EXPIRED',
    )
    const filtered = await read.listAdmin(
      listAdminOrders.parse({
        orderNo: row.orderNo,
        fulfillmentStatus: 'EXPIRED',
      }),
    )
    assert.equal(filtered.items[0]?.id, row.id)
    await Promise.all([sweep(), sweep()])
    const [after] = await orders(f)
    assert.deepEqual(after, {
      ...row,
      version: 2,
      fulfillmentStatus: 'EXPIRED',
      updatedAt: after.updatedAt,
    })
    assert.deepEqual(await facts(), before)
    assert.equal(
      await db.orderRevision.count({ where: { orderId: row.id } }),
      1,
    )
    assert.equal(await db.orderEvent.count({ where: { orderId: row.id } }), 1)
  }
  for (const fulfillmentStatus of ['COMPLETED', 'CANCELLED'] as const) {
    const f = await newFixture()
    const row = await db.order.create({
      data: f.orderData({ fulfillmentStatus, renewalDeadlineAt: now }),
    })
    await sweep()
    assert.deepEqual(await orders(f), [row])
  }
})

test('racing a date edit with confirmation freezes one consistent deadline', async () => {
  const f = await newFixture(),
    admin = await paymentAdmin()
  const newEnd = new Date(+f.subscription.expiresAt + day)
  const [created, edited] = await Promise.allSettled([
    confirm(f),
    subscriptionService(db).edit(
      f.subscription.id,
      { version: 1, reason: 'New supplier date', expiresAt: newEnd },
      admin.id,
      randomUUID(),
    ),
  ])
  assert.equal(created.status, 'fulfilled')
  const sub = await db.subscription.findUniqueOrThrow({
    where: { id: f.subscription.id },
  })
  const [row] = await orders(f)
  assert.deepEqual(row.renewalDeadlineAt, sub.expiresAt)
  if (edited.status === 'rejected')
    assert(hasCode('RENEWAL_UNRESOLVED')(edited.reason))
  else assert.deepEqual(sub.expiresAt, newEnd)
})
