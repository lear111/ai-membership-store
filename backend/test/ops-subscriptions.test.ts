import { reminderCycle } from '../src/modules/subscriptions/reminder.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  followUp,
  listSubscriptions,
} from '../src/modules/subscriptions/schemas.ts'
import {
  subscriptionFilter,
  reminderBlock,
} from '../src/modules/subscriptions/admin-read.ts'

const now = new Date('2026-08-02T21:30:00.125Z')
const hours = (count: number) => new Date(+now + count * 3600000)
test('active windows are cumulative and use the exact database instant, independent of local midnight', () => {
  for (const [expiry, duration] of [
    ['NEXT_24H', 24],
    ['NEXT_48H', 48],
    ['UPCOMING', 168],
  ] as const) {
    const input = listSubscriptions.parse({
      expiry,
      from: hours(-2).toISOString(),
      to: hours(10).toISOString(),
      status: 'ACTIVE',
    })
    const { where, orderBy } = subscriptionFilter(input, now)
    assert.deepEqual(where.AND, {
      status: 'ACTIVE',
      expiresAt: { gt: now, lte: hours(duration) },
    })
    assert.deepEqual(where.expiresAt, { gte: hours(-2), lte: hours(10) })
    assert.deepEqual(orderBy, [{ expiresAt: 'asc' }, { id: 'asc' }])
  }
  assert(!listSubscriptions.safeParse({ expiry: 'NEXT_72H' }).success)
})

test('follow-up has a private strict allowlist with version, no billing or order fields', () => {
  const valid = {
    version: 1,
    adminAlias: ' 工作账号 ',
    followUpStatus: 'INTERESTED',
  }
  assert.equal(followUp.parse(valid).adminAlias, '工作账号')
  for (const adminAlias of [null, '  ', '']) {
    assert.equal(followUp.parse({ version: 1, adminAlias }).adminAlias, null)
  }
  assert(
    followUp.safeParse({ version: 1, adminAlias: '别'.repeat(80) }).success,
  )
  for (const adminAlias of [
    '别'.repeat(81),
    '\nalias',
    'alias\t',
    '\0',
    '\u007f',
    '\u2028',
    '\u202e',
    '\u200b',
  ]) {
    assert(!followUp.safeParse({ ...valid, adminAlias }).success)
  }
  for (const patch of [
    { version: 1 },
    { adminAlias: 'alias' },
    { ...valid, version: 0 },
    { ...valid, followUpStatus: 'PAID' },
    { ...valid, expiresAt: hours(72) },
    { ...valid, renewalPriceFen: 0 },
    { ...valid, note: 'other' },
    { ...valid, orderId: 'other' },
  ])
    assert(!followUp.safeParse(patch).success)
})

const active = {
  user: {
    role: 'CUSTOMER',
    status: 'ACTIVE',
    notificationEmail: null,
    loginEmail: 'user@example.test',
  },
  status: 'ACTIVE',
  earlyRenewalUsed: false,
  earlyRenewedPeriodStartAt: null,
  currentPeriodStartAt: hours(-24),
  currentPeriodEndAt: hours(48),
  expiresAt: hours(48),
  billingRevision: 2,
} as const

test('reminder key follows early rollover, legacy fallback and manual billing revisions', () => {
  const renewed = {
    ...active,
    earlyRenewalUsed: true,
    earlyRenewedPeriodStartAt: hours(-24),
    expiresAt: hours(72),
  }
  assert.equal(reminderCycle(renewed, now), '2:' + hours(-24).toISOString())
  assert.equal(reminderBlock(renewed, undefined, hours(36), true), 'RENEWED')
  assert.equal(
    reminderCycle(renewed, hours(48)),
    '2:' + hours(48).toISOString(),
  )
  assert.equal(reminderBlock(renewed, undefined, hours(48), true), null)
  assert.equal(
    reminderCycle({ ...active, billingRevision: 3 }, now),
    '3:' + hours(-24).toISOString(),
  )
  assert.equal(
    reminderCycle(
      { ...active, billingRevision: null, currentPeriodStartAt: null },
      now,
    ),
    '0:' + hours(48).toISOString(),
  )
})

test('customer reminder eligibility matches the notification window, account, address and payment gates', () => {
  const user = active.user
  assert.equal(reminderBlock(active, undefined, now, true), null)
  assert.equal(reminderBlock(active, 'UNPAID', now, true), null)
  assert.equal(
    reminderBlock(active, 'PENDING_VERIFICATION', now, true),
    'VERIFYING',
  )
  for (const payment of ['PAID', 'NOT_REQUIRED'] as const)
    assert.equal(reminderBlock(active, payment, now, true), 'PROCESSING')
  assert.equal(
    reminderBlock(active, undefined, now, false),
    'NOTIFICATIONS_DISABLED',
  )
  assert.equal(
    reminderBlock(active, undefined, new Date(+now - 1), true),
    'OUTSIDE_WINDOW',
  )
  assert.equal(reminderBlock(active, undefined, hours(48), true), 'INACTIVE')
  const check = (u: Parameters<typeof reminderBlock>[0]['user']) =>
    reminderBlock({ ...active, user: u }, undefined, now, true)
  assert.equal(
    check({ ...user, status: 'PENDING_ACTIVATION', loginEmail: null }),
    'NOT_ACTIVATED',
  )
  assert.equal(check({ ...user, role: 'ADMIN' }), 'NOT_CUSTOMER')
  assert.equal(check({ ...user, status: 'DISABLED' }), 'ACCOUNT_DISABLED')
  assert.equal(check({ ...user, loginEmail: null }), 'NO_EMAIL')
  assert.equal(check({ ...user, notificationEmail: ' ' }), null)
  assert.equal(check({ ...user, notificationEmail: 'malformed' }), 'NO_EMAIL')
  assert.equal(
    check({
      ...user,
      loginEmail: null,
      notificationEmail: 'notice@example.test',
    }),
    null,
  )
})
