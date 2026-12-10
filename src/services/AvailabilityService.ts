import type { Payload, PayloadRequest, Where } from 'payload'

import type { CapacityMode, DurationType, GetExternalBusy, StatusMachineConfig } from '../types.js'
import type { ResolvedItem } from '../utilities/resolveReservationItems.js'

import { NOOP_RESERVE_DEBUG, type ReserveDebug } from '../utilities/reserveDebug.js'
import { resolveReservationItems } from '../utilities/resolveReservationItems.js'
import { isExceptionDate, resolveScheduleForDate } from '../utilities/scheduleUtils.js'
import {
  addMinutes,
  computeBlockedWindow,
  doRangesOverlap,
  intersectIntervals,
} from '../utilities/slotUtils.js'
import { endOfDayInTimezone, isValidDayKey } from '../utilities/timezoneUtils.js'

/** A window during which a resource is occupied. Reservation/sibling
 * occupancies are expanded by buffer times; external intervals (from
 * `getExternalBusy`) are used as-is — only the candidate window itself
 * carries buffers when checked against them. */
export type Occupancy = { blockedEnd: Date; blockedStart: Date; units: number }

/** Coarse pre-filter widen: covers any realistic neighbor buffer (buffers are
 * minutes). The precise per-item overlap check runs in memory afterwards. */
const COARSE_MARGIN_MS = 24 * 60 * 60 * 1000

// --- Pure functions (no DB) ---

export function computeEndTime(params: {
  durationType: DurationType
  endTime?: Date
  serviceDuration: number
  startTime: Date
  timeZone?: string
}): { durationMinutes: number; endTime: Date } {
  const { durationType, serviceDuration, startTime } = params

  if (durationType === 'full-day') {
    const end = endOfDayInTimezone(startTime, params.timeZone ?? 'UTC')
    const durationMinutes = Math.round((end.getTime() - startTime.getTime()) / 60_000)
    return { durationMinutes, endTime: end }
  }

  if (durationType === 'flexible' && params.endTime) {
    const durationMinutes = Math.round(
      (params.endTime.getTime() - startTime.getTime()) / 60_000,
    )
    return { durationMinutes, endTime: params.endTime }
  }

  // fixed duration (default)
  const endTime = addMinutes(startTime, serviceDuration)
  return { durationMinutes: serviceDuration, endTime }
}

export function activeBookingStatusWhere(
  blockingStatuses: string[], excludeStartedStatus?: string, decisionTime = new Date(),
): Where {
  const statuses = { status: { in: blockingStatuses } }
  if (!excludeStartedStatus) {return statuses}
  return {
    and: [statuses, { or: [
      { status: { not_equals: excludeStartedStatus } },
      { startTime: { greater_than: decisionTime.toISOString() } },
    ] }],
  }
}

export function buildOverlapQuery(params: {
  blockingStatuses: string[]
  effectiveEnd: Date
  effectiveStart: Date
  excludeReservationId?: number | string
  excludeStartedStatus?: string
  resourceId: number | string
}): Where {
  const { blockingStatuses, effectiveEnd, effectiveStart, excludeReservationId, excludeStartedStatus, resourceId } =
    params

  const conditions: Where[] = [
    activeBookingStatusWhere(blockingStatuses, excludeStartedStatus),
    { startTime: { less_than: effectiveEnd.toISOString() } },
    { endTime: { greater_than: effectiveStart.toISOString() } },
    {
      or: [
        { resource: { equals: resourceId } },
        { 'items.resource': { equals: resourceId } },
      ],
    },
  ]

  if (excludeReservationId) {
    conditions.push({ id: { not_equals: excludeReservationId } })
  }

  return { and: conditions }
}

/**
 * Coarse superset query: blocking reservations whose top-level (span) window
 * comes within COARSE_MARGIN_MS of the candidate window and reference the
 * resource at top level or in items[]. The precise per-item overlap is computed
 * in memory afterwards — the top-level span is a superset of every item's
 * window, so this never misses a real conflict (margin covers neighbor buffers).
 */
export function buildCoarseOverlapQuery(params: {
  blockingStatuses: string[]
  candidateEnd: Date
  candidateStart: Date
  excludeReservationId?: number | string
  excludeStartedStatus?: string
  resourceId: number | string
}): Where {
  const { resourceId, ...query } = params
  return coarseOccupancyWhere(query, {
    or: [{ resource: { equals: resourceId } }, { 'items.resource': { equals: resourceId } }],
  })
}

export function coarseOccupancyWhere(params: {
  blockingStatuses: string[]
  candidateEnd: Date
  candidateStart: Date
  decisionTime?: Date
  excludeReservationId?: number | string
  excludeStartedStatus?: string
}, resourceWhere: Where): Where {
  const { blockingStatuses, candidateEnd, candidateStart, decisionTime, excludeReservationId, excludeStartedStatus } = params
  const windowStart = new Date(candidateStart.getTime() - COARSE_MARGIN_MS)
  const windowEnd = new Date(candidateEnd.getTime() + COARSE_MARGIN_MS)

  const conditions: Where[] = [
    activeBookingStatusWhere(blockingStatuses, excludeStartedStatus, decisionTime),
    { startTime: { less_than: windowEnd.toISOString() } },
    { endTime: { greater_than: windowStart.toISOString() } },
    resourceWhere,
  ]

  if (excludeReservationId !== undefined) {
    conditions.push({ id: { not_equals: excludeReservationId } })
  }

  return { and: conditions }
}

