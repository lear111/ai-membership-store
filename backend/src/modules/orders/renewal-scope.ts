import { Prisma } from '../../generated/prisma/client.ts'

export const customerRenewalWhere = {
  source: 'USER',
  kind: 'RENEWAL',
  hidden: false,
  renewalDeadlineAt: { not: null },
} as const satisfies Prisma.OrderWhereInput

export const ordinaryOrderKinds = Prisma.sql`source IN ('USER','ADMIN') AND kind IN ('INITIAL','ONE_TIME')`
export const customerRenewalSql = Prisma.sql`source = 'USER' AND kind = 'RENEWAL' AND renewalDeadlineAt IS NOT NULL`
export const payableOrderScope = Prisma.sql`((${ordinaryOrderKinds}) OR (${customerRenewalSql}))`
export const withinPaymentDeadline = Prisma.sql`COALESCE(renewalDeadlineAt, DATE_ADD(createdAt, INTERVAL 24 HOUR)) > UTC_TIMESTAMP(3)`

export const paymentLifecycleScope = {
  hidden: false,
  OR: [
    {
      source: { in: ['USER', 'ADMIN'] },
      kind: { in: ['INITIAL', 'ONE_TIME'] },
    },
    customerRenewalWhere,
  ],
} satisfies Prisma.OrderWhereInput
