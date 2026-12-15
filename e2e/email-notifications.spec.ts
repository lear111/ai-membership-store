import { randomUUID } from 'node:crypto'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { createDatabase } from '../backend/src/db/client.ts'
import {
  COOKIE_NAME,
  newToken,
  tokenHash,
} from '../backend/src/modules/auth/security.ts'
import { renewalFixture } from '../backend/test/integration/renewal-fixture.ts'
import { integrationEnvironment } from '../backend/test/integration/support.ts'
import { businessInput } from '../frontend/src/stores/business-time.ts'

const env = integrationEnvironment()
const db = createDatabase(env.DATABASE_URL)
test.afterAll(() => db.$disconnect())

async function signIn(context: BrowserContext, id: string) {
  const token = newToken()
  await db.session.create({
    data: {
      userId: id,
      tokenHash: tokenHash(token),
      expiresAt: new Date(Date.now() + 3600000),
    },
  })
  await context.addCookies([
    { name: COOKIE_NAME, value: token, url: env.APP_BASE_URL, httpOnly: true },
  ])
}

async function login(
  page: Page,
  email: string,
  password = 'IsolatedNonLoginFixture2357!',
) {
  await page.getByRole('textbox', { name: '登录邮箱' }).fill(email)
  await page.getByLabel('密码', { exact: true }).fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
}

test('emailed subscription link returns to the owner after login and creates no order', async ({
  page,
}) => {
  const f = await renewalFixture(db)
  const deepLink = '/subscriptions?subscriptionId=' + f.subscription.id
  await page.goto(deepLink)
  await expect(page.getByRole('heading', { name: '客户登录' })).toBeVisible()
  expect(new URL(page.url()).searchParams.get('redirect')).toBe(deepLink)
  await login(page, f.buyer.loginEmail!)
  await expect(page).toHaveURL(new URL(deepLink, env.APP_BASE_URL).href)
  const details = page.getByRole('dialog', { name: '订阅详情' })
  await expect(details).toContainText(f.product.name)
  await page.reload()
  await expect(details).toContainText(f.product.name)
  expect(
    await db.order.count({ where: { subscriptionId: f.subscription.id } }),
  ).toBe(0)
})

test('opening another customer’s email link reveals no subscription data', async ({
  page,
  context,
}) => {
  const f = await renewalFixture(db)
  const other = await renewalFixture(db)
  await signIn(context, other.buyer.id)
  await page.goto('/subscriptions?subscriptionId=' + f.subscription.id)
  const details = page.getByRole('dialog', { name: '订阅详情' })
  await expect(details).toContainText('订阅不存在')
  expect(
    await db.order.count({ where: { subscriptionId: f.subscription.id } }),
  ).toBe(0)
})

test('direct renewal prefill is read-only and an edited date is saved', async ({
  page,
  context,
}) => {
  const f = await renewalFixture(db, new Date('2031-02-28T08:00:00.000Z'))
  await db.user.update({
    where: { id: f.buyer.id },
    data: { username: '月末锚点验收' },
  })
  await db.subscription.update({
    where: { id: f.subscription.id },
    data: {
      billingAnchorAt: new Date('2031-01-31T08:00:00.000Z'),
      servicePeriodCountSnapshot: 1,
    },
  })
  const admin = await db.user.findFirstOrThrow({
    where: { role: 'ADMIN', status: 'ACTIVE' },
  })
  await signIn(context, admin.id)
  await page.goto('/admin/subscriptions')
  const row = page.getByRole('row').filter({ hasText: '月末锚点验收' })
  const renew = row.getByRole('button', { name: '直接续订' })
  await renew.click()
  const form = page.getByRole('dialog', { name: '直接续订' })
  const dateInput = form.getByLabel('订阅到期时间', { exact: true })
  const settings = await db.appSettings.findUniqueOrThrow({ where: { id: 1 } })
  await expect(dateInput).toHaveValue(
    businessInput('2031-03-31T08:00:00.000Z', settings.timezone),
  )
  await expect(
    form.getByText('系统已按订阅账期预填建议到期时间，可修改，确认后保存。'),
  ).toBeVisible()
  await form.getByRole('button', { name: 'Close this dialog' }).click()
  expect(
    (
      await db.subscription.findUniqueOrThrow({
        where: { id: f.subscription.id },
      })
    ).expiresAt,
  ).toEqual(f.subscription.expiresAt)
  await renew.click()
  const expected = '2031-03-25T08:00:00.000Z'
  await dateInput.fill(businessInput(expected, settings.timezone))
  await form
    .getByLabel('订阅操作原因', { exact: true })
    .fill('按实际供应日期确认')
  await form.getByRole('button', { name: '确认直接续订' }).click()
  await expect
    .poll(async () =>
      (
        await db.subscription.findUniqueOrThrow({
          where: { id: f.subscription.id },
        })
      ).expiresAt.toISOString(),
    )
    .toBe(expected)
  expect(
    await db.order.count({ where: { subscriptionId: f.subscription.id } }),
  ).toBe(0)
  await expect(form).not.toBeVisible()
  await db.subscription.update({
    where: { id: f.subscription.id },
    data: { billingAnchorAt: null },
  })
  await renew.click()
  await expect(dateInput).toHaveValue('')
  await expect(
    form.getByText('请手动填写新的到期时间，确认后保存。'),
  ).toBeVisible()
})