/**
 * The occupancy windows a set of resolved items imposes on `resourceId`. Each
 * matching item's [startTime, endTime) is expanded by that item's own service
 * buffers (so neighbor buffers are enforced — review A3), and only the items
 * that actually reference `resourceId` count (so a multi-resource booking blocks
 * each resource only for its own item's window — review A4).
 */
export async function itemsToOccupancies(params: {
  bufferFor: (serviceId: number | string | undefined) => Promise<{ after: number; before: number }>
  capacityMode: CapacityMode
  items: ResolvedItem[]
  resourceId: number | string
}): Promise<Occupancy[]> {
  const { bufferFor, capacityMode, items, resourceId } = params
  const occupancies: Occupancy[] = []

  for (const item of items) {
    if (String(item.resource) !== String(resourceId) || !item.endTime) {
      continue
    }
    const { after, before } = await bufferFor(item.service)
    occupancies.push(bufferedOccupancy(item, { after, before }, capacityMode))
  }

  return occupancies
}

/** Shared by reservation items and slot holds. */
export function bufferedOccupancy(
  item: Pick<ResolvedItem, 'endTime' | 'guestCount' | 'startTime'>,
  buffers: { after: number; before: number },
  capacityMode: CapacityMode,
): Occupancy {
  const { effectiveEnd, effectiveStart } = computeBlockedWindow(
    new Date(item.startTime), new Date(item.endTime), buffers.before, buffers.after,
  )
  return {
    blockedEnd: effectiveEnd,
    blockedStart: effectiveStart,
    units: unitsFor(capacityMode, item.guestCount),
  }
}

function unitsFor(capacityMode: CapacityMode, guestCount: number): number {
  return capacityMode === 'per-guest' ? guestCount : 1
}

/**
 * Occupancy a single fetched reservation imposes on `resourceId`.
 *
 * Resolves `reservation` LENIENTLY: this is a stored document, which — unlike
 * a write in progress — can carry an inverted top-level window from a
 * `context.skipReservationHooks` write or data predating that check. Lenient
 * mode skips parent synthesis instead of throwing, so a malformed top-level
 * window never discards the real `items[]` occupancies also present on the
 * same row (see the lenient-mode note in resolveReservationItems.ts).
 */
export async function reservationOccupancies(params: {
  bufferFor: (serviceId: number | string | undefined) => Promise<{ after: number; before: number }>
  capacityMode: CapacityMode
  reservation: Record<string, unknown>
  resourceId: number | string
}): Promise<Occupancy[]> {
  const { bufferFor, capacityMode, reservation, resourceId } = params
  return itemsToOccupancies({
    bufferFor,
    capacityMode,
    items: resolveReservationItems(reservation, { lenient: true }),
    resourceId,
  })
}

export function isBlockingStatus(
  status: string,
  statusMachine: StatusMachineConfig,
): boolean {
  return statusMachine.blockingStatuses.includes(status)
}

export function validateTransition(
  fromStatus: string,
  toStatus: string,
  statusMachine: StatusMachineConfig,
): { reason?: string; valid: boolean } {
  const allowed = statusMachine.transitions[fromStatus]
  if (!allowed) {
    return { reason: `Unknown status: ${fromStatus}`, valid: false }
  }
  if (!allowed.includes(toStatus)) {
    return {
      reason: `Cannot transition from "${fromStatus}" to "${toStatus}"`,
      valid: false,
    }
  }
  return { valid: true }
}

// --- DB functions (use Payload Local API only) ---

export async function checkAvailability(params: {
  blockingStatuses: string[]
  bufferAfter: number
  bufferBefore: number
  /** Optional tracer — emits check/check_result/error lines when enabled. */
  debug?: ReserveDebug
  endTime: Date
  /** Token of the hold being converted into this booking — never self-blocks. */
  excludeHoldToken?: string
  excludeReservationId?: number | string
  excludeStartedStatus?: string
  /** External busy resolver (calendar sync etc.) — intervals block the whole resource. */
  getExternalBusy?: GetExternalBusy
  guestCount: number
  /** Slug of the slot-holds collection; omit to ignore holds entirely. */
  holdsSlug?: string
  payload: Payload
  /** Occupancy already loaded for a window covering this candidate (read path). */
  preloaded?: LoadedOccupancy
  req: PayloadRequest
  reservationSlug: string
  resourceId: number | string
  resourceSlug: string
  servicesSlug: string
  /** Other items from the same booking — counted as occupancy (review A5). */
  siblingItems?: ResolvedItem[]
  startTime: Date
}): Promise<{
  available: boolean
  currentCount: number
  reason?: string
  totalCapacity: number
}> {
  const { bufferAfter, bufferBefore, debug, endTime, guestCount, resourceId, startTime } = params

  const trace = debug ?? NOOP_RESERVE_DEBUG

  // Candidate window expanded by its own buffers
  const { effectiveEnd: candidateEnd, effectiveStart: candidateStart } = computeBlockedWindow(
    startTime,
    endTime,
    bufferBefore,
    bufferAfter,
  )

  const { capacityMode, occupancies, quantity, sources } =
    params.preloaded ??
    (await loadOccupancy({
      ...params,
      debug: trace,
      windowEnd: candidateEnd,
      windowStart: candidateStart,
    }))

  // PEAK concurrency inside the candidate window, not the sum of everything
  // that overlaps it: two back-to-back bookings never hold two units at once.
  const currentUnits = peakUnits(occupancies, candidateStart, candidateEnd)

  const candidateUnits = unitsFor(capacityMode, guestCount)
  const available = currentUnits + candidateUnits <= quantity

  trace.dbg('check_result', {
    available,
    candidateUnits,
    currentUnits,
    occupancySources: sources,
    quantity,
    resourceId,
  })

  return {
    available,
    currentCount: currentUnits,
    reason: available
      ? undefined
      : capacityMode === 'per-guest'
        ? 'Guest capacity exceeded'
        : 'All units are booked for this time',
    totalCapacity: quantity,
  }
}

