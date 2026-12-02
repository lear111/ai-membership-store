import { api } from './client'
import type { PageResult } from './subscriptions'

export interface CustomerSubscription {
  id: string
  productNameSnapshot: string
  termSnapshot: string
  status: 'ACTIVE' | 'EXPIRED' | 'TERMINATED'
  startedAt: string
  expiresAt: string
  renewalPriceFen: number
  sourceOrder: { id: string; orderNo: string } | null
}

export const readCustomerSubscriptions = (query: URLSearchParams) =>
  api<PageResult<CustomerSubscription> & { businessTimezone: string }>(
    '/customer/subscriptions?' + query,
  )
export const readCustomerSubscription = (id: string) =>
  api<{ subscription: CustomerSubscription; businessTimezone: string }>(
    '/customer/subscriptions/' + encodeURIComponent(id),
  )

export type RenewalQuote = {
  subscriptionId: string
  productName: string
  expiresAt: string
  amountFen: number
  termLabel: string
  servicePeriodUnit: 'DAY' | 'MONTH' | 'YEAR'
  servicePeriodCount: number
}
type RenewalResult =
  | { quote: RenewalQuote; order?: never }
  | { quote?: never; order: { id: string } }
const renewalPath = (id: string) =>
  '/customer/subscriptions/' + encodeURIComponent(id)
export const previewRenewal = (id: string) =>
  api<RenewalResult>(renewalPath(id) + '/renewal-quote')
export const confirmRenewal = (quote: RenewalQuote, key: string) =>
  api<RenewalResult>(
    renewalPath(quote.subscriptionId) + '/renewal-orders',
    'POST',
    { displayedAmountFen: quote.amountFen },
    key,
  )
