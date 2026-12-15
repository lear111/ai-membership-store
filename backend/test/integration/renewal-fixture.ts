import { randomUUID } from 'node:crypto'
import type { Prisma, PrismaClient } from '../../src/generated/prisma/client.ts'
import { activeCredentials } from './support.ts'
import { legacySubscription } from './legacy-subscription.ts'

export async function renewalFixture(
  db: PrismaClient,
  expiresAt = new Date(Date.now() + 4 * 86400000),
  beforeOperations = false,
) {
  const buyer = await db.user.create({
    data: {
      ...(await activeCredentials()),
      status: 'ACTIVE',
      loginEmail: randomUUID() + '@example.test',
    },
  })
  const product = await db.product.create({
    data: {
      slug: randomUUID(),
      name: 'Fictional subscription product',
      type: 'SUBSCRIPTION',
      priceFen: 2500,
      renewalPriceFen: 2000,
      termLabel: 'One month',
      servicePeriodUnit: 'MONTH',
      servicePeriodCount: 1,
    },
  })
  const data: Prisma.SubscriptionUncheckedCreateInput = {
    userId: buyer.id,
    productId: product.id,
    sourceType: 'ADMIN',
    productNameSnapshot: product.name,
    productTypeSnapshot: product.type,
    priceSnapshotFen: product.priceFen,
    termSnapshot: product.termLabel,
    renewalPriceFen: 1750,
    servicePeriodUnitSnapshot: 'MONTH',
    servicePeriodCountSnapshot: 2,
    startedAt: new Date('2024-01-01T00:00:00Z'),
    billingRevision: 1,
    billingAnchorAt: expiresAt,
    billingTimezone: 'UTC',
    earlyRenewalUsed: false,
    currentPeriodStartAt: new Date(expiresAt.getTime() - 30 * 86400000),
    currentPeriodEndAt: expiresAt,
    expiresAt,
  }
  const subscription = beforeOperations
    ? await legacySubscription(db, data)
    : await db.subscription.create({ data })
  const terms = {
    productId: product.id,
    amountFen: 1750,
    termSnapshot: 'Synthetic two months',
    servicePeriodUnit: 'MONTH' as const,
    servicePeriodCount: 2,
  }
  const orderData = (
    extra: Partial<Prisma.OrderUncheckedCreateInput> = {},
  ): Prisma.OrderUncheckedCreateInput => ({
    renewalDeadlineAt: expiresAt,
    orderNo: randomUUID(),
    userId: buyer.id,
    productId: product.id,
    subscriptionId: subscription.id,
    source: 'USER',
    kind: 'RENEWAL',
    hidden: false,
    createdByUserId: buyer.id,
    productNameSnapshot: product.name,
    productTypeSnapshot: 'SUBSCRIPTION',
    termSnapshot: terms.termSnapshot,
    servicePeriodUnitSnapshot: terms.servicePeriodUnit,
    servicePeriodCountSnapshot: terms.servicePeriodCount,
    amountFen: terms.amountFen,
    paymentStatus: 'UNPAID',
    fulfillmentStatus: 'NOT_STARTED',
    ...extra,
  })
  return { buyer, product, subscription, terms, orderData }
}