/**
 * Highest number of units in use at any instant of `[start, end)`. Occupancy
 * windows are half-open, so one ending exactly when another starts frees its
 * units first.
 */
export function peakUnits(occupancies: readonly Occupancy[], start: Date, end: Date): number {
  const events: Array<[number, number]> = []
  for (const occ of occupancies) {
    if (!doRangesOverlap(start, end, occ.blockedStart, occ.blockedEnd)) {
      continue
    }
    events.push(
      [Math.max(occ.blockedStart.getTime(), start.getTime()), occ.units],
      [Math.min(occ.blockedEnd.getTime(), end.getTime()), -occ.units],
    )
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  let current = 0
  let peak = 0
  for (const [, delta] of events) {
    current += delta
    if (current > peak) {
      peak = current
    }
  }
  return peak
}

type ServiceBuffers = Map<string, { after: number; before: number }>
export type ResourceSnapshot = { active?: boolean; capacityMode?: CapacityMode; quantity?: number }

/** Everything occupying a resource near a window, fetched once. */
export type LoadedOccupancy = {
  capacityMode: CapacityMode
  occupancies: Occupancy[]
  quantity: number
  sources: { external: number; fetched: number; holds: number; sibling: number }
}

/**
 * Read a resource's capacity and every occupancy that can touch
 * `[windowStart, windowEnd)` (already buffer-expanded by the caller). The write
 * path loads per candidate; `getAvailableSlots` loads ONCE per resource for the
 * whole day and evaluates each candidate in memory — it used to repeat all of
 * these reads for every 15-minute candidate.
 */
export async function loadOccupancy(params: {
  blockingStatuses: string[]
  debug?: ReserveDebug
  excludeHoldToken?: string
  excludeReservationId?: number | string
  excludeStartedStatus?: string
  getExternalBusy?: GetExternalBusy
  holdsSlug?: string
  payload: Payload
  req: PayloadRequest
  reservationSlug: string
  resource?: ResourceSnapshot
  resourceId: number | string
  resourceSlug: string
  serviceBuffers?: ServiceBuffers
  servicesSlug: string
  siblingItems?: ResolvedItem[]
  windowEnd: Date
  windowStart: Date
}): Promise<LoadedOccupancy> {
  const {
    blockingStatuses,
    excludeHoldToken,
    excludeReservationId,
    excludeStartedStatus,
    getExternalBusy,
    holdsSlug,
    payload,
    req,
    reservationSlug,
    resourceId,
    resourceSlug,
    servicesSlug,
    siblingItems,
    windowEnd,
    windowStart,
  } = params
  const trace = params.debug ?? NOOP_RESERVE_DEBUG

  // Fetch resource for quantity and capacity mode
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const resource = params.resource ?? await (payload.findByID as any)({
    id: resourceId,
    collection: resourceSlug,
    depth: 0,
    overrideAccess: true,
    req,
  })
  const quantity = (resource.quantity as number) ?? 1
  const capacityMode = ((resource.capacityMode as string) ?? 'per-reservation') as CapacityMode

  // Coarse superset fetch — precise per-item overlap is computed in memory below
  const coarseWhere = buildCoarseOverlapQuery({
    blockingStatuses,
    candidateEnd: windowEnd,
    candidateStart: windowStart,
    excludeReservationId,
    excludeStartedStatus,
    resourceId,
  })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { docs } = await (payload.find as any)({
    collection: reservationSlug,
    depth: 0,
    limit: 0,
    overrideAccess: true,
    req,
    where: coarseWhere,
  })

  trace.dbg('check', {
    blockingReservations: (docs as unknown[]).length,
    candidateEnd: windowEnd.toISOString(),
    candidateStart: windowStart.toISOString(),
    capacityMode,
    coarseWhere,
    quantity,
    resourceId,
  })

  // Per-call cache: fetch each distinct service's buffers at most once
  const bufferCache: ServiceBuffers = params.serviceBuffers ?? new Map()
  const bufferFor = async (
    serviceId: number | string | undefined,
  ): Promise<{ after: number; before: number }> => {
    const key = serviceId === undefined ? '' : String(serviceId)
    const cached = bufferCache.get(key)
    if (cached) {
      return cached
    }
    let result = { after: 0, before: 0 }
    if (serviceId !== undefined) {
      // Fail CLOSED (4.1.3). Until then every error here was swallowed, logged
      // only under `debug`, and replaced by zero buffers — cached for the rest
      // of the call — so a transient database error during the conflict check
      // silently let a back-to-back booking through the gap the neighbour's
      // buffer should have blocked (reported privately by an external
      // researcher). A check that cannot be completed must refuse, not guess.
      //
      // The one shape that still degrades is a service that no longer exists:
      // that is a dangling reference (only reachable past the delete guard via
      // `context.skipReservationHooks`), there is no buffer to apply, and
      // refusing every booking on the resource until the row is repaired helps
      // nobody. It is logged at warn level regardless of `debug`.
      let service: null | Record<string, unknown>
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        service = await (payload.findByID as any)({
          id: serviceId,
          collection: servicesSlug,
          depth: 0,
          disableErrors: true,
          overrideAccess: true,
          // Skip the resources join — internal logic never reads it, and without this
          // every service read becomes an aggregation with a $lookup.
          joins: false,
          req,
        })
      } catch (err) {
        trace.dbg('error', { err, serviceId, where: 'bufferFor' })
        payload.logger.error({
          err,
          msg: `payload-reserve: could not read service ${String(serviceId)} to apply its buffer times; refusing the availability check rather than checking without them`,
        })
        throw err
      }
      if (service) {
        result = {
          after: (service.bufferTimeAfter as number) ?? 0,
          before: (service.bufferTimeBefore as number) ?? 0,
        }
      } else {
        trace.dbg('error', { serviceId, where: 'bufferFor' })
        payload.logger.warn(
          `payload-reserve: a blocking reservation references service ${String(serviceId)}, which no longer exists; its buffer times are treated as 0`,
        )
      }
    }
    bufferCache.set(key, result)
    return result
  }

  // reservationOccupancies resolves each doc LENIENTLY (see its own doc
  // comment) — an inverted top-level window on a stored row skips parent
  // synthesis rather than throwing, so this never needs a try/catch: every
  // real items[] occupancy on the row still comes back.
  //
  // SEQUENTIAL, not Promise.all, and that is load-bearing. Each iteration can
  // reach `bufferFor` -> `payload.findByID` on the shared `req`, and this whole
  // function runs inside the booking's own transaction on the write path. A
  // MongoDB ClientSession cannot carry concurrent operations inside a
  // transaction: when two do collide, the loser's `count`/`findByID` calls
  // `killTransaction` from its own catch, which rolls back and clears the
  // transaction the enclosing create/delete owns, and the survivor then reports
  // `NoSuchTransaction` ("transaction number N does not match any in-progress
  // transactions"). Buffers are per-service and cached, so the loop is at most
  // one read per DISTINCT neighbouring service either way.
  const fetchedOccupancies: Occupancy[] = []
  for (const doc of docs as Array<Record<string, unknown>>) {
    fetchedOccupancies.push(
      ...(await reservationOccupancies({ bufferFor, capacityMode, reservation: doc, resourceId })),
    )
  }

  // Sibling items from the same booking (review A5) — expanded with the same
  // per-service buffers and capacity mode.
  const siblingOccupancies = siblingItems
    ? await itemsToOccupancies({ bufferFor, capacityMode, items: siblingItems, resourceId })
    : []

  // External busy (calendar sync etc.) — a synced calendar isn't unit-aware, so
  // an external event blocks the WHOLE resource (units = quantity), not one
  // unit. Fail-open: a resolver error must never block a real booking.
  let externalOccupancies: Occupancy[] = []
  if (getExternalBusy) {
    try {
      const intervals = await getExternalBusy({
        end: windowEnd,
        req,
        resourceId,
        start: windowStart,
      })
      externalOccupancies = intervals
        .map((iv) => ({
          blockedEnd: new Date(iv.end),
          blockedStart: new Date(iv.start),
          units: quantity,
        }))
        .filter((o) => !isNaN(o.blockedStart.getTime()) && !isNaN(o.blockedEnd.getTime()))
    } catch (err) {
      if (getExternalBusy.failClosed) {throw err}
      trace.dbg('error', { err, resourceId, where: 'getExternalBusy' })
      // Still fail-open by design, but never silently: a broken calendar sync
      // has to be visible before it causes a double booking.
      payload.logger.warn({
        err,
        msg: `payload-reserve: getExternalBusy failed for resource ${String(resourceId)}; external busy intervals are being ignored for this check`,
      })
      externalOccupancies = []
    }
  }

  // Unexpired slot holds occupy the resource exactly as a blocking reservation
  // does. Expiry is a read-time predicate rather than a TTL index so the
  // behaviour is identical on Mongo, Postgres and SQLite. `excludeHoldToken`
  // is the bearer converting their OWN hold into a booking — without it the
  // hold would block the very booking it was taken to protect.
  const holdOccupancies: Occupancy[] = []
  if (holdsSlug) {
    const holdWhere: Where = {
      and: [
        { resource: { equals: resourceId } },
        { expiresAt: { greater_than: new Date().toISOString() } },
        { startTime: { less_than: windowEnd.toISOString() } },
        { endTime: { greater_than: windowStart.toISOString() } },
        ...(excludeHoldToken ? [{ token: { not_equals: excludeHoldToken } }] : []),
      ],
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { docs: holdDocs } = await (payload.find as any)({
      collection: holdsSlug,
      depth: 0,
      limit: 0,
      overrideAccess: true,
      req,
      where: holdWhere,
    })

    // Sequential for the same reason the reservation loop above is: `bufferFor`
    // reads through the shared `req`, and concurrent operations on one MongoDB
    // session inside a transaction abort it.
    for (const hold of holdDocs as Array<Record<string, unknown>>) {
      // Expand by the held service's own buffers, so a hold reserves the same
      // real-world window the resulting booking will.
      const { after, before } = await bufferFor(hold.service as number | string | undefined)
      const { effectiveEnd, effectiveStart } = computeBlockedWindow(
        new Date(hold.startTime as string),
        new Date(hold.endTime as string),
        before,
        after,
      )
      holdOccupancies.push({
        blockedEnd: effectiveEnd,
        blockedStart: effectiveStart,
        units: capacityMode === 'per-guest' ? ((hold.guestCount as number) ?? 1) : 1,
      })
    }

    trace.dbg('check_holds', { activeHolds: holdOccupancies.length, resourceId })
  }

  return {
    capacityMode,
    occupancies: [
      ...fetchedOccupancies,
      ...siblingOccupancies,
      ...externalOccupancies,
      ...holdOccupancies,
    ],
    quantity,
    sources: {
      external: externalOccupancies.length,
      fetched: fetchedOccupancies.length,
      holds: holdOccupancies.length,
      sibling: siblingOccupancies.length,
    },
  }
}

/**
 * Why availability came back empty. Returned alongside the slots so an empty
 * result is diagnosable without turning on `debug`.
 *
 * `no_active_schedules` and `date_excepted` are deliberately absent: they are
 * per-resource `skip` traces inside a loop, not return points — they funnel
 * into `no_windows` — and stay debug-only.
 *
 * `window_too_short` is reachable only from the general (non-full-day) branch.
 */
export type EmptyReason =
  | 'all_slots_taken'
  | 'empty_intersection'
  | 'no_resource_ids'
  | 'no_windows'
  | 'resource_inactive'
  | 'service_inactive'
  | 'window_too_short'

type GetAvailableSlotsParams = {
  blockingStatuses: string[]
  date: Date | string
  /** Optional tracer — emits per-stage slot-generation lines when enabled. */
  debug?: ReserveDebug
  /** Skip the service/resource `active` short-circuits when explicitly `false`. */
  enforceActive?: boolean
  /**
   * A reservation to leave out of the occupancy count — the one being MOVED.
   * A reschedule that asks "which starts are on offer?" must not be told that
   * its own current window is taken, or no move shorter than the service
   * duration can ever be offered. Same contract as `checkAvailability`.
   */
  excludeReservationId?: number | string
  excludeStartedStatus?: string
  /** External busy resolver (calendar sync etc.) — intervals block the whole resource. */
  getExternalBusy?: GetExternalBusy
  guestCount?: number
  /**
   * Slug of the slot-holds collection; omit to ignore holds entirely.
   *
   * Load-bearing, not optional polish: without it every read-path caller
   * (`/reserve/availability`, `/reserve/slots`, the reservation form's slot
   * picker) advertises a held slot as FREE, and the customer who clicks it is
   * rejected by the write path — which DOES count holds — as a 409. Pass it
   * whenever `slotHolds.enabled`.
   */
  holdsSlug?: string
  payload: Payload
  req: PayloadRequest
  reservationSlug: string
  resourceId?: number | string
  resourceIds?: Array<number | string>
  resourceSlug: string
  scheduleSlug: string
  serviceId: number | string
  serviceSlug: string
  /** Restrict the result to this exact slot start on the same scheduling grid. */
  startTime?: Date
  timeZone?: string
}

export type Slot = { end: Date; start: Date }
export type AvailableSlots = { reason?: EmptyReason; slots: Slot[] }
type ResourceId = number | string
export type SlotService = {
  active?: boolean
  bufferTimeAfter?: number
  bufferTimeBefore?: number
  duration?: number
  durationType?: DurationType
}
type AvailabilityCache = {
  occupancies: Map<string, LoadedOccupancy>
  range: Slot
  resources: Map<string, null | ResourceSnapshot>
  schedules: Map<string, Array<Record<string, unknown>>>
  service?: SlotService
  serviceBuffers: ServiceBuffers
}
type GetAvailableSlotsForDaysParams = {
  /** Business day keys in YYYY-MM-DD format, spanning at most 90 calendar days. */
  dates: readonly string[]
  /** All resources in a group must be free. Groups are evaluated independently. */
  resourceGroups: readonly (readonly ResourceId[])[]
} & Omit<
  GetAvailableSlotsParams,
  'date' | 'resourceId' | 'resourceIds' | 'startTime'
>

export function availabilityDateRange(dates: readonly string[]): Slot | undefined {
  if (!dates.length) {
    return undefined
  }
  if (dates.some((date) => !isValidDayKey(date))) {
    throw new RangeError('Expected business dates in YYYY-MM-DD format')
  }

  const sortedDates = [...dates].sort()
  const dayMs = 86_400_000
  const firstDay = Date.parse(sortedDates[0])
  const lastDay = Date.parse(sortedDates[sortedDates.length - 1])
  if (lastDay - firstDay >= 90 * dayMs) {
    throw new RangeError('Slot dates must span at most 90 calendar days')
  }

  // Pad UTC bounds to cover all local schedule times regardless of offset.
  return { end: new Date(lastDay + 2 * dayMs), start: new Date(firstDay - dayMs) }
}

/**
 * Evaluate one service over several dates and alternative resource groups in a
 * single read. Days and group results follow the caller's order. Nothing is
 * cached across invocations or shared with reservation writes.
 */
export async function getAvailableSlotsForDays({
  dates,
  resourceGroups,
  ...params
}: GetAvailableSlotsForDaysParams): Promise<Array<{ date: string; groups: AvailableSlots[] }>> {
  const range = availabilityDateRange(dates)
  if (!range) {
    return []
  }
  const cache: AvailabilityCache = {
    occupancies: new Map(),
    range,
    resources: new Map(),
    schedules: new Map(),
    serviceBuffers: new Map(),
  }
  const days: Array<{ date: string; groups: AvailableSlots[] }> = []
  for (const date of dates) {
    const groups: AvailableSlots[] = []
    for (const ids of resourceGroups) {
      groups.push(await calculateAvailableSlots({ ...params, date, resourceIds: [...ids] }, cache))
    }
    days.push({ date, groups })
  }
  return days
}

export function getAvailableSlots(params: GetAvailableSlotsParams): Promise<AvailableSlots> {
  return calculateAvailableSlots(params)
}

async function calculateAvailableSlots(
  params: GetAvailableSlotsParams,
  cache?: AvailabilityCache,
): Promise<AvailableSlots> {
  const {
    blockingStatuses,
    date,
    debug,
    enforceActive,
    excludeReservationId,
    excludeStartedStatus,
    getExternalBusy,
    guestCount,
    holdsSlug,
    payload,
    req,
    reservationSlug,
    resourceId,
    resourceIds,
    resourceSlug,
    scheduleSlug,
    serviceId,
    serviceSlug,
    startTime,
    timeZone,
  } = params

  const tz = timeZone ?? 'UTC'

  // Resolve the set of resources to intersect (single-resource callers still work)
  const ids =
    resourceIds && resourceIds.length > 0
      ? resourceIds
      : resourceId !== undefined
        ? [resourceId]
        : []

  const trace = (debug ?? NOOP_RESERVE_DEBUG).child({ resourceIds: ids, serviceId })
  trace.dbg('input', {
    date: date instanceof Date ? date.toISOString() : date,
    guestCount: guestCount ?? 1,
    timeZone: tz,
  })

  if (ids.length === 0) {
    trace.dbg('empty', { reason: 'no_resource_ids' })
    return { reason: 'no_resource_ids', slots: [] }
  }

  // 1. Service for duration + buffer times (from the primary service)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const service: SlotService = cache?.service ?? await (payload.findByID as any)({
    id: serviceId,
    collection: serviceSlug,
    depth: 0,
    overrideAccess: true,
    // Skip the resources join — internal logic never reads it, and without this
    // every service read becomes an aggregation with a $lookup.
    joins: false,
    req,
  })

  if (cache && !cache.service) {
    cache.service = service
    cache.serviceBuffers.set(String(serviceId), {
      after: service.bufferTimeAfter ?? 0,
      before: service.bufferTimeBefore ?? 0,
    })
  }
  if (enforceActive !== false && service?.active === false) {
    trace.dbg('empty', { reason: 'service_inactive', serviceId })
    return { reason: 'service_inactive', slots: [] }
  }

  const duration = service.duration ?? 60
  const bufferBefore = service.bufferTimeBefore ?? 0
  const bufferAfter = service.bufferTimeAfter ?? 0
  const durationType = service.durationType ?? 'fixed'
  trace.dbg('service', { bufferAfter, bufferBefore, duration, durationType })

  // 2. Per resource: fetch schedules and resolve to windows. A resource with >=1
  //    schedule is "schedule-bearing" and constrains time; a resource with zero
  //    schedules is capacity-only and contributes no time windows.
  const scheduleBearingWindowLists: Array<Array<{ end: Date; start: Date }>> = []
  for (const rid of ids) {
    const key = String(rid)
    // This read exists solely to feed the active check below — skip it
    // entirely when enforceActive is off so an opted-out consumer doesn't pay
    // for a findByID whose result is never read.
    if (enforceActive !== false) {
      const resourceDoc: null | ResourceSnapshot | undefined = cache?.resources.has(key)
        ? cache.resources.get(key)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        : await (payload.findByID as any)({
            id: rid,
            collection: resourceSlug,
            depth: 0,
            overrideAccess: true,
            // Skip the resource joins; capacity and active status are scalar fields.
            joins: false,
            req,
          }).catch(() => null)
      cache?.resources.set(key, resourceDoc ?? null)
      if (resourceDoc?.active === false) {
        trace.dbg('empty', { reason: 'resource_inactive', resourceId: rid })
        return { reason: 'resource_inactive', slots: [] }
      }
    }

    const scheduleWhere = { and: [{ resource: { equals: rid } }, { active: { equals: true } }] }
    const schedules: Array<Record<string, unknown>> = cache?.schedules.get(key)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ?? (await (payload.find as any)({
        collection: scheduleSlug,
        depth: 0,
        limit: 100,
        overrideAccess: true,
        req,
        where: scheduleWhere,
      })).docs
    cache?.schedules.set(key, schedules)
    trace.dbg('schedules', {
      activeFlags: schedules.map((schedule) => schedule.active),
      resourceId: rid,
      rowsFound: schedules.length,
      scheduleWhere,
    })
    const windows = resourceWindowsForDay(schedules, date, tz, trace, rid)
    if (windows) {scheduleBearingWindowLists.push(windows)}
  }

  const timeRanges = groupTimeRanges(scheduleBearingWindowLists, trace)
  if (typeof timeRanges === 'string') {
    return { reason: timeRanges, slots: [] }
  }

  const effectiveDuration = getSlotDuration(durationType, duration, tz)
  trace.dbg('sizing', { effectiveDuration, stepSize: Math.min(effectiveDuration, 15) })

  // For a selected appointment read only the buffered candidate window.
  // Full-day slots use their schedule's end, which can differ between ranges.
  const selectedStart = durationType === 'full-day' ? undefined : startTime
  const dayStart = addMinutes(
    selectedStart ?? new Date(Math.min(...timeRanges.map((r) => r.start.getTime()))),
    -bufferBefore,
  )
  const dayEnd = addMinutes(
    selectedStart
      ? addMinutes(selectedStart, effectiveDuration)
      : new Date(Math.max(...timeRanges.map((r) => r.end.getTime()))),
    bufferAfter,
  )
  const loaded = new Map<string, LoadedOccupancy>()
  const preload = async (rid: number | string): Promise<LoadedOccupancy> => {
    const key = String(rid)
    let hit = loaded.get(key)
    if (!hit) {
      let occupancy = cache?.occupancies.get(key)
      if (!occupancy) {
        occupancy = await loadOccupancy({
          blockingStatuses,
          debug: trace,
          excludeReservationId,
          excludeStartedStatus,
          getExternalBusy,
          holdsSlug,
          payload,
          req,
          reservationSlug,
          resource: cache?.resources.get(key) ?? undefined,
          resourceId: rid,
          resourceSlug,
          serviceBuffers: cache?.serviceBuffers,
          servicesSlug: serviceSlug,
          windowEnd: cache ? addMinutes(cache.range.end, bufferAfter) : dayEnd,
          windowStart: cache ? addMinutes(cache.range.start, -bufferBefore) : dayStart,
        })
        cache?.occupancies.set(key, occupancy)
      }
      // Only scan occupancies that can touch a candidate on this day.
      hit = cache
        ? {
            ...occupancy,
            occupancies: occupancy.occupancies.filter(
              ({ blockedEnd, blockedStart }) => blockedStart < dayEnd && blockedEnd > dayStart,
            ),
          }
        : occupancy
      loaded.set(key, hit)
    }
    return hit
  }

  // Helper: a window is available only if EVERY required resource is free
  const allAvailable = async (
    start: Date,
    end: Date,
    bBefore: number,
    bAfter: number,
  ): Promise<boolean> => {
    for (const rid of ids) {
      const result = await checkAvailability({
        blockingStatuses,
        bufferAfter: bAfter,
        bufferBefore: bBefore,
        debug: trace,
        endTime: end,
        excludeReservationId,
        excludeStartedStatus,
        getExternalBusy,
        guestCount: guestCount ?? 1,
        holdsSlug,
        payload,
        preloaded: await preload(rid),
        req,
        reservationSlug,
        resourceId: rid,
        resourceSlug,
        servicesSlug: serviceSlug,
        startTime: start,
      })
      if (!result.available) {
        return false
      }
    }
    return true
  }

  const slots: Slot[] = []
  let candidatesGenerated = 0
  for (const candidate of slotCandidates(timeRanges, effectiveDuration, durationType, startTime)) {
    candidatesGenerated++
    if (await allAvailable(candidate.start, candidate.end, candidate.before ?? bufferBefore, candidate.after ?? bufferAfter)) {
      slots.push({ end: candidate.end, start: candidate.start })
    }
  }
  return slotResult(slots, candidatesGenerated, durationType, trace)
}

