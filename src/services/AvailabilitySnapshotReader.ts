import type { Payload, PayloadRequest } from 'payload'

import type { ExternalBusyInterval } from '../types.js'
import type { ResolvedItem } from '../utilities/resolveReservationItems.js'
import type { AvailabilitySnapshot, Occupancy, ResourceSnapshot, Slot, SlotService } from './AvailabilityService.js'

import { extractId, resolveReservationItems } from '../utilities/resolveReservationItems.js'
import { addMinutes } from '../utilities/slotUtils.js'
import { availabilityDateRange, bufferedOccupancy, coarseOccupancyWhere } from './AvailabilityService.js'

type ResourceId = number | string

/** A bulk resolver for external occupancy. Failures reject the snapshot read. */
export type GetExternalBusyForResources = (args: {
  req: PayloadRequest
  resourceIds: readonly ResourceId[]
} & Slot) => Promise<ReadonlyMap<string, readonly ExternalBusyInterval[]>>

export type ReadAvailabilitySnapshotParams = {
  blockingStatuses: string[]
  /** Business day keys in YYYY-MM-DD format, spanning at most 90 calendar days. */
  dates: readonly string[]
  decisionTime: Date
  excludeReservationId?: ResourceId
  excludeStartedStatus?: string
  getExternalBusyForResources?: GetExternalBusyForResources
  holdsSlug?: string
  payload: Payload
  req: PayloadRequest
  reservationSlug: string
  resourceIds: readonly ResourceId[]
  resourceSlug: string
  scheduleSlug: string
  serviceId: ResourceId
  serviceSlug: string
}

/** Read once per set of resources and date range. Only for read-only availability;
 * exact checks and writes must continue to read inside their transaction. */
export async function readAvailabilitySnapshot({
  dates, decisionTime, getExternalBusyForResources, holdsSlug, payload, req,
  reservationSlug, resourceIds, resourceSlug, scheduleSlug, serviceId, serviceSlug,
  ...status
}: ReadAvailabilitySnapshotParams): Promise<AvailabilitySnapshot> {
  if (req.transactionID != null) {
    throw new Error('Availability snapshots must be read outside a transaction')
  }
  const datesInRead = [...dates]
  const range = availabilityDateRange(datesInRead)
  const resources = new Map<string, {
    occupancies: Occupancy[]
    schedules: Record<string, unknown>[]
  } & ResourceSnapshot>()
  if (!range || !resourceIds.length) {
    return { dates: datesInRead, resources, service: {} }
  }

  const ids = [...new Map(resourceIds.map((id) => [String(id), id])).values()]
  const read = { depth: 0, overrideAccess: true, req } as const
  const query = { ...read, limit: 0, pagination: false } as const
  const [service, { docs: resourceDocs }, { docs: schedules }] = await Promise.all([
    payload.findByID({
      ...read, id: serviceId, collection: serviceSlug, joins: false,
    }) as Promise<SlotService>,
    payload.find({
      ...query, collection: resourceSlug, joins: false,
      select: { active: true, capacityMode: true, quantity: true },
      where: { id: { in: ids } },
    }),
    payload.find({
      ...query, collection: scheduleSlug,
      select: { exceptions: true, manualSlots: true, recurringSlots: true, resource: true, scheduleType: true },
      where: { active: { equals: true }, resource: { in: ids } },
    }),
  ])
  if (service.active === false) {
    return { dates: datesInRead, resources, service }
  }
  for (const resource of resourceDocs) {
    resources.set(String(resource.id), { ...(resource as ResourceSnapshot), occupancies: [], schedules: [] })
  }
  for (const schedule of schedules) {
    const resource = resources.get(String(extractId(schedule.resource)))
    // Match the single-resource scheduler's limit, but apply it per resource.
    if (resource && resource.schedules.length < 100) {resource.schedules.push(schedule)}
  }
  const activeIds = ids.filter((id) => {
    const resource = resources.get(String(id))
    return resource && resource.active !== false
  })
  if (!activeIds.length) {
    return { dates: datesInRead, resources, service }
  }

  const start = addMinutes(range.start, -(service.bufferTimeBefore ?? 0))
  const end = addMinutes(range.end, service.bufferTimeAfter ?? 0)
  const [{ docs: reservations }, { docs: holds }, external] = await Promise.all([
    payload.find({
      ...query, collection: reservationSlug,
      select: { endTime: true, guestCount: true, items: true, resource: true, service: true, startTime: true },
      where: coarseOccupancyWhere({ ...status, candidateEnd: end, candidateStart: start, decisionTime }, {
        or: [{ resource: { in: activeIds } }, { 'items.resource': { in: activeIds } }],
      }),
    }),
    holdsSlug ? payload.find({
      ...query, collection: holdsSlug,
      select: { endTime: true, guestCount: true, resource: true, service: true, startTime: true },
      where: {
        endTime: { greater_than: start.toISOString() }, expiresAt: { greater_than: decisionTime.toISOString() },
        resource: { in: activeIds }, startTime: { less_than: end.toISOString() },
      },
    }) : { docs: [] },
    getExternalBusyForResources?.({ end, req, resourceIds: activeIds, start }),
  ])

  // Resolve each stored reservation once. Its individual items can occupy
  // different resources at different times with different service buffers.
  const items = reservations.flatMap((reservation) => resolveReservationItems(reservation, { lenient: true }))
  for (const hold of holds) {
    const resource = extractId(hold.resource)
    if (resource !== undefined) {
      items.push({
        endTime: hold.endTime as string, guestCount: (hold.guestCount as number | undefined) ?? 1, resource,
        service: extractId(hold.service), startTime: hold.startTime as string,
      })
    }
  }
  const blockingItems = items.filter(({ endTime, resource }) => endTime && resources.has(String(resource)) &&
    resources.get(String(resource))?.active !== false)
  const buffers = (row: SlotService) => ({ after: row.bufferTimeAfter ?? 0, before: row.bufferTimeBefore ?? 0 })
  const serviceBuffers = new Map([[String(serviceId), buffers(service)]])
  const neighborIds = [...new Map(blockingItems.flatMap(({ service }) =>
    service !== undefined && !serviceBuffers.has(String(service)) ? [[String(service), service] as const] : [],
  )).values()]
  if (neighborIds.length) {
    const { docs } = await payload.find({
      ...query, collection: serviceSlug, joins: false,
      select: { bufferTimeAfter: true, bufferTimeBefore: true }, where: { id: { in: neighborIds } },
    })
    for (const doc of docs) {serviceBuffers.set(String(doc.id), buffers(doc as SlotService))}
    for (const id of neighborIds) {
      if (!serviceBuffers.has(String(id))) {
        payload.logger.warn(`payload-reserve: a blocking reservation references missing service ${String(id)}; its buffers are treated as 0`)
      }
    }
  }
  const addItem = (item: ResolvedItem) => {
    const resource = resources.get(String(item.resource))!
    const itemBuffers = serviceBuffers.get(String(item.service)) ?? { after: 0, before: 0 }
    resource.occupancies.push(bufferedOccupancy(item, itemBuffers, resource.capacityMode ?? 'per-reservation'))
  }
  for (const item of blockingItems) {addItem(item)}
  for (const [id, resource] of resources) {
    for (const interval of external?.get(id) ?? []) {
      const blockedEnd = new Date(interval.end)
      const blockedStart = new Date(interval.start)
      if (!isNaN(blockedStart.getTime()) && !isNaN(blockedEnd.getTime())) {
        resource.occupancies.push({ blockedEnd, blockedStart, units: resource.quantity ?? 1 })
      }
    }
  }
  return { dates: datesInRead, resources, service }
}
