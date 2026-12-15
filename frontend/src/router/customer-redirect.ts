export function isPurchasePath(path: string) {
  return /^\/purchase\/[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(path)
}

const recordIdPattern =
  '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
export function parseRecordId(value: unknown) {
  return typeof value === 'string' &&
    new RegExp('^' + recordIdPattern + '$', 'i').test(value)
    ? value
    : undefined
}
export const parseSubscriptionId = parseRecordId

export function customerRedirect(path: unknown): string | undefined {
  if (typeof path !== 'string') return
  if (
    ['/profile', '/orders', '/account/orders', '/subscriptions'].includes(
      path,
    ) ||
    isPurchasePath(path) ||
    new RegExp(
      '^/subscriptions\\?subscriptionId=' + recordIdPattern + '$',
      'i',
    ).test(path)
  )
    return path
}
