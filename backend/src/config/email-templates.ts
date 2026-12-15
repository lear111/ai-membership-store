import type { EmailNotificationKind } from '../generated/prisma/enums.ts'

export const legacyTemplateIds = {
  ADMIN_ORDER_PAYMENT_CLAIMED: 239372,
  ADMIN_RENEWAL_PAYMENT_CLAIMED: 239373,
  ADMIN_SUBSCRIPTION_EXPIRY_REMINDER: 239374,
  ADMIN_SUBSCRIPTION_EXPIRY_URGENT: 239374,
  CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER: 239375,
} satisfies Record<EmailNotificationKind, number>

export type AdminTemplateKind = Exclude<
  EmailNotificationKind,
  'CUSTOMER_SUBSCRIPTION_RENEWAL_REMINDER' | 'ADMIN_SUBSCRIPTION_EXPIRY_URGENT'
>
