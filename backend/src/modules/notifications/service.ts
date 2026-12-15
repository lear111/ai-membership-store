import type {
  EmailNotification,
  Prisma,
  PrismaClient,
  PaymentStatus,
  Subscription,
} from '../../generated/prisma/client.ts'
import { z } from 'zod'
import { transaction } from '../../db/transaction.ts'
import { canonicalBillingTimezone } from '../orders/service-period.ts'
import type {
  NotificationMessage,
  SendNotification,
  SendResult,
} from './tencent-ses.ts'

const adminExpiry = 'ADMIN_SUBSCRIPTION_EXPIRY_REMINDER'
const adminUrgent = 'ADMIN_SUBSCRIPTION_EXPIRY_URGENT'
const customerExpiry = 'CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER'
const twoDays = 48 * 60 * 60 * 1000
const minute = 60_000
const hour = 60 * minute
const urgentWindow = 6 * hour
const activeAdmins = { role: 'ADMIN', status: 'ACTIVE' } as const
const addressSelect = { notificationEmail: true, loginEmail: true } as const
type Tx = Prisma.TransactionClient
type Address = { notificationEmail: string | null; loginEmail: string | null }
const email = z.email()
function address(user: Address) {
  const result = email.safeParse(
    user.notificationEmail?.trim() || user.loginEmail,
  )
  return result.success ? result.data : null
}
const nickname = (value: string | null) => value?.trim() || '未设置昵称'
const singleLine = (value?: string | null) =>
  value?.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, ' ').trim() ?? ''
export const adminCustomerSelect = {
  id: true,
  adminLabel: true,
  username: true,
  loginEmail: true,
} as const
export function administratorCustomer(
  user: Prisma.UserGetPayload<{ select: typeof adminCustomerSelect }>,
) {
  const name = singleLine(user.username)
  const registration = singleLine(user.loginEmail)
  return {
    customer_display_name:
      singleLine(user.adminLabel) ||
      name ||
      registration.split('@')[0] ||
      '档案 ' + user.id.slice(0, 8),
    customer_name: nickname(name),
    registration_email: registration || '—',
  }
}

const renewalStatus: Partial<Record<PaymentStatus, string>> = {
  UNPAID: '待付款',
  PENDING_VERIFICATION: '待核款',
  PAID: '待履约',
  NOT_REQUIRED: '待履约',
}

const databaseNow = async (db: Pick<Tx, '$queryRaw'>) =>
  (await db.$queryRaw<{ now: Date }[]>`SELECT UTC_TIMESTAMP(3) AS now`)[0].now

export async function enqueuePaymentClaim(
  tx: Tx,
  eventId: string,
  orderKind: 'INITIAL' | 'ONE_TIME' | 'RENEWAL',
) {
  const admins = await tx.user.findMany({
    where: activeAdmins,
    select: { id: true },
  })
  if (admins.length === 0) return
  await tx.emailNotification.createMany({
    data: admins.map(({ id }) => ({
      kind:
        orderKind === 'RENEWAL'
          ? 'ADMIN_RENEWAL_PAYMENT_CLAIMED'
          : 'ADMIN_ORDER_PAYMENT_CLAIMED',
      referenceId: eventId,
      recipientId: id,
    })),
  })
}

const subscriptionSelect = {
  id: true,
  userId: true,
  expiresAt: true,
  status: true,
  billingRevision: true,
  currentPeriodStartAt: true,
  currentPeriodEndAt: true,
  earlyRenewalUsed: true,
  earlyRenewedPeriodStartAt: true,
  productNameSnapshot: true,
  termSnapshot: true,
  renewalPriceFen: true,
  user: {
    select: { ...addressSelect, username: true, role: true, status: true },
  },
} as const
const adminSubscriptionSelect = {
  adminAlias: true,
  sourceType: true,
  sourceOrder: { select: { orderNo: true } },
  user: { select: adminCustomerSelect },
} as const

type ReminderSubscription = Prisma.SubscriptionGetPayload<{
  select: typeof subscriptionSelect
}>

function cycle(
  sub: Pick<
    Subscription,
    | 'expiresAt'
    | 'billingRevision'
    | 'currentPeriodStartAt'
    | 'currentPeriodEndAt'
  >,
  now: Date,
) {
  const start =
    sub.currentPeriodEndAt &&
    sub.currentPeriodEndAt <= now &&
    sub.currentPeriodEndAt < sub.expiresAt
      ? sub.currentPeriodEndAt
      : sub.currentPeriodStartAt
  return (
    (sub.billingRevision ?? 0) + ':' + (start ?? sub.expiresAt).toISOString()
  )
}

