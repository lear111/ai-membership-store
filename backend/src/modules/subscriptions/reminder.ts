import type { Prisma, Subscription } from '../../generated/prisma/client.ts'

const hour = 3600000
export const reminderWindow = 48 * hour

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

type Period = Pick<
  Subscription,
  | 'billingRevision'
  | 'expiresAt'
  | 'currentPeriodStartAt'
  | 'currentPeriodEndAt'
>

// 扫描和后台展示必须使用相同的账期键。提前续费后，原账期结束才切换到下一期。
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
