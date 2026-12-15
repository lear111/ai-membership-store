import { Temporal } from '@js-temporal/polyfill'
import type { z } from 'zod'
import type { Prisma, PrismaClient } from '../../generated/prisma/client.ts'
import { canonicalBillingTimezone } from './service-period.ts'
import { currentFulfillment } from './dto.ts'
import { paymentLifecycleScope } from './renewal-scope.ts'
import type { adminQueue } from './schemas.ts'

const hour = 3_600_000
const paid = {
  amountFen: { gt: 0 },
  paidAt: { not: null },
  paymentConfirmedAt: { not: null },
} satisfies Prisma.OrderWhereInput
const receipt = {
  kind: 'PAYMENT',
  status: 'CONFIRMED',
  confirmedAt: { not: null },
} satisfies Prisma.PaymentTransactionWhereInput

// 首页和订单中心共用待办条件。到期续费单另行核对，已取消的退款单不受付款截止时间限制。
export function queueWhere(
  queue: z.infer<typeof adminQueue>,
  now: Date,
): Prisma.OrderWhereInput {
  if (queue === 'REFUND_PENDING')
    return {
      ...paymentLifecycleScope,
      ...paid,
      paymentStatus: 'REFUND_PENDING',
      fulfillmentStatus: 'CANCELLED',
      cancelledAt: { not: null },
      fulfilledAt: null,
      transactions: {
        some: receipt,
        none: {
          kind: 'REFUND',
          OR: [{ status: 'CONFIRMED' }, { confirmedAt: { not: null } }],
        },
      },
    }
  const open = {
    ...paymentLifecycleScope,
    cancelledAt: null,
    fulfilledAt: null,
  }
  if (queue === 'PENDING_VERIFICATION')
    return {
      ...open,
      fulfillmentStatus: 'NOT_STARTED',
      paymentStatus: 'PENDING_VERIFICATION',
      amountFen: { gt: 0 },
      paidAt: null,
      paymentConfirmedAt: null,
      transactions: {
        none: {
          kind: 'PAYMENT',
          OR: [{ status: 'CONFIRMED' }, { confirmedAt: { not: null } }],
        },
      },
      AND: [
        {
          OR: [
            { renewalDeadlineAt: { gt: now } },
            {
              renewalDeadlineAt: null,
              createdAt: { gt: new Date(+now - 24 * hour) },
            },
          ],
        },
      ],
    }
  // 普通订单一旦收款，履约不受 24 小时付款期限限制。免付款单也需履约。
  return {
    ...open,
    fulfillmentStatus: 'PROCESSING',
    cancellationReason: null,
    AND: [
      { OR: [{ renewalDeadlineAt: null }, { renewalDeadlineAt: { gt: now } }] },
      {
        OR: [
          {
            ...paid,
            paymentStatus: 'PAID',
            transactions: {
              some: receipt,
              none: { OR: [{ kind: 'REFUND' }, { status: 'PENDING' }] },
            },
          },
          {
            paymentStatus: 'NOT_REQUIRED',
            amountFen: 0,
            paidAt: null,
            paymentConfirmedAt: null,
            transactions: { none: {} },
          },
        ],
      },
    ],
  }
}

export function receiptPeriods(now: Date, timezone: string) {
  const local =
    Temporal.Instant.fromEpochMilliseconds(+now).toZonedDateTimeISO(timezone)
  return {
    today: new Date(local.startOfDay().epochMilliseconds),
    month: new Date(local.with({ day: 1 }).startOfDay().epochMilliseconds),
  }
}

export async function dashboard(db: PrismaClient) {
  return db.$transaction(async (tx) => {
    const [{ now }] = await tx.$queryRaw<
      { now: Date }[]
    >`SELECT UTC_TIMESTAMP(3) AS now`
    const settings = await tx.appSettings.findUnique({
      where: { id: 1 },
      select: { timezone: true },
    })
    const timezone = canonicalBillingTimezone(
      settings?.timezone ?? 'Asia/Shanghai',
    )
    const periods = receiptPeriods(now, timezone)
    // 按核实时间统计收付款，退款在核实退款的当天扣减。只统计可见订单。
    async function netReceipts(start: Date) {
      const totals = await tx.paymentTransaction.groupBy({
        by: ['kind'],
        where: {
          status: 'CONFIRMED',
          confirmedAt: { gte: start, lte: now },
          order: { hidden: false },
        },
        _sum: { amountFen: true },
      })
      let net = 0
      for (const row of totals) {
        const amount = row._sum.amountFen ?? 0
        if (!Number.isSafeInteger(amount))
          throw new RangeError('Receipt total exceeds safe range')
        net += row.kind === 'PAYMENT' ? amount : -amount
      }
      return net
    }
    const upcoming = (hours: number) =>
      tx.subscription.count({
        where: {
          status: 'ACTIVE',
          expiresAt: { gt: now, lte: new Date(+now + hours * hour) },
        },
      })
    const recent = await tx.order.findMany({
      where: { hidden: false },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: 5,
      select: {
        id: true,
        orderNo: true,
        productNameSnapshot: true,
        amountFen: true,
        paymentStatus: true,
        fulfillmentStatus: true,
        renewalDeadlineAt: true,
        createdAt: true,
        user: {
          select: {
            id: true,
            adminLabel: true,
            username: true,
            loginEmail: true,
          },
        },
      },
    })
    return {
      asOf: now,
      timezone,
      todayFen: await netReceipts(periods.today),
      monthFen: await netReceipts(periods.month),
      totalOrders: await tx.order.count({ where: { hidden: false } }),
      activeSubscriptions: await tx.subscription.count({
        where: { status: 'ACTIVE', expiresAt: { gt: now } },
      }),
      expiredSubscriptions: await tx.subscription.count({
        where: { expiresAt: { lte: now } },
      }),
      next24h: await upcoming(24),
      next48h: await upcoming(48),
      next7d: await upcoming(168),
      verification: await tx.order.count({
        where: queueWhere('PENDING_VERIFICATION', now),
      }),
      fulfillment: await tx.order.count({
        where: queueWhere('PROCESSING', now),
      }),
      refunds: await tx.order.count({
        where: queueWhere('REFUND_PENDING', now),
      }),
      recentOrders: recent.map(({ user, ...o }) => ({
        id: o.id,
        orderNo: o.orderNo,
        productNameSnapshot: o.productNameSnapshot,
        amountFen: o.amountFen,
        createdAt: o.createdAt,
        paymentStatus: o.paymentStatus,
        fulfillmentStatus: currentFulfillment(o, now),
        customerName:
          user.adminLabel ||
          user.username ||
          user.loginEmail?.split('@')[0] ||
          '档案 ' + user.id.slice(0, 8),
      })),
    }
  })
}
