import { randomUUID } from 'node:crypto'
import { expect, test, type BrowserContext } from '@playwright/test'
import { createDatabase } from '../backend/src/db/client.ts'
import {
  COOKIE_NAME,
  newToken,
  tokenHash,
} from '../backend/src/modules/auth/security.ts'
import { integrationEnvironment } from '../backend/test/integration/support.ts'
import { renewalFixture } from '../backend/test/integration/renewal-fixture.ts'

const env = integrationEnvironment()
const db = createDatabase(env.DATABASE_URL)
test.afterAll(() => db.$disconnect())

async function signIn(context: BrowserContext, userId: string) {
  const token = newToken()
  await db.session.create({
    data: {
      userId,
      tokenHash: tokenHash(token),
      expiresAt: new Date(Date.now() + 3600000),
    },
  })
  await context.addCookies([
    { name: COOKIE_NAME, value: token, url: env.APP_BASE_URL, httpOnly: true },
  ])
}

test('active expiry links, admin follow-up during a renewal and linked order navigation', async ({
  page,
  context,
}) => {
  test.setTimeout(120000)
  const user = await db.user.findFirstOrThrow({
    where: { role: 'ADMIN', status: 'ACTIVE' },
  })
  await signIn(context, user.id)
  const [clock] = await db.$queryRaw<
    { now: Date }[]
  >`SELECT UTC_TIMESTAMP(3) AS now`
  const f = await renewalFixture(db, new Date(+clock.now + 30 * 3600000))
  const id = f.subscription.id
  const initial = await db.order.create({
    data: f.orderData({
      kind: 'INITIAL',
      subscriptionId: null,
      renewalDeadlineAt: null,
    }),
  })
  await db.subscription.update({
    where: { id },
    data: {
      sourceType: 'ORDER',
      sourceOrderId: initial.id,
      note: '原来的内部备注',
    },
  })
  const renewal = await db.order.create({
    data: f.orderData({ paymentStatus: 'PENDING_VERIFICATION' }),
  })
  await db.emailNotification.create({
    data: {
      kind: 'CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER',
      referenceId: id,
      cycle: '1:' + f.subscription.currentPeriodStartAt!.toISOString(),
      recipientId: f.buyer.id,
      status: 'ACCEPTED',
      acceptedAt: clock.now,
    },
  })
  const alias = '工作账号-' + randomUUID()
  const path = '/admin/subscriptions?expiry=NEXT_48H&status=ACTIVE'
  const firstPage = page.waitForResponse((r) => {
    const url = new URL(r.url())
    return (
      url.pathname === '/api/v1/admin/subscriptions' &&
      url.searchParams.get('expiry') === 'NEXT_48H' &&
      url.searchParams.get('status') === 'ACTIVE'
    )
  })
  await page.goto(path + '&subscriptionId=' + id)
  expect((await firstPage).status()).toBe(200)
  const detail = page.getByRole('dialog', { name: '订阅详情' })
  await expect(detail).toContainText('原来的内部备注')
  await expect(detail).toContainText('待核款')
  await expect(detail).toContainText('已提交发送（非送达）')
  await expect(
    detail.getByRole('link', { name: initial.orderNo }),
  ).toHaveAttribute('href', '/admin/orders?orderId=' + initial.id)
  await detail.getByRole('button', { name: '跟进', exact: true }).click()
  const form = page.getByRole('dialog', { name: '订阅跟进' })
  await expect(form.getByLabel('订阅续订价格')).toHaveCount(0)
  await form.getByRole('textbox', { name: '订阅别名' }).fill(alias)
  await form.getByText('有续费意向', { exact: true }).click()
  const saved = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname ===
      '/api/v1/admin/subscriptions/' + id + '/follow-up',
  )
  await form.getByRole('button', { name: '保存跟进' }).click()
  const response = await saved
  expect(response.status()).toBe(200)
  expect(response.request().headers()['idempotency-key']).toBeTruthy()
  await expect(page).toHaveURL(new URL(path, env.APP_BASE_URL).href)
  await expect(form).not.toBeVisible()
  await page.getByRole('textbox', { name: '搜索订阅' }).fill(alias)
  const search = page.waitForResponse(
    (r) => new URL(r.url()).searchParams.get('search') === alias,
  )
  await page.getByRole('button', { name: '查询', exact: true }).click()
  expect((await (await search).json()).total).toBe(1)
  const row = page.locator('[data-subscription-id="' + id + '"]')
  await expect(row).toContainText('有续费意向')
  await expect(row).toContainText(alias)
  await expect(row).toContainText('剩余')
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 1,
    ),
  ).toBe(true)
  for (const [label, expiry, found] of [
    ['24 小时内到期', 'NEXT_24H', false],
    ['7 天内到期', 'UPCOMING', true],
  ] as const) {
    // Element Plus places the selected label over its input. Click the visible control.
    await page
      .locator('.el-select__wrapper')
      .filter({ has: page.getByRole('combobox', { name: '到期筛选' }) })
      .click()
    await page.getByRole('option', { name: label, exact: true }).click()
    const filtered = page.waitForResponse(
      (r) => new URL(r.url()).searchParams.get('expiry') === expiry,
    )
    await page.getByRole('button', { name: '查询', exact: true }).click()
    expect((await (await filtered).json()).total).toBe(found ? 1 : 0)
    await expect(row).toHaveCount(found ? 1 : 0)
  }
  const link = row.getByRole('link', { name: renewal.orderNo })
  await expect(link).toHaveAttribute(
    'href',
    '/admin/orders?orderId=' + renewal.id,
  )
  await link.click()
  await expect(page).toHaveURL(
    new URL('/admin/orders?orderId=' + renewal.id, env.APP_BASE_URL).href,
  )
  expect(await db.order.findUnique({ where: { id: renewal.id } })).toEqual(
    renewal,
  )
  expect(
    (await db.subscription.findUniqueOrThrow({ where: { id } })).note,
  ).toBe('原来的内部备注')
})

test('customer subscription and unauthorized admin link never reveal the operator alias', async ({
  page,
  context,
}) => {
  const f = await renewalFixture(db)
  const alias = '仅管理员-' + randomUUID()
  await db.subscription.update({
    where: { id: f.subscription.id },
    data: { adminAlias: alias, followUpStatus: 'DECLINED' },
  })
  await signIn(context, f.buyer.id)
  await page.goto('/subscriptions?subscriptionId=' + f.subscription.id)
  await expect(page.getByRole('dialog', { name: '订阅详情' })).toContainText(
    f.product.name,
  )
  await expect(page.locator('body')).not.toContainText(alias)
  await expect(page.locator('body')).not.toContainText('客户不续费')
  await page.goto(
    '/admin/subscriptions?expiry=NEXT_48H&status=ACTIVE&subscriptionId=' +
      f.subscription.id,
  )
  await expect(page).toHaveURL(new URL('/profile', env.APP_BASE_URL).href)
  await expect(page.locator('body')).not.toContainText(alias)
})
