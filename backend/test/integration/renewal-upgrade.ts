import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createDatabase } from '../../src/db/client.ts'
import { releaseMigrations } from '../../src/db/bootstrap-migrations.ts'
import { buildOrderSnapshot } from '../../src/modules/orders/revisions.ts'
import { businessSnapshot } from './order-source-support.ts'
import { renewalFixture } from './renewal-fixture.ts'
import { integrationEnvironment } from './support.ts'

const db = createDatabase(integrationEnvironment().DATABASE_URL)
const [phase, path] = process.argv.slice(2)
const newMigration = '20261201000000_customer_renewal_order_creator'
assert.ok(path && (phase === 'before' || phase === 'after'))

async function snapshot() {
  const history = await db.$queryRaw<
    {
      name: string
      checksum: string
      finishedAt: Date | null
      rolledBackAt: Date | null
    }[]
  >`
    SELECT migration_name AS name, checksum, finished_at AS finishedAt, rolled_back_at AS rolledBackAt
    FROM _prisma_migrations ORDER BY migration_name
  `
  const expected = releaseMigrations()
  if (phase === 'before') expected.delete(newMigration)
  assert.equal(history.length, phase === 'before' ? 15 : 16)
  assert.deepEqual(
    history.map((row) => row.name).sort(),
    [...expected.keys()].sort(),
  )
  for (const row of history)
    assert(
      row.finishedAt &&
        !row.rolledBackAt &&
        expected.get(row.name)?.has(row.checksum),
    )

  const checks = await db.$queryRaw<{ name: string; clause: string }[]>`
    SELECT t.CONSTRAINT_NAME AS name, c.CHECK_CLAUSE AS clause
    FROM information_schema.TABLE_CONSTRAINTS t JOIN information_schema.CHECK_CONSTRAINTS c
      ON t.CONSTRAINT_SCHEMA = c.CONSTRAINT_SCHEMA AND t.CONSTRAINT_NAME = c.CONSTRAINT_NAME
    WHERE t.TABLE_SCHEMA = DATABASE() AND t.TABLE_NAME = 'Order'
    ORDER BY t.CONSTRAINT_NAME
  `
  const creator = checks.find((row) => row.name === 'Order_creator_check')
  assert(creator)
  const metadata = {
    checks: checks.filter((row) => row.name !== creator.name),
    triggers: await db.$queryRaw`
      SELECT TRIGGER_NAME, EVENT_MANIPULATION, ACTION_TIMING, ACTION_ORDER, ACTION_STATEMENT, DEFINER
      FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()
      ORDER BY EVENT_OBJECT_TABLE, EVENT_MANIPULATION, ACTION_ORDER
    `,
    indexes: await db.$queryRaw`
      SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, INDEX_TYPE
      FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE()
      ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX
    `,
    foreignKeys: await db.$queryRaw`
      SELECT TABLE_NAME, CONSTRAINT_NAME, UNIQUE_CONSTRAINT_NAME, UPDATE_RULE, DELETE_RULE, REFERENCED_TABLE_NAME
      FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()
      ORDER BY TABLE_NAME, CONSTRAINT_NAME
    `,
  }
  return {
    creator: creator.clause,
    history: history.filter((row) => row.name !== newMigration),
    business: await businessSnapshot(db),
    revisions: await db.orderRevision.findMany({ orderBy: { id: 'asc' } }),
    metadata,
  }
}

try {
  if (phase === 'before') {
    const fixture = await renewalFixture(db)
    await assert.rejects(
      db.order.create({ data: fixture.orderData() }),
      /Order_creator_check/,
    )
    const when = new Date('2028-02-01T00:00:00Z')
    const ordinary = await db.order.create({
      data: fixture.orderData({ subscriptionId: null, kind: 'INITIAL' }),
    })
    const historical = await db.order.create({
      data: fixture.orderData({
        source: 'SYSTEM_RENEWAL',
        hidden: true,
        createdByUserId: null,
        paymentStatus: 'PAID',
        fulfillmentStatus: 'COMPLETED',
        paidAt: when,
        paymentConfirmedAt: when,
        fulfilledAt: when,
        renewalForPeriodStartAt: new Date('2028-01-01T00:00:00Z'),
        renewalPeriodStartAt: when,
        renewalPeriodEndAt: new Date('2028-03-01T00:00:00Z'),
        billingAnchorSnapshotAt: when,
        billingTimezoneSnapshot: 'UTC',
        billingRevisionSnapshot: 1,
        renewalRequestKeyHash: createHash('sha256')
          .update('synthetic-key')
          .digest('hex'),
        renewalRequestHash: createHash('sha256')
          .update('synthetic-request')
          .digest('hex'),
      }),
    })
    for (const order of [ordinary, historical]) {
      const actorType = order.hidden ? 'SYSTEM' : 'USER'
      const actorUserId = order.createdByUserId
      await db.orderRevision.create({
        data: {
          orderId: order.id,
          version: 1,
          snapshotSchemaVersion: 1,
          snapshotJson: buildOrderSnapshot(order),
          actorType,
          actorUserId,
        },
      })
      await db.orderEvent.create({
        data: {
          orderId: order.id,
          eventType: 'ORDER_CREATED',
          actorType,
          actorUserId,
        },
      })
    }
  }
  const { creator, ...unchanged } = await snapshot()
  const fingerprint = {
    creator: createHash('sha256').update(creator).digest('hex'),
    unchanged: createHash('sha256')
      .update(
        JSON.stringify(unchanged, (_, value) =>
          typeof value === 'bigint' ? value.toString() : value,
        ),
      )
      .digest('hex'),
  }
  if (phase === 'before') writeFileSync(path, JSON.stringify(fingerprint))
  else {
    const previous = JSON.parse(readFileSync(path, 'utf8'))
    assert.notEqual(
      fingerprint.creator,
      previous.creator,
      'Expected the creator CHECK to change',
    )
    assert.equal(
      fingerprint.unchanged,
      previous.unchanged,
      'Migration changed existing records, migration history or protected metadata',
    )
    console.info(
      '15-to-16 upgrade preserved populated business rows, checks, triggers, indexes, foreign keys and all prior migration checksums.',
    )
  }
} finally {
  await db.$disconnect()
}
