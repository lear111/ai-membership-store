import assert from 'node:assert/strict'
import { test } from 'node:test'
import { notificationQuery } from '../src/modules/notifications/records.ts'
import { needsUrgentReminder } from '../src/modules/notifications/service.ts'

test('the urgent window includes exactly six hours but never the deadline or an unpaid order', () => {
  const now = new Date('2026-12-14T12:00:00Z')
  const sixHours = 6 * 3600000
  const at = (ms: number) => new Date(+now + ms)
  for (const payment of [
    'PENDING_VERIFICATION',
    'PAID',
    'NOT_REQUIRED',
  ] as const) {
    for (const remaining of [1, sixHours])
      assert(needsUrgentReminder(at(remaining), now, payment))
    for (const remaining of [-1, 0, sixHours + 1])
      assert(!needsUrgentReminder(at(remaining), now, payment))
  }
  for (const payment of [
    undefined,
    'UNPAID',
    'REFUND_PENDING',
    'REFUNDED',
  ] as const)
    assert(!needsUrgentReminder(at(1), now, payment))
})

test('the read-only notification query limits pagination, kinds, states and filters', () => {
  assert.deepEqual(notificationQuery.parse({}), { page: 1, pageSize: 20 })
  const kind = 'ADMIN_SUBSCRIPTION_EXPIRY_URGENT'
  const status = 'UNKNOWN'
  assert.equal(
    notificationQuery.parse({ orderNo: '123 456 789' }).orderNo,
    '123456789',
  )
  assert.deepEqual(
    notificationQuery.parse({
      kind,
      status,
      page: '2',
      pageSize: '50',
      orderNo: ' a123 ',
    }),
    { kind, status, page: 2, pageSize: 50, orderNo: 'a123' },
  )
  for (const invalid of [
    { kind: 'NEW_KIND' },
    { status: 'DELIVERED' },
    { page: '0' },
    { pageSize: '101' },
    { page: '2.5' },
    { orderNo: ' ' },
    { recipientId: 'any' },
    { resend: '1' },
  ])
    assert(!notificationQuery.safeParse(invalid).success)
})
