import { z } from 'zod'
import type {
  Order,
  Prisma,
  PrismaClient,
  ServicePeriodUnit,
} from '../../generated/prisma/client.ts'
import { transaction } from '../../db/transaction.ts'
import { ApiError } from '../../http/errors.ts'
import { mutation } from '../subscriptions/idempotency.ts'
import { id } from '../users/schemas.ts'
import { cancelLockedOrder, cancellationSelect } from './cancel.ts'
import { creationKey } from './create-schemas.ts'
import { nextRenewalEnd } from './service-period.ts'
import { expireLockedRenewal } from './expire-renewal.ts'
import { orderDeadline } from './dto.ts'
import { insertWithOrderNumber } from './order-number.ts'
import { hasConfirmedFullPayment, lockedPaymentFacts } from './payment-facts.ts'
import { buildOrderSnapshot, orderRevisionSelect } from './revisions.ts'

const displayedAmount = z.number().int().min(0).max(2147483647)

const subscriptionNotFound = () => new ApiError(404, 'NOT_FOUND', '订阅不存在')

function renewalResponse(
  order: Parameters<typeof orderDeadline>[0] &
    Pick<Order, 'id' | 'orderNo' | 'version' | 'amountFen'>,
  subscriptionId: string,
) {
  return {
    order: {
      id: order.id,
      orderNo: order.orderNo,
      subscriptionId,
      version: order.version,
      amountFen: order.amountFen,
      paymentStatus: order.paymentStatus,
      fulfillmentStatus: order.fulfillmentStatus,
      createdAt: order.createdAt.toISOString(),
      expiresAt:
        order.paymentStatus === 'NOT_REQUIRED' && !order.renewalDeadlineAt
          ? null
          : orderDeadline(order, order.createdAt).expiresAt.toISOString(),
    },
  }
}

async function lockTarget(
  tx: Prisma.TransactionClient,
  actorId: string,
  targetId: string,
) {
  // Take the subscription lock before any idempotency read. Different
  // keys for the same subscription then serialize without competing gap locks.
  const buyer = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM User
    WHERE id = ${actorId} AND role = 'CUSTOMER' AND status = 'ACTIVE' FOR SHARE
  `
  if (buyer.length === 0)
    throw new ApiError(403, 'ACCOUNT_NOT_ELIGIBLE', '账户尚不可下单')
  const target = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM Subscription
    WHERE id = ${targetId} AND userId = ${actorId} FOR UPDATE
  `
  if (target.length === 0) throw subscriptionNotFound()
}

type RenewalResult =
  | (ReturnType<typeof renewalResponse> & { quote?: never })
  | {
      order?: never
      quote: {
        subscriptionId: string
        productName: string
        expiresAt: string
        amountFen: number
        termLabel: string
        servicePeriodUnit: ServicePeriodUnit
        servicePeriodCount: number
      }
    }