/** Undefined = capacity-only; [] = a schedule constrains this resource to no time. */
function resourceWindowsForDay(
  schedules: readonly Record<string, unknown>[], date: Date | string, tz: string,
  trace = NOOP_RESERVE_DEBUG, rid?: ResourceId,
): Slot[] | undefined {
  if (schedules.length === 0) {
    trace.dbg('skip', { reason: 'no_active_schedules', resourceId: rid, rowsFound: 0 })
    return undefined
  }
  // A11: an exception on ANY of the resource's schedules makes the whole
  // resource unavailable that day — not just the schedule it's recorded on.
  let matched: { exception: unknown; scheduleId: unknown } | undefined
  for (const s of schedules) {
    const exs = (s.exceptions as Array<{ date: string; endDate?: string }> | undefined) ?? []
    if (isExceptionDate(date, exs, tz)) {
      matched = { exception: exs.find((e) => isExceptionDate(date, [e], tz)), scheduleId: s.id }
      break
    }
  }
  if (matched) {
    trace.dbg('skip', {
      matchedException: matched.exception,
      reason: 'date_excepted',
      resourceId: rid,
      scheduleId: matched.scheduleId,
    })
    return []
  }
  const windows: Array<{ end: Date; start: Date }> = []
  for (const schedule of schedules) {
    windows.push(
      ...resolveScheduleForDate(
        schedule as unknown as Parameters<typeof resolveScheduleForDate>[0],
        date,
        tz,
      ),
    )
  }
  trace.dbg('windows', {
    resourceId: rid,
    windowCount: windows.length,
    windows: windows.map((w) => ({ end: w.end.toISOString(), start: w.start.toISOString() })),
    windowsEmpty: windows.length === 0,
  })
  return windows
}

