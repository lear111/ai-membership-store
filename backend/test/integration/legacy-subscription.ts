import { randomUUID } from 'node:crypto'
import type { Prisma, PrismaClient } from '../../src/generated/prisma/client.ts'

// Newer clients write the follow-up default even when a SELECT omits it.
// Seed only the columns present on the historical schemas under test.
export async function legacySubscription(
  db: PrismaClient,
  data: Prisma.SubscriptionUncheckedCreateInput,
) {
  const id = randomUUID()
  await db.$executeRaw`INSERT INTO Subscription
    (id, userId, productId, createdByAdminId, sourceType, productNameSnapshot,
     productTypeSnapshot, priceSnapshotFen, termSnapshot, startedAt, expiresAt,
     renewalPriceFen, servicePeriodUnitSnapshot, servicePeriodCountSnapshot,
     billingAnchorAt, billingTimezone, billingRevision, currentPeriodStartAt,
     currentPeriodEndAt, earlyRenewalUsed, updatedAt)
    VALUES (${id}, ${data.userId}, ${data.productId}, ${data.createdByAdminId ?? null},
      ${data.sourceType}, ${data.productNameSnapshot}, ${data.productTypeSnapshot},
      ${data.priceSnapshotFen}, ${data.termSnapshot}, ${data.startedAt}, ${data.expiresAt},
      ${data.renewalPriceFen}, ${data.servicePeriodUnitSnapshot ?? null},
      ${data.servicePeriodCountSnapshot ?? null}, ${data.billingAnchorAt ?? null},
      ${data.billingTimezone ?? null}, ${data.billingRevision ?? null},
      ${data.currentPeriodStartAt ?? null}, ${data.currentPeriodEndAt ?? null},
      ${data.earlyRenewalUsed ?? null}, UTC_TIMESTAMP(3))`
  return db.subscription.findUniqueOrThrow({
    where: { id },
    omit: { adminAlias: true, followUpStatus: true },
  })
}