async function resolveRenewal(
  tx: Prisma.TransactionClient,
  actorId: string,
  targetId: string,
  expectedAmountFen: number | null,
): Promise<RenewalResult> {
  const subscription = await tx.subscription.findUniqueOrThrow({
    where: { id: targetId },
    select: {
      expiresAt: true,
      status: true,
      billingAnchorAt: true,
      billingRevision: true,
      billingTimezone: true,
      currentPeriodStartAt: true,
      currentPeriodEndAt: true,
      earlyRenewalUsed: true,
      earlyRenewedPeriodStartAt: true,
      earlyRenewalOrderId: true,
      renewalPriceFen: true,
      termSnapshot: true,
      servicePeriodUnitSnapshot: true,
      servicePeriodCountSnapshot: true,
      productId: true,
      productNameSnapshot: true,
      productDescriptionSnapshot: true,
      productTypeSnapshot: true,
      priceSnapshotFen: true,
    },
  })
  const [product] = await tx.$queryRaw<
    { type: string; archivedAt: Date | null }[]
  >`
    SELECT type, archivedAt FROM Product WHERE id = ${subscription.productId} FOR SHARE
  `
  if (
    subscription.productTypeSnapshot !== 'SUBSCRIPTION' ||
    product?.type !== 'SUBSCRIPTION'
  )
    throw new ApiError(409, 'RENEWAL_PRODUCT_MISMATCH', '续费商品与订阅不一致')

  // Respect the subscription lock before locking Product, then Order.
  // A locking read sees committed changes even after waiting for a worker
  // or a different confirmation. Terminal history stays outside this set.
  const current = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM \`Order\`
          WHERE subscriptionId = ${targetId} AND source = 'USER'
            AND kind = 'RENEWAL' AND hidden = FALSE
            AND (paymentStatus = 'REFUND_PENDING'
              OR (cancelledAt IS NULL AND fulfillmentStatus NOT IN ('CANCELLED','COMPLETED')))
          ORDER BY id FOR UPDATE
        `
  if (current.length > 1)
    throw new ApiError(
      409,
      'RENEWAL_ORDER_CONFLICT',
      '该订阅存在多笔待处理续费订单',
    )

  if (current[0]) {
    const order = await tx.order.findUniqueOrThrow({
      where: { id: current[0].id },
      select: cancellationSelect,
    })
    if (order.userId !== actorId || order.productId !== subscription.productId)
      throw new ApiError(409, 'RENEWAL_ORDER_CONFLICT', '续费订单关联不一致')
    if (
      order.renewalDeadlineAt &&
      order.fulfillmentStatus !== 'CANCELLED' &&
      order.paymentStatus !== 'REFUND_PENDING'
    ) {
      if (order.fulfillmentStatus === 'EXPIRED')
        return renewalResponse(order, targetId)
      const [{ now }] = await tx.$queryRaw<
        { now: Date }[]
      >`SELECT UTC_TIMESTAMP(3) AS now`
      if (now >= order.renewalDeadlineAt) {
        const expired =
          expectedAmountFen === null
            ? { ...order, fulfillmentStatus: 'EXPIRED' as const }
            : await expireLockedRenewal(tx, order.id)
        return renewalResponse(expired, targetId)
      }
    }
    if (order.paymentStatus === 'REFUND_PENDING')
      throw new ApiError(409, 'RENEWAL_REFUND_PENDING', '请等待原续费订单退款')
    if (
      order.paymentStatus === 'NOT_REQUIRED' &&
      order.amountFen === 0 &&
      order.fulfillmentStatus === 'PROCESSING' &&
      !order.fulfilledAt &&
      !order.paidAt &&
      !order.paymentConfirmedAt &&
      !(await lockedPaymentFacts(tx, order.id)).length
    )
      return renewalResponse(order, targetId)
    if (
      order.paymentStatus === 'PAID' &&
      order.fulfillmentStatus === 'PROCESSING' &&
      !order.fulfilledAt
    ) {
      const payments = await lockedPaymentFacts(tx, order.id)
      if (!(await hasConfirmedFullPayment(tx, order, payments)))
        throw new ApiError(
          409,
          'RENEWAL_ORDER_CONFLICT',
          '续费订单缺少一致的确认付款流水',
        )
      return renewalResponse(order, targetId)
    }
    if (
      (order.paymentStatus !== 'UNPAID' &&
        order.paymentStatus !== 'PENDING_VERIFICATION') ||
      order.fulfillmentStatus !== 'NOT_STARTED' ||
      order.paidAt ||
      order.paymentConfirmedAt ||
      order.fulfilledAt
    )
      throw new ApiError(409, 'RENEWAL_ORDER_CONFLICT', '续费订单状态不一致')
    const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`
      SELECT UTC_TIMESTAMP(3) AS now
    `
    if (orderDeadline(order, now).expiresAt > now)
      return renewalResponse(order, targetId)
    // Expiration, replacement, and the new idempotency response all
    // commit together. The existing cancellation service closes attempts
    // and appends a SYSTEM revision/event under the same order lock.
    if (expectedAmountFen !== null)
      await cancelLockedOrder(tx, order, {
        type: 'SYSTEM',
        id: null,
        reason: 'PAYMENT_TIMEOUT',
      })
  }

  if (expectedAmountFen === null && !current[0]) {
    const [{ now }] = await tx.$queryRaw<
      { now: Date }[]
    >`SELECT UTC_TIMESTAMP(3) AS now`
    if (subscription.expiresAt <= now) {
      const termination =
        subscription.status === 'TERMINATED'
          ? await tx.subscriptionEvent.findFirst({
              where: {
                subscriptionId: targetId,
                eventType: { in: ['TERMINATED', 'AUTO_TERMINATED'] },
              },
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            })
          : null
      if (
        subscription.status === 'ACTIVE' ||
        termination?.eventType === 'AUTO_TERMINATED'
      )
        throw new ApiError(
          409,
          'RENEWAL_SUBSCRIPTION_EXPIRED',
          '订阅已到期，仍需服务可重新购买',
        )
    }
  }
  // Archive prevents a new order, including replacements. Existing orders retain their history.
  if (product.archivedAt !== null)
    throw new ApiError(409, 'PRODUCT_ARCHIVED', '归档商品不能创建续费订单')

  const {
    renewalPriceFen: amountFen,
    servicePeriodUnitSnapshot,
    servicePeriodCountSnapshot,
  } = subscription
  if (
    !servicePeriodUnitSnapshot ||
    !servicePeriodCountSnapshot ||
    servicePeriodCountSnapshot < 1
  )
    throw new ApiError(
      409,
      'RENEWAL_PERIOD_UNAVAILABLE',
      '订阅缺少结构化续费周期，请联系商家',
    )
  const [{ createdAt }] = await tx.$queryRaw<{ createdAt: Date }[]>`
    SELECT UTC_TIMESTAMP(3) AS createdAt
  `
  const {
    billingTimezone,
    billingAnchorAt,
    billingRevision,
    currentPeriodStartAt,
    currentPeriodEndAt,
    earlyRenewalUsed,
  } = subscription
  const incomplete = () =>
    new ApiError(
      409,
      'RENEWAL_BILLING_INCOMPLETE',
      '订阅计费资料不完整，请联系商家',
    )
  if (
    !billingAnchorAt ||
    !billingRevision ||
    billingRevision < 1 ||
    !currentPeriodStartAt ||
    !currentPeriodEndAt ||
    currentPeriodEndAt <= currentPeriodStartAt ||
    currentPeriodEndAt > subscription.expiresAt ||
    earlyRenewalUsed === null ||
    (earlyRenewalUsed
      ? subscription.earlyRenewedPeriodStartAt?.getTime() !==
          currentPeriodStartAt.getTime() || !subscription.earlyRenewalOrderId
      : subscription.earlyRenewedPeriodStartAt !== null ||
        subscription.earlyRenewalOrderId !== null)
  )
    throw incomplete()
  try {
    nextRenewalEnd(
      billingAnchorAt,
      subscription.expiresAt,
      billingTimezone ?? '',
      servicePeriodUnitSnapshot,
      servicePeriodCountSnapshot,
    )
  } catch {
    throw incomplete()
  }
  if (
    subscription.status !== 'ACTIVE' ||
    createdAt < currentPeriodStartAt ||
    createdAt >= subscription.expiresAt ||
    subscription.expiresAt.getTime() - createdAt.getTime() > 7 * 86400000
  )
    throw new ApiError(409, 'RENEWAL_WINDOW_CLOSED', '当前不在续费窗口')
  if (
    earlyRenewalUsed &&
    createdAt < currentPeriodEndAt &&
    subscription.earlyRenewedPeriodStartAt?.getTime() ===
      currentPeriodStartAt.getTime()
  )
    throw new ApiError(409, 'RENEWAL_ALREADY_USED', '本账期已成功续费')
  if (expectedAmountFen !== amountFen)
    return {
      quote: {
        subscriptionId: targetId,
        productName: subscription.productNameSnapshot,
        expiresAt: subscription.expiresAt.toISOString(),
        amountFen,
        termLabel: subscription.termSnapshot,
        servicePeriodUnit: servicePeriodUnitSnapshot,
        servicePeriodCount: servicePeriodCountSnapshot,
      },
    }
  const buyer = await tx.user.findUniqueOrThrow({
    where: { id: actorId },
    select: { loginEmail: true, notificationEmail: true },
  })
  // Prisma can supply its own default timestamps. Set the persisted
  // deadline anchor explicitly from the database clock.
  const order = await insertWithOrderNumber((orderNo) =>
    tx.order.create({
      data: {
        orderNo,
        userId: actorId,
        productId: subscription.productId,
        subscriptionId: targetId,
        source: 'USER',
        kind: 'RENEWAL',
        hidden: false,
        createdByUserId: actorId,
        renewalDeadlineAt: subscription.expiresAt,
        createdAt,
        updatedAt: createdAt,
        productNameSnapshot: subscription.productNameSnapshot,
        productDescriptionSnapshot: subscription.productDescriptionSnapshot,
        productTypeSnapshot: 'SUBSCRIPTION',
        // Preserve the configured price at subscription creation and freeze this trusted renewal quote separately.
        priceSnapshotFen: subscription.priceSnapshotFen,
        renewalPriceSnapshotFen: amountFen,
        termSnapshot: subscription.termSnapshot,
        servicePeriodUnitSnapshot,
        servicePeriodCountSnapshot,
        amountFen,
        contactEmailSnapshot: buyer.notificationEmail ?? buyer.loginEmail,
        paymentStatus: amountFen === 0 ? 'NOT_REQUIRED' : 'UNPAID',
        fulfillmentStatus: amountFen === 0 ? 'PROCESSING' : 'NOT_STARTED',
      },
      select: orderRevisionSelect,
    }),
  )
  await tx.orderRevision.create({
    data: {
      orderId: order.id,
      version: order.version,
      snapshotSchemaVersion: 1,
      snapshotJson: buildOrderSnapshot(order),
      actorType: 'USER',
      actorUserId: actorId,
    },
  })
  await tx.orderEvent.create({
    data: {
      orderId: order.id,
      eventType: 'ORDER_CREATED',
      actorType: 'USER',
      actorUserId: actorId,
      toStateJson: {
        version: order.version,
        amountFen: order.amountFen,
        priceSnapshotFen: order.priceSnapshotFen,
        renewalPriceSnapshotFen: order.renewalPriceSnapshotFen,
        paymentStatus: order.paymentStatus,
        fulfillmentStatus: order.fulfillmentStatus,
      },
    },
  })
  return renewalResponse(order, targetId)
}

// Preview only projects expiry. Confirmation and the worker persist the transition.
export function renewalQuoteService(database: PrismaClient) {
  return (actorId: string, subscriptionId: string) => {
    const targetId = id.parse(subscriptionId)
    return transaction(database, async (tx) => {
      await lockTarget(tx, actorId, targetId)
      return resolveRenewal(tx, actorId, targetId, null)
    })
  }
}

export function renewalOrderCreationService(database: PrismaClient) {
  return (
    actorId: string,
    subscriptionId: string,
    key: string,
    displayedAmountFen: number,
  ) => {
    const targetId = id.parse(subscriptionId)
    const expectedAmountFen = displayedAmount.parse(displayedAmountFen)
    return mutation(
      database,
      actorId,
      creationKey(key),
      'USER_RENEWAL_ORDER_CREATE',
      { subscriptionId: targetId, expectedAmountFen },
      (tx) => resolveRenewal(tx, actorId, targetId, expectedAmountFen),
      (tx) => lockTarget(tx, actorId, targetId),
    )
  }
}
