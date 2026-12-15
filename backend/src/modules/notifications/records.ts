import { z } from 'zod'
import {
  EmailNotificationKind,
  EmailNotificationStatus,
} from '../../generated/prisma/enums.ts'
import type { Prisma, PrismaClient } from '../../generated/prisma/client.ts'
import { adminCustomerSelect, administratorCustomer } from './service.ts'

export const notificationQuery = z.strictObject({
  kind: z.enum(EmailNotificationKind).optional(),
  status: z.enum(EmailNotificationStatus).optional(),
  orderNo: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .transform((value) =>
      /^[0-9]{3} [0-9]{3} [0-9]{3}$/.test(value)
        ? value.replaceAll(' ', '')
        : value,
    )
    .optional(),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})

// 仅展示内部定义的原因，不将服务商响应、邮件正文或地址透传给页面。
const reasons = new Map([
  ['PROVIDER_REJECTED', '邮件服务商拒绝了本次请求'],
  ['PREPARE_FAILED', '邮件内容准备失败'],
  ['SEND_INTERRUPTED', '发送中断，结果未知，已停止自动重试'],
  ['PROVIDER_UNCERTAIN', '服务商未返回明确结果，已停止自动重试'],
  ['RECIPIENT_INACTIVE', '收件人已停用或身份变更'],
  ['NO_ADDRESS', '收件人没有可用邮箱'],
  ['CLAIM_MISSING', '原付款申报不存在'],
  ['CYCLE_ENDED', '本期已结束或不再满足提醒条件'],
  ['CUSTOMER_CHANGED', '订阅归属已变更'],
  ['CUSTOMER_RENEWAL_PENDING', '已申报付款或待履约，暂缓客户提醒'],
  ['NO_URGENT_RENEWAL', '当前无需核款或履约，暂缓紧急提醒'],
])

const paymentKinds: EmailNotificationKind[] = [
  'ADMIN_ORDER_PAYMENT_CLAIMED',
  'ADMIN_RENEWAL_PAYMENT_CLAIMED',
]
const orderSelect = { id: true, orderNo: true, hidden: true } as const

export async function notificationRecords(
  db: PrismaClient,
  query: z.output<typeof notificationQuery>,
) {
  const { kind, status, page, pageSize, orderNo } = query
  return db.$transaction(async (tx) => {
    const where: Prisma.EmailNotificationWhereInput = { kind, status }
    // 待核款任务通过申报事件关联，提醒通过原始订单或准备发送时的续费单关联。
    if (orderNo) {
      const order = await tx.order.findFirst({
        where: { orderNo, hidden: false },
        select: {
          id: true,
          events: { where: { eventType: 'NOTE' }, select: { id: true } },
          sourcedSubscription: { select: { id: true } },
        },
      })
      if (!order) return { items: [], total: 0, page, pageSize }
      where.OR = [
        {
          kind: { in: paymentKinds },
          referenceId: { in: order.events.map((event) => event.id) },
        },
        { relatedOrderId: order.id },
      ]
      if (order.sourcedSubscription)
        where.OR.push({
          kind: { notIn: paymentKinds },
          referenceId: order.sourcedSubscription.id,
        })
    }
    const total = await tx.emailNotification.count({ where })
    const jobs = await tx.emailNotification.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        id: true,
        kind: true,
        referenceId: true,
        relatedOrderId: true,
        recipientId: true,
        status: true,
        attempts: true,
        createdAt: true,
        startedAt: true,
        acceptedAt: true,
        availableAt: true,
        lastError: true,
      },
    })
    if (!jobs.length) return { items: [], total, page, pageSize }
    // 按页批量读取，历史记录的客户和订阅名称使用后台当前显示名。
    const claims = await tx.orderEvent.findMany({
      where: {
        id: {
          in: jobs
            .filter((job) => paymentKinds.includes(job.kind))
            .map((job) => job.referenceId),
        },
      },
      select: {
        id: true,
        order: {
          select: { ...orderSelect, user: { select: adminCustomerSelect } },
        },
      },
    })
    const subscriptions = await tx.subscription.findMany({
      where: {
        id: {
          in: jobs
            .filter((job) => !paymentKinds.includes(job.kind))
            .map((job) => job.referenceId),
        },
      },
      select: {
        id: true,
        adminAlias: true,
        productNameSnapshot: true,
        user: { select: adminCustomerSelect },
        sourceOrder: { select: orderSelect },
      },
    })
    const renewals = await tx.order.findMany({
      where: {
        id: {
          in: jobs.flatMap((job) =>
            job.relatedOrderId ? [job.relatedOrderId] : [],
          ),
        },
        hidden: false,
      },
      select: { id: true, orderNo: true, subscriptionId: true },
    })
    const recipients = await tx.user.findMany({
      where: { id: { in: jobs.map((job) => job.recipientId) } },
      select: adminCustomerSelect,
    })
    const byEvent = new Map(claims.map((event) => [event.id, event.order]))
    const bySubscription = new Map(subscriptions.map((sub) => [sub.id, sub]))
    const byOrder = new Map(renewals.map((order) => [order.id, order]))
    const byRecipient = new Map(
      recipients.map((user) => [
        user.id,
        administratorCustomer(user).customer_display_name,
      ]),
    )
    const items = jobs.map((job) => {
      const claim = paymentKinds.includes(job.kind)
      const sub = claim ? null : bySubscription.get(job.referenceId)
      const paymentOrder = claim ? byEvent.get(job.referenceId) : null
      const order = paymentOrder ?? sub?.sourceOrder
      const renewal = job.relatedOrderId
        ? byOrder.get(job.relatedOrderId)
        : null
      const user =
        sub?.user ?? (paymentOrder?.hidden ? null : paymentOrder?.user)
      return {
        id: job.id,
        kind: job.kind,
        status: job.status,
        customerName: user
          ? administratorCustomer(user).customer_display_name
          : null,
        recipient: byRecipient.get(job.recipientId) ?? null,
        subscription: sub
          ? { id: sub.id, name: sub.adminAlias || sub.productNameSnapshot }
          : null,
        order:
          order && !order.hidden
            ? { id: order.id, orderNo: order.orderNo }
            : null,
        renewal:
          renewal && sub && renewal.subscriptionId === sub.id
            ? { id: renewal.id, orderNo: renewal.orderNo }
            : null,
        attempts: job.attempts,
        createdAt: job.createdAt,
        startedAt: job.startedAt,
        acceptedAt: job.acceptedAt,
        nextAttemptAt: job.status === 'PENDING' ? job.availableAt : null,
        reason:
          reasons.get(job.lastError ?? '') ??
          (job.status === 'SKIPPED' ? '发送条件已变化' : null),
      }
    })
    return { items, total, page, pageSize }
  })
}
