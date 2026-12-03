import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createDatabase } from '../../src/db/client.ts'
import { releaseMigrations } from '../../src/db/bootstrap-migrations.ts'
import { customerWechatPayment } from '../../src/modules/orders/payment-claim.ts'
import { businessSnapshot } from './order-source-support.ts'
import { renewalFixture } from './renewal-fixture.ts'
import { integrationEnvironment } from './support.ts'

const db = createDatabase(integrationEnvironment().DATABASE_URL)
const [phase, path] = process.argv.slice(2)
const migration = '20261202010000_email_notifications'
assert(phase === 'before' || phase === 'after')
try {
  if (phase === 'before') {
    const f = await renewalFixture(db)
    const order = await db.order.create({ data: f.orderData() })
    await customerWechatPayment(db).claim(
      order.id,
      f.buyer.id,
      1,
      'pre-email-fixture',
      'CUSTOMER',
      'pre-email-fixture',
    )
  } else {
    assert.equal(await db.emailNotification.count(), 0)
  }
  const history = await db.$queryRaw<
    {
      migration_name: string
      checksum: string
      finished_at: Date | null
      rolled_back_at: Date | null
    }[]
  >`SELECT migration_name,checksum,finished_at,rolled_back_at FROM _prisma_migrations ORDER BY migration_name`
  const expected = releaseMigrations()
  if (phase === 'before') expected.delete(migration)
  assert.equal(history.length, expected.size)
  for (const row of history) {
    assert(
      row.finished_at &&
        !row.rolled_back_at &&
        expected.get(row.migration_name)?.has(row.checksum),
    )
  }
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify(
        {
          history: history.filter((row) => row.migration_name !== migration),
          business: await businessSnapshot(db),
          revisions: await db.orderRevision.findMany({
            orderBy: { id: 'asc' },
          }),
        },
        (_, value) => (typeof value === 'bigint' ? value.toString() : value),
      ),
    )
    .digest('hex')
  if (phase === 'before') writeFileSync(path, fingerprint)
  else {
    assert.equal(fingerprint, readFileSync(path, 'utf8'))
    console.info(
      '17-to-18 migration preserved populated business rows and historical payment claim without backfilling mail jobs.',
    )
  }
} finally {
  await db.$disconnect()
}
