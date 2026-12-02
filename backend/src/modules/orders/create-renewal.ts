import { z } from 'zod'
import type { Order, PrismaClient } from '../../generated/prisma/client.ts'
import { ApiError } from '../../http/errors.ts'
import { mutation } from '../subscriptions/idempotency.ts'
import { id } from '../users/schemas.ts'
import { cancelLockedOrder, cancellationSelect } from './cancel.ts'
import { creationKey } from './create-schemas.ts'
import { orderDeadline } from './dto.ts'
import { insertWithOrderNumber } from './order-number.ts'
import { hasConfirmedFullPayment, lockedPaymentFacts } from './payment-facts.ts'
import { buildOrderSnapshot, orderRevisionSelect } from './revisions.ts'

const renewalTerms = z.strictObject({
  productId: id,
  amountFen: z.number().int().min(1).max(2147483647),
  termSnapshot: z.string().trim().min(1).max(40),
  servicePeriodUnit: z.enum(['DAY', 'MONTH', 'YEAR']),
  servicePeriodCount: z.number().int().min(1).max(2147483647),
})
type RenewalTerms = z.input<typeof renewalTerms>

const subscriptionNotFound = () => new ApiError(404, 'NOT_FOUND', '订阅不存在')

function renewalResponse(
  order: Parameters<typeof orderDeadline>[0] &
    Pick<Order, 'id' | 'orderNo' | 'version'>,
  subscriptionId: string,
) {
  return {
    order: {
      id: order.id,
      orderNo: order.orderNo,
      subscriptionId,
      version: order.version,
      paymentStatus: order.paymentStatus,
      fulfillmentStatus: order.fulfillmentStatus,
      createdAt: order.createdAt.toISOString(),
      expiresAt: orderDeadline(order, order.createdAt).expiresAt.toISOString(),
    },
  }
}

// Internal only. The caller supplies an authenticated actor and trusted terms.
// Do not wire these inputs to an HTTP request or derive eligibility from status.
export function renewalOrderCreationService(database: PrismaClient) {
  return async (
    actorId: string,
    subscriptionId: string,
    key: string,
    trustedTerms: RenewalTerms,
  ) => {
    const targetId = id.parse(subscriptionId)
    const terms = renewalTerms.parse(trustedTerms)
    return mutation(
      database,
      actorId,
      creationKey(key),
      'USER_RENEWAL_ORDER_CREATE',
      { subscriptionId: targetId, terms },
      async (tx) => {
        const buyer = await tx.user.findUniqueOrThrow({
          where: { id: actorId },
          select: { loginEmail: true, notificationEmail: true },
        })
        const subscription = await tx.subscription.findUniqueOrThrow({
          where: { id: targetId },
          select: {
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
          terms.productId !== subscription.productId ||
          subscription.productTypeSnapshot !== 'SUBSCRIPTION' ||
          product?.type !== 'SUBSCRIPTION'
        )
          throw new ApiError(
            409,
            'RENEWAL_PRODUCT_MISMATCH',
            '续费商品与订阅不一致',
          )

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
          if (
            order.userId !== actorId ||
            order.productId !== subscription.productId
          )
            throw new ApiError(
              409,
              'RENEWAL_ORDER_CONFLICT',
              '续费订单关联不一致',
            )
          if (order.paymentStatus === 'REFUND_PENDING')
            throw new ApiError(
              409,
              'RENEWAL_REFUND_PENDING',
              '请等待原续费订单退款',
            )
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
            throw new ApiError(
              409,
              'RENEWAL_ORDER_CONFLICT',
              '续费订单状态不一致',
            )
          const [{ now }] = await tx.$queryRaw<{ now: Date }[]>`
            SELECT UTC_TIMESTAMP(3) AS now
          `
          if (orderDeadline(order, now).expiresAt > now)
            return renewalResponse(order, targetId)
          // Expiration, replacement, and the new idempotency response all
          // commit together. The existing cancellation service closes attempts
          // and appends a SYSTEM revision/event under the same order lock.
          await cancelLockedOrder(tx, order, {
            type: 'SYSTEM',
            id: null,
            reason: 'PAYMENT_TIMEOUT',
          })
        }

        // Archive prevents a new order, including replacements. Existing orders retain their history.
        if (product.archivedAt !== null)
          throw new ApiError(
            409,
            'PRODUCT_ARCHIVED',
            '归档商品不能创建续费订单',
          )

        // Prisma can supply its own default timestamps. Set the persisted
        // deadline anchor explicitly from the database clock.
        const [{ createdAt }] = await tx.$queryRaw<{ createdAt: Date }[]>`
          SELECT UTC_TIMESTAMP(3) AS createdAt
        `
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
              createdAt,
              updatedAt: createdAt,
              productNameSnapshot: subscription.productNameSnapshot,
              productDescriptionSnapshot:
                subscription.productDescriptionSnapshot,
              productTypeSnapshot: 'SUBSCRIPTION',
              // Preserve the configured price at subscription creation and freeze this trusted renewal quote separately.
              priceSnapshotFen: subscription.priceSnapshotFen,
              renewalPriceSnapshotFen: terms.amountFen,
              termSnapshot: terms.termSnapshot,
              servicePeriodUnitSnapshot: terms.servicePeriodUnit,
              servicePeriodCountSnapshot: terms.servicePeriodCount,
              amountFen: terms.amountFen,
              contactEmailSnapshot: buyer.notificationEmail ?? buyer.loginEmail,
              paymentStatus: 'UNPAID',
              fulfillmentStatus: 'NOT_STARTED',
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
      },
      async (tx) => {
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
      },
    )
  }
}
