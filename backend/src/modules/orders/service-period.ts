import { Temporal } from '@js-temporal/polyfill'

// Promoted unchanged from the approved D86 dependency preflight.
export function resolveLocal(
  local: Temporal.PlainDateTime,
  timeZone: string,
): Temporal.ZonedDateTime {
  const earlier = local.toZonedDateTime(timeZone, {
    disambiguation: 'earlier',
  })
  if (earlier.toPlainDateTime().equals(local)) return earlier

  // A gap shifts "earlier" backwards. Use the actual transition boundary,
  // rather than "later", which shifts the requested wall time past the gap.
  const transition = earlier.getTimeZoneTransition('next')
  if (
    !transition ||
    Temporal.PlainDateTime.compare(
      transition.subtract({ nanoseconds: 1 }).toPlainDateTime(),
      local,
    ) >= 0 ||
    Temporal.PlainDateTime.compare(transition.toPlainDateTime(), local) <= 0
  )
    throw new RangeError('No timezone transition brackets the local-time gap')
  return transition
}

export function periodEnd(
  anchorUtc: string,
  timeZone: string,
  unit: 'DAY' | 'MONTH' | 'YEAR',
  count: number,
): Temporal.Instant {
  if (!Number.isSafeInteger(count) || count <= 0)
    throw new RangeError('Period count must be a positive safe integer')
  const anchor = Temporal.Instant.from(anchorUtc)
  const local = anchor.toZonedDateTimeISO(timeZone).toPlainDateTime()
  const end =
    unit === 'DAY'
      ? anchor.add({ hours: count * 24 })
      : resolveLocal(
          local.add(unit === 'MONTH' ? { months: count } : { years: count }, {
            overflow: 'constrain',
          }),
          timeZone,
        ).toInstant()
  if (Temporal.Instant.compare(end, anchor) <= 0)
    throw new RangeError('Period end must follow its original anchor')
  return end
}

// Find the existing paid-through boundary on its original calendar so a
// February clamp does not make later months permanently end on the 28th.
export function nextRenewalEnd(
  anchor: Date,
  paidThrough: Date,
  timezone: string,
  unit: 'DAY' | 'MONTH' | 'YEAR',
  count: number,
) {
  const zone = canonicalBillingTimezone(timezone)
  const start = Temporal.Instant.from(anchor.toISOString()).toZonedDateTimeISO(
    zone,
  )
  const end = Temporal.Instant.from(
    paidThrough.toISOString(),
  ).toZonedDateTimeISO(zone)
  const elapsed =
    unit === 'DAY'
      ? (paidThrough.getTime() - anchor.getTime()) / 86_400_000
      : unit === 'MONTH'
        ? (end.year - start.year) * 12 + end.month - start.month
        : end.year - start.year
  if (
    !Number.isSafeInteger(count) ||
    count <= 0 ||
    elapsed < 0 ||
    elapsed % count !== 0
  )
    throw new RangeError(
      'The paid-through date is outside the billing calendar',
    )
  if (
    elapsed > 0 &&
    periodEnd(anchor.toISOString(), zone, unit, elapsed).epochMilliseconds !==
      paidThrough.getTime()
  )
    throw new RangeError(
      'The paid-through date does not match the original billing anchor',
    )
  const next = new Date(
    periodEnd(anchor.toISOString(), zone, unit, elapsed + count)
      .epochMilliseconds,
  )
  if (next <= paidThrough || next.getUTCFullYear() > 9999)
    throw new RangeError('Renewal end is outside the supported date range')
  return next
}

const supported = new Set([
  ...Intl.supportedValuesOf('timeZone'),
  'UTC',
  'Etc/GMT',
  ...Array.from({ length: 15 }, (_, offset) => `Etc/GMT-${offset}`),
  ...Array.from({ length: 13 }, (_, offset) => `Etc/GMT+${offset}`),
])
export function canonicalBillingTimezone(value: string): string {
  if (!value || /^[+-]/.test(value))
    throw new RangeError('An IANA timezone is required')
  const canonical = new Intl.DateTimeFormat('en', {
    timeZone: value,
  }).resolvedOptions().timeZone
  if (!supported.has(canonical))
    throw new RangeError('Unsupported canonical IANA timezone')
  return canonical
}
