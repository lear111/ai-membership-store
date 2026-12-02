import type { PrismaClient } from '../../generated/prisma/client.ts'
import { transaction } from '../../db/transaction.ts'
import type { SweepObserver } from '../../http/operational-status.ts'
import { startExpiryScheduler } from '../subscriptions/scheduler.ts'
import {
  cancelLockedOrder,
  cancellationSelect,
  timeoutOrderWhere,
} from './cancel.ts'

export type TimeoutResult = {
  scanned: number
  cancelled: number
  failed: number
}
export function orderTimeoutService(database: PrismaClient) {
  return async (): Promise<TimeoutResult> => {
    const candidates = await database.$queryRaw<{ id: string }[]>`
      SELECT id FROM \`Order\`
      WHERE ${timeoutOrderWhere}
      ORDER BY createdAt ASC, id ASC LIMIT 100
    `
    const result = { scanned: candidates.length, cancelled: 0, failed: 0 }
    for (const { id } of candidates) {
      try {
        const cancelled = await transaction(database, async (tx) => {
          const locked = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM \`Order\` WHERE id = ${id}
              AND ${timeoutOrderWhere}
            FOR UPDATE SKIP LOCKED
          `
          if (locked.length === 0) return false
          const order = await tx.order.findUniqueOrThrow({
            where: { id },
            select: cancellationSelect,
          })
          await cancelLockedOrder(tx, order, {
            type: 'SYSTEM',
            id: null,
            reason: 'PAYMENT_TIMEOUT',
          })
          return true
        })
        if (cancelled) result.cancelled++
      } catch {
        // No private record values/driver errors in logs. One row cannot poison
        // the rest of the batch; a later minute retries its entire transaction.
        result.failed++
      }
    }
    return result
  }
}

export function startOrderTimeoutScheduler(
  sweep: () => Promise<TimeoutResult>,
  onError: () => void,
  observe?: SweepObserver,
) {
  return startExpiryScheduler(
    async () => {
      const result = await sweep()
      if (result.failed > 0) throw new Error('Order sweep had failures')
      return result.scanned
    },
    onError,
    observe,
    false,
  )
}