function groupTimeRanges(scheduleBearingWindowLists: Slot[][], trace = NOOP_RESERVE_DEBUG): EmptyReason | Slot[] {
  // No resource constrains time → no basis for generating slots
  if (scheduleBearingWindowLists.length === 0) {
    trace.dbg('empty', { reason: 'no_windows' })
    return 'no_windows'
  }

  // 3. Intersect all schedule-bearing window lists
  let timeRanges = scheduleBearingWindowLists[0]
  for (let i = 1; i < scheduleBearingWindowLists.length; i++) {
    timeRanges = intersectIntervals(timeRanges, scheduleBearingWindowLists[i])
  }
  if (timeRanges.length === 0) {
    trace.dbg('empty', {
      perResourceWindows: scheduleBearingWindowLists.map((list) =>
        list.map((w) => ({ end: w.end.toISOString(), start: w.start.toISOString() })),
      ),
      reason: 'empty_intersection',
    })
    return 'empty_intersection'
  }

  return timeRanges
}

function getSlotDuration(durationType: DurationType, duration: number, tz: string): number {
  // NOTE: epoch-trick sizing is only meaningful for fixed/flexible durations.
  // full-day services return early via the range-as-slot branch below and never
  // consume slotDuration — keep it that way if reordering this function.
  const { endTime: slotEndOffset } = computeEndTime({
    durationType,
    serviceDuration: duration,
    startTime: new Date(0),
    timeZone: tz,
  })
  const slotDuration = Math.round(slotEndOffset.getTime() / 60_000)
  return durationType === 'fixed' ? duration : slotDuration
}

