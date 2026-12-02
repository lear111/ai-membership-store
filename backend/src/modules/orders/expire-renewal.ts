import { Prisma } from '../../generated/prisma/client.ts'
import { buildOrderSnapshot, orderRevisionSelect } from './revisions.ts'

export const renewalDue = Prisma.sql`renewalDeadlineAt <= UTC_TIMESTAMP(3)
  AND source='USER' AND kind='RENEWAL' AND hidden=FALSE
  AND fulfillmentStatus NOT IN ('COMPLETED','CANCELLED','EXPIRED')`

// Parent order is already exclusively locked. Preserve all payment facts.
export async function expireLockedRenewal(
  tx: Prisma.TransactionClient,
  id: string,
) {
  const changed =
    await tx.$executeRaw`UPDATE \`Order\` SET fulfillmentStatus='EXPIRED',
    version=version+1, updatedAt=UTC_TIMESTAMP(3) WHERE id=${id} AND ${renewalDue}`
  if (changed !== 1) throw new Error('Renewal no longer eligible for expiry')
  const row = await tx.order.findUniqueOrThrow({
    where: { id },
    select: orderRevisionSelect,
  })
  await tx.orderRevision.create({
    data: {
      orderId: id,
      version: row.version,
      snapshotSchemaVersion: 1,
      actorType: 'SYSTEM',
      reason: 'RENEWAL_EXPIRED',
      snapshotJson: buildOrderSnapshot(row),
    },
  })
  await tx.orderEvent.create({
    data: {
      orderId: id,
      eventType: 'FULFILLMENT_CHANGED',
      actorType: 'SYSTEM',
      toStateJson: {
        version: row.version,
        fulfillmentStatus: 'EXPIRED',
        paymentStatus: row.paymentStatus,
      },
    },
  })
  return row
}
