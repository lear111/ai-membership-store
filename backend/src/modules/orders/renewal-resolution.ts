import { z } from 'zod'
import { ApiError } from '../../http/errors.ts'
import {
  Prisma,
  type PrismaClient,
  type Subscription,
} from '../../generated/prisma/client.ts'
import { mutation } from '../subscriptions/idempotency.ts'
import { id as entityId } from '../users/schemas.ts'
import { adminOrderDto } from './dto.ts'
import { expireLockedRenewal } from './expire-renewal.ts'
import { fulfillOrder } from './fulfill-schemas.ts'
import { fulfilledSubscriptionDto } from './fulfill.ts'
import { hasConfirmedFullPayment } from './payment-facts.ts'
import { recordPayment } from './payment-schemas.ts'
import { paymentSelect } from './payments.ts'
import { customerRenewalWhere } from './renewal-scope.ts'
import { buildOrderSnapshot, orderRevisionSelect } from './revisions.ts'
import { nextRenewalEnd } from './service-period.ts'

const evidence = recordPayment.omit({ expectedVersion: true })
const actualTime = z.iso.datetime({ precision: 3 })
export const fulfillRenewalOrder = fulfillOrder.extend({
  fulfilledAt: actualTime,
})
const resolutionFields = {
  expectedVersion: fulfillOrder.shape.expectedVersion,
  reason: z.string().trim().min(1).max(500),
}
export const reconcileRenewal = z.discriminatedUnion('outcome', [
  z.strictObject({
    ...resolutionFields,
    outcome: z.literal('COMPLETED'),
    fulfilledAt: actualTime,
  }),
  z.strictObject({ ...resolutionFields, outcome: z.literal('NO_PAYMENT') }),
  z.strictObject({
    ...resolutionFields,
    outcome: z.literal('REFUND_PENDING'),
    receipt: evidence.optional(),
    failedAttemptIds: z.array(entityId).max(100).default([]),
  }),
])

type Reconciliation = z.output<typeof reconcileRenewal>
type Intent = z.output<typeof fulfillRenewalOrder> | Reconciliation
const missing = () => new ApiError(404, 'NOT_FOUND', '续费订单不存在')
const conflict = () =>
  new ApiError(
    409,
    'RENEWAL_RESOLUTION_CONFLICT',
    '请核对续费截止、订单状态及实际全额收款',
  )
const select = {
  ...orderRevisionSelect,
  user: {
    select: {
      id: true,
      username: true,
      adminLabel: true,
      loginEmail: true,
      notificationEmail: true,
    },
  },
} as const
type RenewalOrder = Prisma.OrderGetPayload<{ select: typeof select }>
type Payment = Prisma.PaymentTransactionGetPayload<{
  select: typeof paymentSelect
}>