const adminSubscriptionLink = (id: string) =>
  '/admin/subscriptions?subscriptionId=' + id

test('admin email link survives login and refresh, and opens a record outside page one', async ({
  page,
}) => {
  const { buyer, subscription } = await renewalFixture(db)
  await db.user.update({
    where: { id: buyer.id },
    data: { adminLabel: '隔离验收内部备注' },
  })
  const expected = await db.subscription.update({
    where: { id: subscription.id },
    data: {
      createdAt: new Date('2024-01-01T00:00:00Z'),
      productNameSnapshot: '同名订阅验收目标',
    },
  })
  await db.subscription.createMany({
    data: Array.from({ length: 21 }, () => ({
      ...subscription,
      id: randomUUID(),
      productNameSnapshot: expected.productNameSnapshot,
      expiresAt: new Date(+subscription.expiresAt + 86400000),
      formSchemaSnapshot: { fields: [] },
      formData: {},
    })),
  })
  const link = adminSubscriptionLink(subscription.id)
  await page.goto(link)
  await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible()
  expect(new URL(page.url()).searchParams.get('redirect')).toBe(link)
  const detailPath = '/api/v1/admin/subscriptions/' + subscription.id
  const detailResponse = page.waitForResponse(
    (r) => new URL(r.url()).pathname === detailPath && r.ok(),
  )
  const firstPageResponse = page.waitForResponse((r) => {
    const url = new URL(r.url())
    return (
      url.pathname === '/api/v1/admin/subscriptions' &&
      url.searchParams.get('page') === '1' &&
      r.ok()
    )
  })
  await login(page, env.ADMIN_EMAIL, env.ADMIN_PASSWORD)
  await expect(page).toHaveURL(new URL(link, env.APP_BASE_URL).href)
  expect((await (await detailResponse).json()).subscription.id).toBe(
    subscription.id,
  )
  const list = (await (await firstPageResponse).json()) as {
    items: { id: string }[]
    total: number
  }
  expect(list.items).toHaveLength(20)
  expect(list.total).toBeGreaterThan(20)
  expect(list.items.map(({ id }) => id)).not.toContain(subscription.id)
  const detail = page.getByRole('dialog', { name: '订阅详情' })
  await expect(detail).toContainText(expected.productNameSnapshot)
  await expect(detail).toContainText('隔离验收内部备注')
  await page.reload()
  await expect(detail).toContainText(expected.productNameSnapshot)
  await detail.getByRole('button', { name: 'Close this dialog' }).click()
  await expect(page).toHaveURL(
    new URL('/admin/subscriptions', env.APP_BASE_URL).href,
  )
  await expect(detail).not.toBeVisible()
  expect(
    await db.subscription.findUnique({ where: { id: subscription.id } }),
  ).toEqual(expected)
  expect(
    await db.order.count({ where: { subscriptionId: subscription.id } }),
  ).toBe(0)
  expect(
    await db.subscriptionEvent.count({
      where: { subscriptionId: subscription.id },
    }),
  ).toBe(0)
})

