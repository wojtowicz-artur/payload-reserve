import { Temporal } from 'temporal-polyfill'

import type { DayOfWeek } from '../types.js'

const DAY_BY_UTC_INDEX: DayOfWeek[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/

/**
 * Day key (`YYYY-MM-DD`) of a date-only field — `Schedule.exceptions[].date` /
 * `endDate` and `manualSlots[].date`.
 *
 * These fields name a calendar day, not an instant, but Payload stores a `date`
 * field as an instant. Every writer encodes the intended day in the instant's
 * UTC calendar date: the admin `dayOnly` picker stores noon UTC (`@payloadcms/ui`'s
 * DatePicker sets `12 - tzOffset` hours precisely so the UTC date survives the
 * browser's zone), and an API/seed-written bare `'2025-12-25'` — the form the
 * README shows — parses to midnight UTC. So the day is the UTC calendar date of
 * the stored value, and it must NOT be re-keyed in the business timezone: doing
 * that turned `'2025-12-25'` into December 24 for every zone west of UTC (and
 * the picker's noon UTC into the 26th at UTC+13). A bare day key is returned
 * as-is. An unparseable value yields `''`, which matches no day.
 */
export function dateFieldToDayKey(value: Date | string): string {
  if (typeof value === 'string' && DAY_KEY_RE.test(value)) {return value}
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? '' : getDayKeyInTimezone(date, 'UTC')
}

/**
 * Wall-clock hour (0-23) of an instant as seen in the given timezone.
 */
export function getHourInTimezone(date: Date, timeZone: string): number {
  return Temporal.Instant.fromEpochMilliseconds(date.getTime()).toZonedDateTimeISO(timeZone).hour
}

/**
 * True when the string is a real calendar date in YYYY-MM-DD form
 * (rejects shape-valid impossibilities like 2026-02-30).
 */
export function isValidDayKey(dayKey: string): boolean {
  if (!DAY_KEY_RE.test(dayKey)) {
    return false
  }
  try {
    Temporal.PlainDate.from(dayKey)
    return true
  } catch {
    return false
  }
}

/**
 * True when the given string is a usable IANA timezone name. Non-throwing
 * counterpart to {@link validateTimezone}; an empty/nullish value is not valid.
 */
export function isValidTimezone(timeZone: null | string | undefined): timeZone is string {
  if (!timeZone) {
    return false
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone })
    return true
  } catch {
    return false
  }
}

/**
 * Throws when the given string is not a valid IANA timezone name.
 */
export function validateTimezone(timeZone: string): void {
  if (!isValidTimezone(timeZone)) {
    throw new Error(
      `Invalid timezone "${timeZone}" — use an IANA name like 'Europe/Paris' or 'UTC'`,
    )
  }
}

/**
 * Calendar day key (YYYY-MM-DD) of an instant as seen in the given timezone.
 */
export function getDayKeyInTimezone(date: Date, timeZone: string): string {
  return Temporal.Instant.fromEpochMilliseconds(date.getTime())
    .toZonedDateTimeISO(timeZone)
    .toPlainDate()
    .toString()
}

/**
 * Day of week for a calendar date — TZ-independent pure calendar math.
 */
export function getDayOfWeekFromDayKey(dayKey: string): DayOfWeek {
  if (!DAY_KEY_RE.test(dayKey)) {
    throw new Error(`Invalid day key "${dayKey}" — expected YYYY-MM-DD`)
  }
  return DAY_BY_UTC_INDEX[Temporal.PlainDate.from(dayKey).dayOfWeek % 7]
}

/**
 * The UTC instant of wall-clock `HH:mm` on calendar day `dayKey` in `timeZone`.
 * Two-pass offset algorithm; DST-safe. Spring-forward gap times resolve to a
 * nearby valid instant (for midnight-gap zones like America/Santiago this can be
 * late on the prior calendar day); fall-back ambiguous times resolve to one
 * consistent occurrence.
 */
export function combineDayKeyAndTime(
  dayKey: string,
  time: string,
  timeZone: string,
  disambiguation?: Temporal.DisambiguationOptions['disambiguation'],
): Date {
  if (!DAY_KEY_RE.test(dayKey)) {
    throw new Error(`Invalid day key "${dayKey}" — expected YYYY-MM-DD`)
  }
  if (!TIME_RE.test(time)) {
    throw new Error(`Invalid time "${time}" — expected HH:mm`)
  }
  if (!isValidDayKey(dayKey)) {
    throw new Error(`Invalid calendar date "${dayKey}"`)
  }
  const local = Temporal.PlainDateTime.from(`${dayKey}T${time}`)
  if (disambiguation) {
    return new Date(local.toZonedDateTime(timeZone, { disambiguation }).epochMilliseconds)
  }

  // Retain the calendar grid's two-pass choice for gaps and folds when no
  // explicit policy is supplied by the caller.
  const guess = local.toZonedDateTime('UTC').epochMilliseconds
  const offset = (epoch: number) =>
    Temporal.Instant.fromEpochMilliseconds(epoch).toZonedDateTimeISO(timeZone).offsetNanoseconds / 1_000_000
  const legacy = guess - offset(guess - offset(guess))
  const earlier = local.toZonedDateTime(timeZone, { disambiguation: 'earlier' }).epochMilliseconds
  return new Date(earlier === legacy
    ? earlier
    : local.toZonedDateTime(timeZone, { disambiguation: 'later' }).epochMilliseconds)
}

/**
 * Instant of 23:59:59.999 (in `timeZone`) on the day containing `date`.
 */
export function endOfDayInTimezone(date: Date, timeZone: string): Date {
  const dayKey = getDayKeyInTimezone(date, timeZone)
  const lastMinute = combineDayKeyAndTime(dayKey, '23:59', timeZone)
  return new Date(lastMinute.getTime() + 59_999)
}

/**
 * Pure calendar arithmetic on day keys — DST-proof day iteration.
 */
export function addDaysToDayKey(dayKey: string, days: number): string {
  if (!DAY_KEY_RE.test(dayKey)) {
    throw new Error(`Invalid day key "${dayKey}" — expected YYYY-MM-DD`)
  }
  return Temporal.PlainDate.from(dayKey).add({ days }).toString()
}
