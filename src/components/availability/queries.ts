import { queryOptions } from '@tanstack/react-query'

import type { ResourceAvailability } from '../../endpoints/resourceAvailability.js'

type Slot = { end: string; start: string }

export const availabilityKey = ['payload-reserve', 'availability'] as const

export class AvailabilityReadError extends Error {
  constructor(readonly status: number) {
    super(`Availability request failed (${status})`)
  }
}

async function readAvailability<T>(url: string, params: URLSearchParams, signal: AbortSignal): Promise<T> {
  const response = await fetch(`${url}?${params}`, { cache: 'no-store', signal })
  if (!response.ok) {
    throw new AvailabilityReadError(response.status)
  }
  return response.json() as Promise<T>
}

export function resourceAvailabilityOptions(apiBase: string, resource: string, start: string, end: string) {
  return queryOptions({
    enabled: Boolean(resource),
    queryFn: ({ signal }) => readAvailability<ResourceAvailability>(
      `${apiBase}/reserve/resource-availability`, new URLSearchParams({ end, resource, start }), signal,
    ),
    queryKey: [...availabilityKey, apiBase, 'resource', resource, start, end],
  })
}

export function slotAvailabilityOptions(apiBase: string, resource: string, service: string, date: string) {
  return queryOptions({
    enabled: Boolean(resource && service && date),
    queryFn: async ({ signal }) => {
      const { slots } = await readAvailability<{ slots: Slot[] }>(
        `${apiBase}/reserve/slots`, new URLSearchParams({ date, resource, service }), signal,
      )
      return slots
    },
    queryKey: [...availabilityKey, apiBase, 'slots', resource, service, date],
  })
}