test('authenticated admin sees the subscription list for missing or invalid email targets', async ({
  page,
  context,
}) => {
  const { buyer, subscription } = await renewalFixture(db)
  const admin = await db.user.findFirstOrThrow({
    where: { role: 'ADMIN', status: 'ACTIVE' },
  })
  await signIn(context, admin.id)
  await page.goto(adminSubscriptionLink(subscription.id))
  const detail = page.getByRole('dialog', { name: '订阅详情' })
  await expect(detail).toContainText(subscription.productNameSnapshot)
  await page.goto(adminSubscriptionLink(randomUUID()))
  await expect(
    page.getByRole('alert').filter({ hasText: '订阅不存在' }),
  ).toBeVisible()
  await expect(page.getByRole('heading', { name: '订阅管理' })).toBeVisible()
  await expect(detail).not.toBeVisible()
  for (const query of [
    'not-a-uuid',
    '',
    subscription.id + '&subscriptionId=' + buyer.id,
  ]) {
    await page.goto(adminSubscriptionLink(query))
    await expect(
      page.getByRole('alert').filter({ hasText: '订阅链接无效' }),
    ).toBeVisible()
    await expect(page.getByRole('heading', { name: '订阅管理' })).toBeVisible()
    await expect(detail).not.toBeVisible()
  }
})

test('customer cannot use the admin email link or read their private label', async ({
  page,
  context,
}) => {
  const { buyer, subscription } = await renewalFixture(db)
  const label = '管理员后台专用备注'
  await db.user.update({ where: { id: buyer.id }, data: { adminLabel: label } })
  await signIn(context, buyer.id)
  await page.goto(adminSubscriptionLink(subscription.id))
  await expect(page).toHaveURL(new URL('/profile', env.APP_BASE_URL).href)
  await expect(page.getByText(label)).toHaveCount(0)
  const forbidden = await page.request.get(
    '/api/v1/admin/subscriptions/' + subscription.id,
  )
  expect(forbidden.status()).toBe(403)
  expect(await forbidden.text()).not.toContain(label)
  expect((await page.request.get('/api/v1/admin/notifications')).status()).toBe(
    403,
  )
  const owned = await page.request.get(
    '/api/v1/customer/subscriptions/' + subscription.id,
  )
  expect(owned.ok()).toBe(true)
  expect(await owned.text()).not.toContain(label)
})

test('administrators can search the read-only email history and follow its order and subscription links', async ({
  page,
  context,
}) => {
  const f = await renewalFixture(db)
  const admin = await db.user.findFirstOrThrow({
    where: { role: 'ADMIN', status: 'ACTIVE' },
  })
  await signIn(context, admin.id)
  const order = await db.order.create({
    data: f.orderData({ paymentStatus: 'PENDING_VERIFICATION' }),
  })
  const job = {
    kind: 'ADMIN_SUBSCRIPTION_EXPIRY_URGENT' as const,
    recipientId: admin.id,
    referenceId: f.subscription.id,
    relatedOrderId: order.id,
    attempts: 1,
  }
  await db.emailNotification.createMany({
    data: [
      {
        ...job,
        status: 'ACCEPTED',
        acceptedAt: new Date(),
        providerMessageId: 'private-details',
      },
      {
        ...job,
        cycle: 'previous',
        status: 'SKIPPED',
        lastError: 'CYCLE_ENDED',
      },
    ],
  })
  await page.goto('/admin/notifications')
  await expect(page.getByRole('heading', { name: '邮件记录' })).toBeVisible()
  await expect(page.getByText(/已受理表示邮件服务商已接收请求/)).toBeVisible()
  const search = page.getByRole('textbox', { name: '关联订单号' })
  await search.fill(order.orderNo)
  await page.getByRole('button', { name: '查询' }).click()
  const rows = page.getByRole('row').filter({ hasText: order.orderNo })
  await expect(rows).toHaveCount(2)
  await expect(rows.filter({ hasText: '已跳过' })).toContainText('本期已结束')
  const accepted = rows.filter({ hasText: '已受理' })
  await expect(accepted).toContainText('6 小时紧急提醒')
  await expect(accepted.getByRole('link', { name: /续费单/ })).toHaveAttribute(
    'href',
    '/admin/orders?orderId=' + order.id,
  )
  await expect(accepted.getByRole('link', { name: /订阅/ })).toHaveAttribute(
    'href',
    adminSubscriptionLink(f.subscription.id),
  )
  await expect(page.getByText('private-details')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /重发/ })).toHaveCount(0)
  await search.fill(randomUUID())
  await page.getByRole('button', { name: '查询' }).click()
  await expect(page.getByText('暂无符合条件的邮件记录')).toBeVisible()
})