function* slotCandidates(
  ranges: readonly Slot[], duration: number, durationType: DurationType, startTime?: Date,
): Generator<{ after?: number; before?: number } & Slot> {
  if (durationType === 'full-day') {
    for (const range of ranges) {
      if (!startTime || range.start.getTime() === startTime.getTime()) {
        yield { ...range, after: 0, before: 0 }
      }
    }
    return
  }

  const step = Math.min(duration, 15) * 60_000
  if (!(step > 0)) {return}
  for (const range of ranges) {
    if (startTime) {
      const offset = startTime.getTime() - range.start.getTime()
      if (offset < 0 || offset % step !== 0) {continue}
    }
    for (let start = startTime ?? range.start; ; start = new Date(start.getTime() + step)) {
      const end = addMinutes(start, duration)
      if (end > range.end) {break}
      yield { end, start: new Date(start) }
      if (startTime) {break}
    }
  }
}

function slotResult(
  slots: Slot[], candidatesGenerated: number, durationType: DurationType, trace = NOOP_RESERVE_DEBUG,
): AvailableSlots {
  trace.dbg('result', {
    candidatesAvailable: slots.length,
    candidatesGenerated,
    durationType,
    returnedCount: slots.length,
  })
  const reason = candidatesGenerated === 0 && durationType !== 'full-day' ? 'window_too_short' : 'all_slots_taken'
  return slots.length ? { slots } : { reason, slots }
}

