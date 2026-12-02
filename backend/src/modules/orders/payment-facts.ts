import type {
  Order,
  PaymentTransaction,
  Prisma,
} from '../../generated/prisma/client.ts'

type PaymentFact = Pick<
  PaymentTransaction,
  'kind' | 'status' | 'amountFen' | 'occurredAt' | 'confirmedAt'
>

// The caller locks the parent order first. Read all attempts under the same lock order.
export function lockedPaymentFacts(
  tx: Prisma.TransactionClient,
  orderId: string,
) {
  return tx.$queryRaw<PaymentFact[]>`
    SELECT kind, status, amountFen, occurredAt, confirmedAt
    FROM PaymentTransaction WHERE orderId = ${orderId} ORDER BY id FOR UPDATE
  `
}

export async function hasConfirmedFullPayment(
  tx: Prisma.TransactionClient,
  order: Pick<Order, 'amountFen' | 'paidAt' | 'paymentConfirmedAt'>,
  payments: PaymentFact[],
) {
  const [{ now }] = await tx.$queryRaw<
    { now: Date }[]
  >`SELECT UTC_TIMESTAMP(3) AS now`
  const receipts = payments.filter(
    (p) =>
      p.kind === 'PAYMENT' &&
      (p.status === 'CONFIRMED' || p.confirmedAt !== null),
  )
  const receipt = receipts[0]
  return (
    order.amountFen > 0 &&
    order.paidAt !== null &&
    order.paymentConfirmedAt !== null &&
    order.paidAt <= order.paymentConfirmedAt &&
    order.paymentConfirmedAt <= now &&
    receipts.length === 1 &&
    receipt?.status === 'CONFIRMED' &&
    receipt.amountFen === order.amountFen &&
    receipt.occurredAt.getTime() === order.paidAt.getTime() &&
    receipt.confirmedAt?.getTime() === order.paymentConfirmedAt.getTime() &&
    !payments.some((p) => p.kind === 'REFUND' || p.status === 'PENDING')
  )
}