async function paymentsFor(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM PaymentTransaction WHERE orderId=${id} ORDER BY id FOR UPDATE`
  return tx.paymentTransaction.findMany({
    where: { orderId: id },
    select: paymentSelect,
  })
}

function zeroPayment(order: RenewalOrder, payments: Payment[]) {
  return (
    order.amountFen === 0 &&
    order.paymentStatus === 'NOT_REQUIRED' &&
    !order.paidAt &&
    !order.paymentConfirmedAt &&
    payments.length === 0
  )
}

async function subscriptionUpdate(
  tx: Prisma.TransactionClient,
  sub: Subscription,
  order: RenewalOrder,
  fulfilledAt: Date,
  actorId: string,
  reason: string | null,
  now: Date,
) {
  const {
    currentPeriodStartAt: start,
    currentPeriodEndAt: end,
    expiresAt,
    billingAnchorAt,
    billingTimezone,
    servicePeriodUnitSnapshot: unit,
    servicePeriodCountSnapshot: count,
  } = sub
  if (
    sub.userId !== order.userId ||
    sub.productId !== order.productId ||
    sub.productTypeSnapshot !== 'SUBSCRIPTION' ||
    +expiresAt !== +order.renewalDeadlineAt! ||
    !start ||
    !end ||
    +end <= +start ||
    +end > +expiresAt ||
    fulfilledAt < start ||
    !billingAnchorAt ||
    !billingTimezone ||
    !unit ||
    !count ||
    !sub.billingRevision ||
    (sub.earlyRenewalUsed && fulfilledAt < end)
  )
    throw conflict()
  if (sub.status === 'TERMINATED') {
    const termination = await tx.subscriptionEvent.findFirst({
      where: {
        subscriptionId: sub.id,
        eventType: { in: ['TERMINATED', 'AUTO_TERMINATED'] },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
    if (
      termination?.eventType !== 'AUTO_TERMINATED' ||
      !sub.terminatedAt ||
      sub.terminatedAt < expiresAt
    )
      throw conflict()
  }
  let newExpiresAt: Date
  try {
    newExpiresAt = nextRenewalEnd(
      billingAnchorAt,
      expiresAt,
      billingTimezone,
      unit,
      count,
    )
  } catch {
    throw new ApiError(
      409,
      'RENEWAL_BILLING_INCOMPLETE',
      '续费账期无法计算，请核对订阅资料',
    )
  }
  const periodStart = fulfilledAt < end ? start : end
  const periodEnd = fulfilledAt < end ? end : expiresAt
  const updated = await tx.subscription.update({
    where: { id: sub.id },
    data: {
      expiresAt: newExpiresAt,
      status: newExpiresAt > now ? 'ACTIVE' : 'TERMINATED',
      terminatedAt: newExpiresAt > now ? null : (sub.terminatedAt ?? now),
      terminationReason: newExpiresAt > now ? null : '订阅到期',
      currentPeriodStartAt: periodStart,
      currentPeriodEndAt: periodEnd,
      earlyRenewalUsed: true,
      earlyRenewedPeriodStartAt: periodStart,
      earlyRenewalOrderId: order.id,
      followUpStatus: 'PENDING',
      version: { increment: 1 },
      updatedAt: now,
    },
  })
  await tx.subscriptionEvent.create({
    data: {
      subscriptionId: sub.id,
      orderId: order.id,
      eventType: 'RENEWED',
      actorType: 'ADMIN',
      actorAdminId: actorId,
      oldStartedAt: sub.startedAt,
      newStartedAt: sub.startedAt,
      oldExpiresAt: expiresAt,
      newExpiresAt,
      beforeJson: {
        version: sub.version,
        followUpStatus: sub.followUpStatus,
        status: sub.status,
        expiresAt: expiresAt.toISOString(),
      },
      afterJson: {
        version: updated.version,
        followUpStatus: updated.followUpStatus,
        status: updated.status,
        expiresAt: newExpiresAt.toISOString(),
        earlyRenewalOrderId: order.id,
      },
      reason,
      createdAt: now,
    },
  })
  return updated
}

async function confirmResolutionReceipt(
  tx: Prisma.TransactionClient,
  order: RenewalOrder,
  payments: Payment[],
  input: z.output<typeof evidence>,
  failedAttemptIds: string[],
  now: Date,
  actorId: string,
) {
  if (input.amountFen !== order.amountFen)
    throw new ApiError(
      409,
      'PAYMENT_AMOUNT_MISMATCH',
      '实收与订单金额不一致，请保持待核对并联系负责人',
    )
  const occurredAt = new Date(input.occurredAt)
  if (
    !['UNPAID', 'PENDING_VERIFICATION'].includes(order.paymentStatus) ||
    order.paidAt ||
    order.paymentConfirmedAt ||
    occurredAt < order.createdAt ||
    occurredAt > now ||
    payments.some(
      (p) => p.kind === 'REFUND' || p.status === 'CONFIRMED' || p.confirmedAt,
    )
  )
    throw conflict()
  const pending = payments.filter((p) => p.status === 'PENDING')
  const mismatches = new Set(failedAttemptIds)
  if (
    mismatches.size !== failedAttemptIds.length ||
    failedAttemptIds.some((id) => !pending.some((p) => p.id === id))
  )
    throw conflict()
  const remaining = pending.filter((p) => !mismatches.has(p.id))
  const match = remaining.find(
    (p) =>
      p.amountFen === input.amountFen &&
      p.channel === input.channel &&
      +p.occurredAt === +occurredAt &&
      p.externalReference === (input.externalReference || null),
  )
  if (remaining.length > 1 || (remaining.length === 1 && !match))
    throw new ApiError(
      409,
      'OTHER_PENDING_PAYMENTS',
      '请逐笔核实并选择与实收不符的待处理付款记录',
    )
  if (failedAttemptIds.length) {
    await tx.paymentTransaction.updateMany({
      where: { orderId: order.id, id: { in: failedAttemptIds } },
      data: { status: 'FAILED' },
    })
    await tx.orderEvent.createMany({
      data: pending
        .filter((p) => mismatches.has(p.id))
        .map((p) => ({
          orderId: order.id,
          eventType: 'NOTE',
          actorType: 'ADMIN',
          actorAdminId: actorId,
          toStateJson: {
            operation: 'PAYMENT_FAILED',
            transactionId: p.id,
            amountFen: p.amountFen,
            channel: p.channel,
            transactionStatus: 'FAILED',
          },
          note: '到期核对时确认该尝试与实收记录不符',
          createdAt: now,
        })),
    })
  }
  const recorded = match
    ? await tx.paymentTransaction.update({
        where: { id: match.id },
        data: {
          status: 'CONFIRMED',
          confirmedAt: now,
          confirmedByAdminId: actorId,
        },
        select: paymentSelect,
      })
    : await tx.paymentTransaction.create({
        data: {
          orderId: order.id,
          ...input,
          occurredAt,
          kind: 'PAYMENT',
          status: 'CONFIRMED',
          confirmedAt: now,
          createdByAdminId: actorId,
          confirmedByAdminId: actorId,
        },
        select: paymentSelect,
      })
  await tx.orderEvent.create({
    data: {
      orderId: order.id,
      eventType: 'PAYMENT_CONFIRMED',
      actorType: 'ADMIN',
      actorAdminId: actorId,
      toStateJson: {
        operation: 'PAYMENT_CONFIRMED',
        transactionId: recorded.id,
        amountFen: recorded.amountFen,
        channel: recorded.channel,
        transactionStatus: 'CONFIRMED',
      },
      createdAt: now,
    },
  })
  return { paidAt: occurredAt, paymentConfirmedAt: now }
}

export function renewalResolutionService(database: PrismaClient) {
  return async (
    id: string,
    input: Intent,
    actorId: string,
    key: string,
    requestId: string,
  ) => {
    // Find the immutable target before entering Serializable, then lock Subscription -> Order -> PaymentTransaction.
    const locator = await database.order.findFirst({
      where: { id, ...customerRenewalWhere },
      select: { subscriptionId: true },
    })
    if (!locator?.subscriptionId) throw missing()
    const target = locator.subscriptionId
    const late = 'outcome' in input
    return mutation(
      database,
      actorId,
      key,
      late ? 'RENEWAL_RECONCILED' : 'RENEWAL_FULFILLED',
      { id, ...input },
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM Subscription WHERE id=${target} FOR UPDATE`
        await tx.$queryRaw`SELECT id FROM \`Order\` WHERE id=${id} FOR UPDATE`
        let order = await tx.order.findFirst({
          where: { id, subscriptionId: target, ...customerRenewalWhere },
          select,
        })
        if (!order?.renewalDeadlineAt) throw missing()
        const deadline = order.renewalDeadlineAt
        const payments = await paymentsFor(tx, id)
        let [{ now }] = await tx.$queryRaw<
          { now: Date }[]
        >`SELECT UTC_TIMESTAMP(3) AS now`
        // The read API projects EXPIRED at the cutoff even before the worker persists it.
        if (order.version !== input.expectedVersion)
          throw new ApiError(
            409,
            'VERSION_CONFLICT',
            '订单版本已变化，请重新读取',
          )
        const reason = late ? input.reason : input.fulfillmentNote
        if (
          order.cancelledAt ||
          order.fulfilledAt ||
          order.cancellationReason ||
          (late
            ? now < deadline ||
              !['NOT_STARTED', 'PROCESSING', 'EXPIRED'].includes(
                order.fulfillmentStatus,
              )
            : now >= deadline || order.fulfillmentStatus !== 'PROCESSING')
        )
          throw conflict()
        if (late && order.fulfillmentStatus !== 'EXPIRED') {
          await expireLockedRenewal(tx, id)
          order = await tx.order.findUniqueOrThrow({ where: { id }, select })
          now = order.updatedAt
        }
        const before = order
        const confirmed =
          order.paymentStatus === 'PAID' &&
          (await hasConfirmedFullPayment(tx, order, payments))
        const zero = zeroPayment(order, payments)
        const completing = !late || input.outcome === 'COMPLETED'
        let sub: Subscription | undefined
        let paymentStatus = order.paymentStatus
        let fulfilledAt: Date | null = null
        let paymentTimes: { paidAt: Date; paymentConfirmedAt: Date } | undefined
        if (completing) {
          if (!('fulfilledAt' in input)) throw conflict()
          fulfilledAt = new Date(input.fulfilledAt)
          if (
            fulfilledAt < order.createdAt ||
            fulfilledAt >= deadline ||
            fulfilledAt > now ||
            (!zero &&
              (!confirmed ||
                fulfilledAt <= order.paymentConfirmedAt! ||
                order.paidAt! >= deadline))
          )
            throw conflict()
          const subscription = await tx.subscription.findUniqueOrThrow({
            where: { id: target },
          })
          sub = await subscriptionUpdate(
            tx,
            subscription,
            order,
            fulfilledAt,
            actorId,
            reason,
            now,
          )
        } else if (input.outcome === 'REFUND_PENDING') {
          if (confirmed) {
            if (input.receipt || input.failedAttemptIds.length) throw conflict()
          } else {
            if (!input.receipt) throw conflict()
            paymentTimes = await confirmResolutionReceipt(
              tx,
              order,
              payments,
              input.receipt,
              input.failedAttemptIds,
              now,
              actorId,
            )
          }
          paymentStatus = 'REFUND_PENDING'
        } else if (!zero) {
          if (
            !['UNPAID', 'PENDING_VERIFICATION'].includes(order.paymentStatus) ||
            order.paidAt ||
            order.paymentConfirmedAt ||
            payments.some(
              (p) =>
                p.kind === 'REFUND' ||
                p.status === 'CONFIRMED' ||
                p.confirmedAt,
            )
          )
            throw conflict()
          await tx.paymentTransaction.updateMany({
            where: {
              orderId: id,
              kind: 'PAYMENT',
              status: 'PENDING',
              confirmedAt: null,
            },
            data: { status: 'FAILED' },
          })
          paymentStatus = 'UNPAID'
        }
        const at = late
          ? Prisma.sql`renewalDeadlineAt <= UTC_TIMESTAMP(3)`
          : Prisma.sql`renewalDeadlineAt > UTC_TIMESTAMP(3)`
        const changed = await tx.$executeRaw`
          UPDATE \`Order\` SET
            paymentStatus = ${paymentStatus}, fulfillmentStatus = ${completing ? 'COMPLETED' : 'CANCELLED'},
            paidAt = ${paymentTimes?.paidAt ?? order.paidAt},
            paymentConfirmedAt = ${paymentTimes?.paymentConfirmedAt ?? order.paymentConfirmedAt},
            fulfilledAt = ${fulfilledAt}, cancelledAt = ${completing ? null : now},
            cancellationReason = ${completing ? null : reason}, version = version + 1, updatedAt = ${now}
          WHERE id = ${id} AND version = ${order.version} AND ${at}
        `
        if (changed !== 1) throw conflict()
        const saved = await tx.order.findUniqueOrThrow({
          where: { id },
          select,
        })
        const state = (row: RenewalOrder) => ({
          operation: completing ? 'ORDER_FULFILLED' : 'ORDER_CANCELLED',
          subscriptionId: target,
          version: row.version,
          amountFen: row.amountFen,
          paymentStatus: row.paymentStatus,
          fulfillmentStatus: row.fulfillmentStatus,
          fulfilledAt: row.fulfilledAt?.toISOString() ?? null,
          cancelledAt: row.cancelledAt?.toISOString() ?? null,
        })
        const beforeJson = state(before),
          afterJson = state(saved)
        await tx.orderRevision.create({
          data: {
            orderId: id,
            version: saved.version,
            snapshotSchemaVersion: 1,
            actorType: 'ADMIN',
            actorUserId: actorId,
            reason,
            snapshotJson: buildOrderSnapshot(saved),
            createdAt: now,
          },
        })
        await tx.orderEvent.create({
          data: {
            orderId: id,
            eventType: completing ? 'COMPLETED' : 'CANCELLED',
            actorType: 'ADMIN',
            actorAdminId: actorId,
            fromStateJson: beforeJson,
            toStateJson: afterJson,
            note: reason,
            createdAt: now,
          },
        })
        await tx.adminAuditLog.create({
          data: {
            actorAdminId: actorId,
            action: late ? 'RENEWAL_RECONCILED' : 'RENEWAL_FULFILLED',
            entityType: 'Order',
            entityId: id,
            reason,
            requestId,
            beforeJson,
            afterJson,
            createdAt: now,
          },
        })
        return {
          order: adminOrderDto(saved, now),
          ...(sub ? { subscription: fulfilledSubscriptionDto(sub) } : {}),
        }
      },
    )
  }
}