export type AvailabilitySnapshot = {
  dates: readonly string[]
  resources: ReadonlyMap<string, {
    occupancies: readonly Occupancy[]
    schedules: readonly Record<string, unknown>[]
  } & ResourceSnapshot>
  service: SlotService
}

/** Generate day/group results without Payload. Share schedule and capacity work
 * for resources (e.g. a required room) that occur in more than one group. */
export function calculateSlotsFromSnapshot(
  { dates, resources, service }: AvailabilitySnapshot,
  resourceGroups: readonly (readonly ResourceId[])[],
  { guestCount = 1, timeZone = 'UTC' }: { guestCount?: number; timeZone?: string } = {},
): Array<{ date: string; groups: AvailableSlots[] }> {
  const durationType = service.durationType ?? 'fixed'
  const duration = getSlotDuration(durationType, service.duration ?? 60, timeZone)
  const empty = (reason: EmptyReason): AvailableSlots => ({ reason, slots: [] })
  return dates.map((date) => {
    const day = availabilityDateRange([date])!
    const rangeStart = addMinutes(day.start, -(service.bufferTimeBefore ?? 0))
    const rangeEnd = addMinutes(day.end, service.bufferTimeAfter ?? 0)
    const perResource = new Map([...resources].map(([key, resource]) => {
      const occupancies = resource.occupancies.filter(({ blockedEnd, blockedStart }) =>
        blockedStart < rangeEnd && blockedEnd > rangeStart,
      )
      const windows = resourceWindowsForDay(resource.schedules, date, timeZone)
      const capacityMode = resource.capacityMode ?? 'per-reservation'
      // Cache within this calculation only. Groups can have different grids
      // or full-day ends, so key by both candidate boundaries.
      const checked = new Map<string, boolean>()
      return [key, { ...resource, available: (start: Date, end: Date) => {
        const candidate = `${start.getTime()}:${end.getTime()}`
        let available = checked.get(candidate)
        if (available === undefined) {
          available = peakUnits(occupancies, start, end) + unitsFor(capacityMode, guestCount) <= (resource.quantity ?? 1)
          checked.set(candidate, available)
        }
        return available
      }, windows }] as const
    }))
    const groups = resourceGroups.map((ids) => {
      if (!ids.length) {return empty('no_resource_ids')}
      if (service.active === false) {return empty('service_inactive')}
      const windows: Slot[][] = []
      for (const id of ids) {
        const resource = perResource.get(String(id))
        if (!resource || resource.active === false) {return empty('resource_inactive')}
        if (resource.windows) {windows.push(resource.windows)}
      }
      const ranges = groupTimeRanges(windows)
      if (typeof ranges === 'string') {return empty(ranges)}
      const slots: Slot[] = []
      let generated = 0
      for (const candidate of slotCandidates(ranges, duration, durationType)) {
        generated++
        const { effectiveEnd, effectiveStart } = computeBlockedWindow(
          candidate.start, candidate.end, candidate.before ?? service.bufferTimeBefore ?? 0, candidate.after ?? service.bufferTimeAfter ?? 0,
        )
        if (ids.every((id) => perResource.get(String(id))!.available(effectiveStart, effectiveEnd))) {
          slots.push({ end: candidate.end, start: candidate.start })
        }
      }
      return slotResult(slots, generated, durationType)
    })
    return { date, groups }
  })
}
