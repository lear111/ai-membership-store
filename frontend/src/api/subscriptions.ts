import { api, type Customer } from './client'
import type { ProductFormSchema } from './products'
export type FormData = Record<string, string | number | string[]>
export const followUpLabels = {
  PENDING: '待联系',
  CONTACTED: '已联系',
  DECLINED: '客户不续费',
  INTERESTED: '有续费意向',
}
export const renewalLabels = {
  UNPAID: '待付款',
  PENDING_VERIFICATION: '待核款',
  PAID: '待履约',
  NOT_REQUIRED: '待履约（零元）',
}
const reminderBlocks = {
  INACTIVE: '订阅已失效',
  NOT_CUSTOMER: '非客户账号',
  NOT_ACTIVATED: '客户未激活',
  ACCOUNT_DISABLED: '账号已停用',
  NO_EMAIL: '无有效邮箱',
  RENEWED: '本期已续费',
  OUTSIDE_WINDOW: '未到提醒时间',
  VERIFYING: '待核款，暂缓提醒',
  PROCESSING: '待履约，暂缓提醒',
  NOTIFICATIONS_DISABLED: '邮件未启用',
}
const reminderStatuses = {
  PENDING: '待处理',
  SENDING: '提交中',
  ACCEPTED: '已提交发送（非送达）',
  UNKNOWN: '提交结果未知',
  FAILED: '发送失败',
  SKIPPED: '已跳过',
}
export function reminderLabel(reminder: Subscription['customerReminder']) {
  if (reminder.blockedBy) return reminderBlocks[reminder.blockedBy]
  return reminder.status ? reminderStatuses[reminder.status] : '待扫描'
}
export function remainingTime(seconds: number) {
  if (seconds <= 0) return '已过期'
  if (seconds < 60) return '剩余不足 1 分钟'
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  if (days) return '剩余 ' + days + ' 天' + (hours ? ' ' + hours + ' 小时' : '')
  if (hours)
    return '剩余 ' + hours + ' 小时' + (minutes ? ' ' + minutes + ' 分钟' : '')
  return '剩余 ' + minutes + ' 分钟'
}
export interface Subscription {
  id: string
  userId: string
  productId: string
  sourceOrderId: string | null
  sourceType: 'ADMIN' | 'SYSTEM' | 'ORDER'
  adminAlias: string | null
  followUpStatus: keyof typeof followUpLabels
  remainingSeconds: number
  sourceOrder: { id: string; orderNo: string } | null
  renewalOrder: {
    id: string
    orderNo: string
    paymentStatus: keyof typeof renewalLabels
    fulfillmentStatus: 'NOT_STARTED' | 'PROCESSING'
  } | null
  customerReminder: {
    status: keyof typeof reminderStatuses | null
    acceptedAt: string | null
    blockedBy: keyof typeof reminderBlocks | null
  }
  status: 'ACTIVE' | 'TERMINATED'
  version: number
  startedAt: string
  expiresAt: string
  renewalPriceFen: number
  productNameSnapshot: string
  productDescriptionSnapshot: string | null
  productTypeSnapshot: 'SUBSCRIPTION' | 'ONE_TIME'
  priceSnapshotFen: number
  termSnapshot: string
  formSchemaSnapshot: ProductFormSchema
  formData: FormData
  note: string | null
  terminatedAt: string | null
  terminationReason: string | null
  createdAt: string
  user: Customer
  product: { id: string; archivedAt: string | null }
}
export interface SubscriptionEvent {
  id: string
  eventType: string
  actorType: 'ADMIN' | 'SYSTEM'
  actorAdmin: Customer | null
  reason: string | null
  createdAt: string
  beforeJson: Record<string, unknown> | null
  afterJson: Record<string, unknown> | null
}
export interface PageResult<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
}
export const eventLabels: Record<string, string> = {
  CREATED: '创建',
  UPDATED: '修改',
  RENEWED: '直接续订',
  EXPIRY_ADJUSTED: '日期调整',
  PRICE_CHANGED: '续订价格调整',
  FORM_DATA_UPDATED: '服务信息调整',
  TERMINATED: '立即取消',
  AUTO_TERMINATED: '到期自动终止',
  ACTIVATED: '历史激活',
  MANUAL_GRANT: '历史手动授予',
  HISTORICAL_IMPORT: '历史导入',
  SUSPENDED: '历史暂停',
  RESUMED: '历史恢复',
  NOTE: '历史备注',
}
export const loadSubscription = async (id: string) =>
  (await api<{ subscription: Subscription }>('/admin/subscriptions/' + id))
    .subscription

export const previewDirectRenewal = (id: string) =>
  api<{ subscription: Subscription; suggestedExpiresAt: string | null }>(
    '/admin/subscriptions/' +
      encodeURIComponent(id) +
      '/direct-renewal-preview',
  )
