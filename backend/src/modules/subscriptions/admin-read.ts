import { z } from 'zod'
import type {
  Prisma,
  PaymentStatus,
  Subscription,
} from '../../generated/prisma/client.ts'
import { adminUserSelect } from '../users/service.ts'
import type { listSubscriptions } from './schemas.ts'

const hour = 3600000
type Query = z.output<typeof listSubscriptions>

export function subscriptionFilter(input: Query, now: Date) {
  const windows = {
    NEXT_24H: 24,
    NEXT_48H: 48,
    UPCOMING: 168,
    ALL: 0,
    EXPIRED: 0,
  }
  const hours = windows[input.expiry]
  const where: Prisma.SubscriptionWhereInput = {
    userId: input.userId,
    productId: input.productId,
    sourceType: input.sourceType,
    status: input.status,
    expiresAt: { gte: input.from, lte: input.to },
    // 与手动状态和日期范围取交集，防止提前终止或尚未被扫描的过期记录混入。
    AND: hours
      ? {
          status: 'ACTIVE',
          expiresAt: { gt: now, lte: new Date(+now + hours * hour) },
        }
      : input.expiry === 'EXPIRED'
        ? { expiresAt: { lte: now } }
        : undefined,
    OR: input.search
      ? [
          { adminAlias: { contains: input.search } },
          { productNameSnapshot: { contains: input.search } },
          {
            user: {
              OR: [
                { username: { contains: input.search } },
                { adminLabel: { contains: input.search } },
                { loginEmail: { contains: input.search } },
              ],
            },
          },
        ]
      : undefined,
  }
  const orderBy: Prisma.SubscriptionOrderByWithRelationInput[] = [
    hours ? { expiresAt: 'asc' } : { createdAt: 'desc' },
    { id: 'asc' },
  ]
  return { where, orderBy }
}

// 与 notifications/service.ts 的 currentRenewal 一致，批量读取时由关联限定订阅。
// 历史无冻结截止的未核款单仍沿用 24 小时，已核款单或零元单不按 24 小时失效。
export function currentRenewalWhere(now: Date) {
  return {
    source: 'USER',
    kind: 'RENEWAL',
    hidden: false,
    cancelledAt: null,
    fulfilledAt: null,
    OR: [
      { renewalDeadlineAt: { gt: now } },
      {
        renewalDeadlineAt: null,
        OR: [
          { paymentStatus: { in: ['PAID', 'NOT_REQUIRED'] } },
          { createdAt: { gt: new Date(+now - 24 * hour) } },
        ],
      },
    ],
    AND: {
      OR: [
        {
          fulfillmentStatus: 'NOT_STARTED',
          paymentStatus: { in: ['UNPAID', 'PENDING_VERIFICATION'] },
        },
        {
          fulfillmentStatus: 'PROCESSING',
          paymentStatus: { in: ['PAID', 'NOT_REQUIRED'] },
        },
      ],
    },
  } satisfies Prisma.OrderWhereInput
}

