'use client'

import { useAuth, useConfig } from '@payloadcms/ui'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createContext, type ReactNode, useContext, useState } from 'react'

import { readCookie } from '../../utilities/tenantFilter.js'

const AvailabilityScope = createContext<null | string>(null)

function LocalQueryProvider({ children, scope }: { children: ReactNode; scope: string }) {
  const [client] = useState(
    () => new QueryClient({
      defaultOptions: {
        queries: { gcTime: 120_000, retry: false, staleTime: 15_000 },
      },
    }),
  )
  return (
    <AvailabilityScope.Provider value={scope}>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </AvailabilityScope.Provider>
  )
}

/** No shared process or host-app cache. The calendar and its drawer may share one client. */
export function AvailabilityQueryProvider({ children }: { children: ReactNode }) {
  const inheritedScope = useContext(AvailabilityScope)
  const { config } = useConfig()
  const { user } = useAuth()
  const tenantConfig = config.admin?.custom?.reservationTenant as { cookieName?: string } | undefined
  const tenantId = typeof document === 'undefined'
    ? null
    : readCookie(document.cookie, tenantConfig?.cookieName ?? 'payload-tenant')
  const scope = JSON.stringify([config.serverURL, config.routes.api, user?.collection, user?.id, tenantId])

  return inheritedScope === scope ? children : (
    <LocalQueryProvider key={scope} scope={scope}>{children}</LocalQueryProvider>
  )
}
