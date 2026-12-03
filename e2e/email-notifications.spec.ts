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

async function login(page: Page, email: string) {
  await page.getByRole('textbox', { name: '登录邮箱' }).fill(email)
  await page
    .getByLabel('密码', { exact: true })
    .fill('IsolatedNonLoginFixture2357!')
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
