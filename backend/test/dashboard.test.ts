import { test } from 'node:test'
import assert from 'node:assert/strict'
import { receiptPeriods } from '../src/modules/orders/dashboard.ts'
import { currentFulfillment } from '../src/modules/orders/dto.ts'
import {
  listAdminOrders,
  listCustomerOrders,
} from '../src/modules/orders/schemas.ts'

test('dashboard counts receipts by the local calendar at month rollover and DST', () => {
  const rollover = new Date('2026-03-31T16:00:00Z')
  assert.deepEqual(receiptPeriods(rollover, 'Asia/Shanghai'), {
    today: rollover,
    month: rollover,
  })
  assert.deepEqual(
    receiptPeriods(new Date('2026-03-08T19:00:00Z'), 'America/New_York'),
    {
      today: new Date('2026-03-08T05:00:00Z'),
      month: new Date('2026-03-01T05:00:00Z'),
    },
  )
  assert.deepEqual(
    receiptPeriods(new Date('2026-03-09T19:00:00Z'), 'America/New_York'),
    {
      today: new Date('2026-03-09T04:00:00Z'),
      month: new Date('2026-03-01T05:00:00Z'),
    },
  )
})

test('only admins can filter the three dashboard order queues', () => {
  for (const queue of [
    'PENDING_VERIFICATION',
    'PROCESSING',
    'REFUND_PENDING',
  ]) {
    assert.equal(listAdminOrders.parse({ queue }).queue, queue)
    assert.equal(listCustomerOrders.safeParse({ queue }).success, false)
  }
  for (const queue of ['ALL', 'PROCESSING,REFUND_PENDING', ['PROCESSING']])
    assert.equal(listAdminOrders.safeParse({ queue }).success, false)
})

test('recent orders share the detail cutoff and preserve closed renewals', () => {
  const deadline = new Date('2026-03-31T16:00:00Z')
  const renewal = {
    renewalDeadlineAt: deadline,
    fulfillmentStatus: 'PROCESSING' as const,
  }
  assert.equal(
    currentFulfillment(renewal, new Date(+deadline - 1)),
    'PROCESSING',
  )
  assert.equal(currentFulfillment(renewal, deadline), 'EXPIRED')
  for (const fulfillmentStatus of ['CANCELLED', 'COMPLETED'] as const)
    assert.equal(
      currentFulfillment({ ...renewal, fulfillmentStatus }, deadline),
      fulfillmentStatus,
    )
  assert.equal(
    currentFulfillment({ ...renewal, renewalDeadlineAt: null }, deadline),
    'PROCESSING',
  )
})
