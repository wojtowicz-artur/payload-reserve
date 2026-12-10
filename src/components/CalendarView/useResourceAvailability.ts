'use client'

import { useAuth } from '@payloadcms/ui'
import { useQuery } from '@tanstack/react-query'

import { AvailabilityReadError, resourceAvailabilityOptions } from '../availability/queries.js'

/** Availability for exactly this resource and range; never carry data over to a different grid. */
export function useResourceAvailability(
  apiBase: string,
  resourceId: string | undefined,
  rangeStart: Date,
  rangeEnd: Date,
) {
  const { user } = useAuth()
  const query = useQuery({
    ...resourceAvailabilityOptions(apiBase, resourceId ?? '', rangeStart.toISOString(), rangeEnd.toISOString()),
    enabled: Boolean(user && resourceId),
  })
  const clientError = query.error instanceof AvailabilityReadError && query.error.status < 500
  return { data: user && !clientError ? query.data : undefined, isError: query.isError, refetch: query.refetch }
}