export function adminRelations(now: Date) {
  return {
    user: { select: adminUserSelect },
    product: { select: { id: true, archivedAt: true } },
    sourceOrder: {
      select: { id: true, orderNo: true, hidden: true, userId: true },
    },
    renewalOrders: {
      where: currentRenewalWhere(now),
      select: {
        id: true,
        orderNo: true,
        paymentStatus: true,
        fulfillmentStatus: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    },
  } satisfies Prisma.SubscriptionInclude
}

type AdminRow = Prisma.SubscriptionGetPayload<{
  include: ReturnType<typeof adminRelations>
}>
type Period = Pick<
  Subscription,
  | 'billingRevision'
  | 'expiresAt'
  | 'currentPeriodStartAt'
  | 'currentPeriodEndAt'
>

// 与通知任务的 cycle 相同，提前续费后，原账期结束才切换到下一期。
export function reminderCycle(sub: Period, now: Date) {
  const start =
    sub.currentPeriodEndAt &&
    sub.currentPeriodEndAt <= now &&
    sub.currentPeriodEndAt < sub.expiresAt
      ? sub.currentPeriodEndAt
      : sub.currentPeriodStartAt
  return (
    (sub.billingRevision ?? 0) + ':' + (start ?? sub.expiresAt).toISOString()
  )
}

const email = z.email()
export function reminderBlock(
  sub: Pick<
    AdminRow,
    | 'status'
    | 'expiresAt'
    | 'currentPeriodStartAt'
    | 'currentPeriodEndAt'
    | 'earlyRenewalUsed'
    | 'earlyRenewedPeriodStartAt'
  > & {
    user: Pick<
      AdminRow['user'],
      'role' | 'status' | 'notificationEmail' | 'loginEmail'
    >
  },
  paymentStatus: PaymentStatus | undefined,
  now: Date,
  enabled: boolean,
) {
  if (sub.status !== 'ACTIVE' || sub.expiresAt <= now) return 'INACTIVE'
  if (sub.user.role !== 'CUSTOMER') return 'NOT_CUSTOMER'
  if (sub.user.status === 'PENDING_ACTIVATION') return 'NOT_ACTIVATED'
  if (sub.user.status === 'DISABLED') return 'ACCOUNT_DISABLED'
  if (
    !email.safeParse(sub.user.notificationEmail?.trim() || sub.user.loginEmail)
      .success
  )
    return 'NO_EMAIL'
  if (
    sub.earlyRenewalUsed &&
    sub.earlyRenewedPeriodStartAt &&
    sub.currentPeriodStartAt &&
    +sub.earlyRenewedPeriodStartAt === +sub.currentPeriodStartAt &&
    sub.currentPeriodEndAt &&
    now < sub.currentPeriodEndAt
  )
    return 'RENEWED'
  if (+sub.expiresAt > +now + 48 * hour) return 'OUTSIDE_WINDOW'
  if (paymentStatus === 'PENDING_VERIFICATION') return 'VERIFYING'
  if (paymentStatus === 'PAID' || paymentStatus === 'NOT_REQUIRED')
    return 'PROCESSING'
  return enabled ? null : 'NOTIFICATIONS_DISABLED'
}

export async function adminSubscriptions(
  tx: Prisma.TransactionClient,
  rows: AdminRow[],
  now: Date,
  remindersEnabled: boolean,
) {
  if (!rows.length) return []
  // 按唯一键精确匹配整页，只取客户本人本期任务，避免取到历史账期或管理员邮件。
  const jobs = await tx.emailNotification.findMany({
    where: {
      kind: 'CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER',
      OR: rows.map((sub) => ({
        referenceId: sub.id,
        cycle: reminderCycle(sub, now),
        recipientId: sub.userId,
      })),
    },
    select: { referenceId: true, status: true, acceptedAt: true },
  })
  const byId = new Map(jobs.map((job) => [job.referenceId, job]))
  return rows.map(({ sourceOrder, renewalOrders, ...sub }) => {
    const renewalOrder = renewalOrders[0] ?? null
    const job = byId.get(sub.id)
    return {
      ...sub,
      remainingSeconds:
        sub.status === 'ACTIVE'
          ? Math.max(0, Math.ceil((+sub.expiresAt - +now) / 1000))
          : 0,
      sourceOrder:
        sourceOrder && !sourceOrder.hidden && sourceOrder.userId === sub.userId
          ? { id: sourceOrder.id, orderNo: sourceOrder.orderNo }
          : null,
      renewalOrder,
      customerReminder: {
        status: job?.status ?? null,
        acceptedAt: job?.acceptedAt ?? null,
        blockedBy:
          !job || job.status === 'PENDING'
            ? reminderBlock(
                sub,
                renewalOrder?.paymentStatus,
                now,
                remindersEnabled,
              )
            : null,
      },
    }
  })
}
