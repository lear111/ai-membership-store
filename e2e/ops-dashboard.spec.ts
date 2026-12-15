import { expect, test, type BrowserContext } from '@playwright/test'
import { createDatabase } from '../backend/src/db/client.ts'
import {
  COOKIE_NAME,
  newToken,
  tokenHash,
} from '../backend/src/modules/auth/security.ts'
import { renewalFixture } from '../backend/test/integration/renewal-fixture.ts'
import { integrationEnvironment } from '../backend/test/integration/support.ts'

const env = integrationEnvironment()
const db = createDatabase(env.DATABASE_URL)
const endpoint = '/api/v1/admin/dashboard'
test.afterAll(() => db.$disconnect())

async function signIn(context: BrowserContext, userId: string) {
  const token = newToken()
  await db.session.create({
    data: {
      userId,
      tokenHash: tokenHash(token),
      expiresAt: new Date(Date.now() + 3_600_000),
    },
  })
  await context.addCookies([
    {
      name: COOKIE_NAME,
      value: token,
      url: env.APP_BASE_URL,
      httpOnly: true,
      sameSite: 'Strict',
    },
  ])
}

test('admin overview enforces roles, shows live queues and opens a specific order', async ({
  page,
  context,
}) => {
  test.setTimeout(120000)
  const hour = 3_600_000
  const [{ now }] = await db.$queryRaw<
    { now: Date }[]
  >`SELECT UTC_TIMESTAMP(3) AS now`
  const admin = await db.user.findFirstOrThrow({ where: { role: 'ADMIN' } })
  const near = await renewalFixture(db, new Date(+now + hour))
  const tomorrow = await renewalFixture(db, new Date(+now + 36 * hour))
  const later = await renewalFixture(db, new Date(+now + 120 * hour))
  const past = await renewalFixture(db, new Date(+now - hour))
  expect((await page.request.get(endpoint)).status()).toBe(401)
  await signIn(context, near.buyer.id)
  expect((await page.request.get(endpoint)).status()).toBe(403)
  await context.clearCookies()
  await signIn(context, admin.id)
  expect((await page.request.get(endpoint + '?extra=true')).status()).toBe(400)
  const expired = await db.order.create({
    data: past.orderData({
      createdAt: new Date(+now - 2 * hour),
      paymentStatus: 'PENDING_VERIFICATION',
    }),
  })
  const paidAt = new Date(+now - 30_000)
  const refund = await db.order.create({
    data: later.orderData({
      createdAt: paidAt,
      paidAt,
      paymentConfirmedAt: paidAt,
      cancelledAt: now,
      paymentStatus: 'REFUND_PENDING',
      fulfillmentStatus: 'CANCELLED',
    }),
  })
  await db.paymentTransaction.create({
    data: {
      orderId: refund.id,
      kind: 'PAYMENT',
      status: 'CONFIRMED',
      channel: 'CASH',
      amountFen: refund.amountFen,
      occurredAt: paidAt,
      confirmedAt: paidAt,
      createdByAdminId: admin.id,
      confirmedByAdminId: admin.id,
    },
  })
  const free = await db.order.create({
    data: tomorrow.orderData({
      amountFen: 0,
      paymentStatus: 'NOT_REQUIRED',
      fulfillmentStatus: 'PROCESSING',
    }),
  })
  await db.user.update({
    where: { id: near.buyer.id },
    data: { adminLabel: '本月待续订客户' },
  })
  const claim = await db.order.create({
    data: near.orderData({
      paymentStatus: 'PENDING_VERIFICATION',
      internalNote: 'PRIVATE_DASHBOARD_SENTINEL',
    }),
  })
  const response = page.waitForResponse(
    (r) => new URL(r.url()).pathname === endpoint,
  )
  await page.goto('/admin')
  const dashboard = await response
  expect(dashboard.status()).toBe(200)
  expect(dashboard.headers()['cache-control']).toContain('no-store')
  const data = await dashboard.json()
  expect(data.recentOrders.length).toBeLessThanOrEqual(5)
  expect(data.recentOrders).toContainEqual(
    expect.objectContaining({ id: claim.id, customerName: '本月待续订客户' }),
  )
  expect(JSON.stringify(data)).not.toContain('PRIVATE_DASHBOARD_SENTINEL')
  expect(JSON.stringify(data)).not.toContain(near.buyer.loginEmail!)
  expect(data.totalOrders).toBe(
    await db.order.count({ where: { hidden: false } }),
  )
  const asOf = new Date(data.asOf)
  const date = new Intl.DateTimeFormat('sv-SE', {
    timeZone: data.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  const receipts = await db.paymentTransaction.findMany({
    where: {
      status: 'CONFIRMED',
      confirmedAt: { lte: asOf },
      order: { hidden: false },
    },
    select: { confirmedAt: true, kind: true, amountFen: true },
  })
  const net = (prefix: string) =>
    receipts.reduce((sum, receipt) => {
      if (
        !receipt.confirmedAt ||
        !date.format(receipt.confirmedAt).startsWith(prefix)
      )
        return sum
      return (
        sum +
        (receipt.kind === 'PAYMENT' ? receipt.amountFen : -receipt.amountFen)
      )
    }, 0)
  expect(data.todayFen).toBe(net(date.format(asOf)))
  expect(data.monthFen).toBe(net(date.format(asOf).slice(0, 7)))
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true)
  for (const [hours, key, expiry] of [
    [24, 'next24h', 'NEXT_24H'],
    [48, 'next48h', 'NEXT_48H'],
    [168, 'next7d', 'UPCOMING'],
  ] as const) {
    const total = await db.subscription.count({
      where: {
        status: 'ACTIVE',
        expiresAt: { gt: asOf, lte: new Date(+asOf + hours * hour) },
      },
    })
    expect(data[key]).toBe(total)
    await expect(
      page.locator(
        'a[href="/admin/subscriptions?expiry=' +
          expiry +
          '&status=ACTIVE"] strong',
      ),
    ).toHaveText(String(total))
  }
  for (const [key, queue, order] of [
    ['verification', 'PENDING_VERIFICATION', claim],
    ['fulfillment', 'PROCESSING', free],
    ['refunds', 'REFUND_PENDING', refund],
  ] as const) {
    const link = page.locator('a[href="/admin/orders?queue=' + queue + '"]')
    await expect(link.locator('strong')).toHaveText(String(data[key]))
    const filtered = await page.request.get(
      '/api/v1/admin/orders?queue=' + queue + '&orderNo=' + order.orderNo,
    )
    expect((await filtered.json()).total).toBe(1)
    await link.click()
    await expect(
      page.getByText('共 ' + data[key] + ' 笔订单', { exact: true }),
    ).toBeVisible()
    await page.goto('/admin')
  }
  const overdue = await page.request.get(
    '/api/v1/admin/orders?queue=PENDING_VERIFICATION&orderNo=' +
      expired.orderNo,
  )
  expect((await overdue.json()).total).toBe(0)
  const target = '/admin/orders?orderId=' + claim.id
  await page.locator('a[href="' + target + '"]').click()
  await expect(page).toHaveURL(target)
  const dialog = page.getByRole('dialog', { name: '订单详情' })
  await expect(dialog).toContainText(claim.orderNo)
  await dialog.getByRole('button', { name: 'Close this dialog' }).click()
  await expect(page).toHaveURL('/admin/orders')
  await page.goto(target + '&orderId=' + free.id)
  await expect(page.getByRole('alert')).toContainText('订单链接无效')
  await expect(dialog).not.toBeVisible()
})