function due(sub: ReminderSubscription, now: Date) {
  return (
    sub.status === 'ACTIVE' &&
    sub.expiresAt > now &&
    +sub.expiresAt <= +now + twoDays &&
    !(
      sub.earlyRenewalUsed &&
      sub.earlyRenewedPeriodStartAt &&
      sub.currentPeriodEndAt &&
      +sub.earlyRenewedPeriodStartAt === +sub.currentPeriodStartAt! &&
      now < sub.currentPeriodEndAt
    )
  )
}

function renewalSelection(now: Date) {
  return {
    where: {
      source: 'USER',
      kind: 'RENEWAL',
      hidden: false,
      cancelledAt: null,
      fulfilledAt: null,
      OR: [
        { renewalDeadlineAt: { gt: now } },
        {
          renewalDeadlineAt: null,
          OR: [
            { paymentStatus: { in: ['PAID', 'NOT_REQUIRED'] } },
            { createdAt: { gt: new Date(+now - 24 * hour) } },
          ],
        },
      ],
      AND: {
        OR: [
          {
            fulfillmentStatus: 'NOT_STARTED',
            paymentStatus: { in: ['UNPAID', 'PENDING_VERIFICATION'] },
          },
          {
            fulfillmentStatus: 'PROCESSING',
            paymentStatus: { in: ['PAID', 'NOT_REQUIRED'] },
          },
        ],
      },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    select: { id: true, paymentStatus: true, amountFen: true, orderNo: true },
  } satisfies Prisma.OrderFindFirstArgs
}

// 查询已过滤到本期未关闭的订单。只催促管理员有操作可做的两类订单。
export function needsUrgentReminder(
  expiresAt: Date,
  now: Date,
  paymentStatus?: PaymentStatus,
) {
  const remaining = +expiresAt - +now
  return (
    remaining > 0 &&
    remaining <= urgentWindow &&
    (paymentStatus === 'PENDING_VERIFICATION' ||
      paymentStatus === 'PAID' ||
      paymentStatus === 'NOT_REQUIRED')
  )
}

export async function queueExpiryReminders(
  db: PrismaClient,
  signal?: AbortSignal,
) {
  if (signal?.aborted) return 0
  const now = await databaseNow(db)
  const admins = await db.user.findMany({
    where: activeAdmins,
    select: { id: true },
  })
  const pageSize = 100
  let after: string | undefined
  let queued = 0
  while (!signal?.aborted) {
    const subscriptions = await db.subscription.findMany({
      where: {
        id: after ? { gt: after } : undefined,
        status: 'ACTIVE',
        expiresAt: { gt: now, lte: new Date(+now + twoDays) },
      },
      orderBy: { id: 'asc' },
      take: pageSize,
      // 每页批量查本期续费单，48 小时提醒发出后仍会检查新增的付款申报。
      select: {
        ...subscriptionSelect,
        renewalOrders: { ...renewalSelection(now), take: 1 },
      },
    })
    const tasks: Prisma.EmailNotificationCreateManyInput[] = []
    for (const sub of subscriptions) {
      if (signal?.aborted) return queued
      if (!due(sub, now)) continue
      const order = sub.renewalOrders[0]
      const target = {
        referenceId: sub.id,
        cycle: cycle(sub, now),
        relatedOrderId: order?.id ?? null,
      }
      const canNotifyCustomer =
        sub.user.role === 'CUSTOMER' &&
        sub.user.status === 'ACTIVE' &&
        address(sub.user)
      for (const admin of admins) {
        tasks.push({ ...target, kind: adminExpiry, recipientId: admin.id })
        if (needsUrgentReminder(sub.expiresAt, now, order?.paymentStatus))
          tasks.push({ ...target, kind: adminUrgent, recipientId: admin.id })
      }
      if (canNotifyCustomer && (!order || order.paymentStatus === 'UNPAID'))
        tasks.push({
          ...target,
          kind: customerExpiry,
          recipientId: sub.userId,
        })
    }
    if (tasks.length && !signal?.aborted)
      queued += (
        await db.emailNotification.createMany({
          data: tasks,
          skipDuplicates: true,
        })
      ).count
    if (subscriptions.length < pageSize) return queued
    after = subscriptions.at(-1)!.id
  }
  return queued
}

async function prepare(
  db: Tx,
  job: EmailNotification,
): Promise<
  NotificationMessage | { status: 'SKIPPED' | 'DEFERRED'; reason: string }
> {
  const recipient = await db.user.findUnique({
    where: { id: job.recipientId },
    select: { ...addressSelect, status: true, role: true },
  })
  const customer = job.kind === customerExpiry
  if (
    !recipient ||
    recipient.status !== 'ACTIVE' ||
    recipient.role !== (customer ? 'CUSTOMER' : 'ADMIN')
  )
    return { status: 'SKIPPED', reason: 'RECIPIENT_INACTIVE' }
  const to = address(recipient)
  if (!to) return { status: 'SKIPPED', reason: 'NO_ADDRESS' }
  const settings = await db.appSettings.findUnique({
    where: { id: 1 },
    select: { storeName: true, timezone: true },
  })
  const prefix = `【${settings?.storeName || '大肥鱼的小店'}】`
  if (
    job.kind === 'ADMIN_ORDER_PAYMENT_CLAIMED' ||
    job.kind === 'ADMIN_RENEWAL_PAYMENT_CLAIMED'
  ) {
    const claim = await db.orderEvent.findUnique({
      where: { id: job.referenceId },
      select: {
        order: {
          select: {
            orderNo: true,
            productTypeSnapshot: true,
            user: { select: adminCustomerSelect },
          },
        },
      },
    })
    if (!claim) return { status: 'SKIPPED', reason: 'CLAIM_MISSING' }
    const { order } = claim
    const identity = administratorCustomer(order.user)
    const title =
      job.kind === 'ADMIN_RENEWAL_PAYMENT_CLAIMED'
        ? '续费订单待核款'
        : '订单待核款'
    const subject = singleLine(prefix + title + ' · ' + order.orderNo)
    const productType =
      order.productTypeSnapshot === 'SUBSCRIPTION' ? '订阅商品' : '一次性商品'
    return {
      kind: job.kind,
      address: to,
      subject: subject + ' · ' + identity.customer_display_name,
      fields: {
        order_no: singleLine(order.orderNo),
        product_type: productType,
        customer_name: identity.customer_name,
        registration_email: identity.registration_email,
      },
      adminV13: {
        subject,
        fields: {
          order_no: singleLine(order.orderNo),
          product_type: productType,
          ...identity,
        },
      },
    }
  }
  const [now, sub] = await Promise.all([
    databaseNow(db),
    db.subscription.findUnique({
      where: { id: job.referenceId },
      select: subscriptionSelect,
    }),
  ])
  if (!sub || !due(sub, now) || cycle(sub, now) !== job.cycle)
    return { status: 'SKIPPED', reason: 'CYCLE_ENDED' }
  const selection = renewalSelection(now)
  const renewal = await db.order.findFirst({
    ...selection,
    where: { ...selection.where, subscriptionId: sub.id },
  })
  // 排队到发信期间可能换单，历史记录按实际复核的订单关联。
  if (job.relatedOrderId !== (renewal?.id ?? null))
    await db.emailNotification.update({
      where: { id: job.id },
      data: { relatedOrderId: renewal?.id ?? null },
    })
  if (customer) {
    if (sub.userId !== job.recipientId)
      return { status: 'SKIPPED', reason: 'CUSTOMER_CHANGED' }
    // An unsuccessful verification can restore the same renewal to UNPAID.
    if (renewal && renewal.paymentStatus !== 'UNPAID')
      return { status: 'DEFERRED', reason: 'CUSTOMER_RENEWAL_PENDING' }
    return {
      kind: job.kind,
      address: to,
      subject: prefix + '订阅续费提醒',
      fields: {
        product_name: sub.productNameSnapshot,
        renewal_period: sub.termSnapshot,
        renewal_amount: (
          (renewal?.amountFen ?? sub.renewalPriceFen) / 100
        ).toFixed(2),
        subscription_id: sub.id,
      },
    }
  }
  const adminSub = await db.subscription.findUniqueOrThrow({
    where: { id: sub.id },
    select: adminSubscriptionSelect,
  })
  const identity = administratorCustomer(adminSub.user)
  const urgent = job.kind === adminUrgent
  // 核款退回后，客户可能在本期再次申报。暂缓同一任务，不消耗发送次数。
  if (
    urgent &&
    !needsUrgentReminder(sub.expiresAt, now, renewal?.paymentStatus)
  )
    return { status: 'DEFERRED', reason: 'NO_URGENT_RENEWAL' }
  const original = adminSub.sourceOrder
    ? singleLine(adminSub.sourceOrder.orderNo)
    : adminSub.sourceType === 'ADMIN'
      ? '手动创建'
      : '—'
  const status =
    (renewal && renewalStatus[renewal.paymentStatus]) ?? '暂无有效续费单'
  const alias = singleLine(adminSub.adminAlias)
  const name = identity.customer_display_name + (alias ? ' · ' + alias : '')
  const action = renewal
    ? '续费' + status + ' ' + singleLine(renewal.orderNo)
    : status
  const title = singleLine(
    prefix + (urgent ? '紧急 · ' + action : '订阅即将到期') + ' · ' + name,
  )
  const zone = canonicalBillingTimezone(settings?.timezone ?? 'Asia/Shanghai')
  const label =
    new Intl.DateTimeFormat('zh-CN', {
      dateStyle: 'short',
      timeStyle: 'medium',
      hourCycle: 'h23',
      timeZone: zone,
    }).format(sub.expiresAt) +
    '（' +
    zone +
    '）'
  return {
    kind: job.kind,
    address: to,
    // 旧版正文变量固定，缺失的订单定位信息由主题补齐。
    subject:
      title +
      ' · ' +
      (adminSub.sourceOrder ? '原单 ' + original : original) +
      (urgent ? '' : ' · ' + action),
    fields: {
      customer_name: identity.customer_name,
      customer_email: address(sub.user) ?? '—',
      product_name: singleLine(sub.productNameSnapshot),
      subscription_period: singleLine(sub.termSnapshot),
      expires_at: label,
    },
    adminV13: {
      subject: title,
      fields: {
        ...identity,
        source_order_no: original,
        product_name: singleLine(sub.productNameSnapshot),
        subscription_period: singleLine(sub.termSnapshot),
        expires_at: label,
        renewal_status: status,
        renewal_order_line: renewal
          ? '\n续费订单号　' + singleLine(renewal.orderNo)
          : '',
        subscription_id: sub.id,
      },
    },
  }
}

const maxAttempts = 5
type NotificationResult = SendResult | { status: 'SKIPPED' | 'DEFERRED' }

export function emailWorker(db: PrismaClient, send: SendNotification) {
  return async (signal?: AbortSignal) => {
    if (signal?.aborted) return
    // A lost process may have submitted the message. Never replay an uncertain submission.
    await db.$executeRaw`UPDATE EmailNotification SET status='UNKNOWN',lastError='SEND_INTERRUPTED'
      WHERE status='SENDING' AND startedAt < DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 10 MINUTE)`
    for (let count = 0; count < 20 && !signal?.aborted; count++) {
      const job = await transaction(db, async (tx) => {
        if (signal?.aborted) return null
        const [next] = await tx.$queryRaw<
          { id: string; startedAt: Date }[]
        >`SELECT id, UTC_TIMESTAMP(3) AS startedAt FROM EmailNotification
          WHERE status='PENDING' AND availableAt <= UTC_TIMESTAMP(3)
          ORDER BY availableAt,id LIMIT 1 FOR UPDATE SKIP LOCKED`
        if (!next || signal?.aborted) return null
        return tx.emailNotification.update({
          where: { id: next.id },
          data: {
            status: 'SENDING',
            attempts: { increment: 1 },
            startedAt: next.startedAt,
            lastError: null,
          },
        })
      })
      if (!job) break
      let message: Awaited<ReturnType<typeof prepare>>
      try {
        message = await transaction(db, (tx) => prepare(tx, job))
      } catch {
        await finish(job, { status: 'REJECTED' }, 'PREPARE_FAILED')
        continue
      }
      if ('status' in message) {
        await finish(job, message, message.reason)
        continue
      }
      let result: SendResult
      try {
        result = await send(message)
      } catch {
        result = { status: 'UNKNOWN' }
      }
      await finish(job, result)
    }
  }

  async function finish(
    job: EmailNotification,
    result: NotificationResult,
    error?: string,
  ) {
    const now = await databaseNow(db)
    const where = {
      id: job.id,
      status: 'SENDING' as const,
      attempts: job.attempts,
    }
    if (result.status === 'DEFERRED') {
      await db.emailNotification.updateMany({
        where,
        data: {
          status: 'PENDING',
          attempts: { decrement: 1 },
          availableAt: new Date(+now + minute),
          startedAt: null,
          lastError: error,
        },
      })
      return
    }
    if (result.status === 'REJECTED') {
      await db.emailNotification.updateMany({
        where,
        data: {
          status: job.attempts >= maxAttempts ? 'FAILED' : 'PENDING',
          availableAt: new Date(+now + minute * 2 ** (job.attempts - 1)),
          lastError: error ?? 'PROVIDER_REJECTED',
        },
      })
      return
    }
    await db.emailNotification.updateMany({
      where,
      data: {
        status: result.status,
        acceptedAt: result.status === 'ACCEPTED' ? now : null,
        providerMessageId:
          result.status === 'ACCEPTED' ? result.providerMessageId : null,
        ...(result.status === 'SKIPPED'
          ? { attempts: { decrement: 1 }, startedAt: null }
          : {}),
        lastError:
          result.status === 'UNKNOWN' ? 'PROVIDER_UNCERTAIN' : (error ?? null),
      },
    })
  }
}
