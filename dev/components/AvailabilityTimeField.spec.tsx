import type { DateFieldClientProps } from 'payload'

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { AvailabilityTimeField } from '../../src/components/AvailabilityTimeField/index.js'
import { makeT } from './testUtils/pluginT.js'

const mocks = vi.hoisted(() => ({
  fields: { resource: { value: '' }, service: { value: 'svc' } },
  setValue: vi.fn(),
}))

vi.mock('@payloadcms/ui', () => ({
  FieldLabel: ({ htmlFor, label }: { htmlFor: string; label: string }) => <label htmlFor={htmlFor}>{label}</label>,
  // These stubs replace Payload hooks but don't call any hooks themselves.
  /* eslint-disable @eslint-react/hooks-extra/no-redundant-custom-hook */
  useAuth: () => ({ user: { id: 'staff', collection: 'users' } }),
  useConfig: () => ({ config: { routes: { api: '/api' } } }),
  useField: () => ({ setValue: mocks.setValue, value: '2026-04-04T12:00:00Z' }),
  useFormFields: (select: (state: [typeof mocks.fields]) => unknown) => select([mocks.fields]),
  useTranslation: () => ({ i18n: { language: 'en' }, t: makeT() }),
  /* eslint-enable @eslint-react/hooks-extra/no-redundant-custom-hook */
}))

const fieldProps = { field: { name: 'startTime', label: 'Start time' } } as DateFieldClientProps
const start = '2026-04-06T09:00:00Z'
const slots = { slots: [{ end: '2026-04-06T10:00:00Z', start }] }

afterEach(() => {
  mocks.fields.resource.value = ''
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('waits for prerequisites, aborts an obsolete day, and reuses a fresh result when returning to it', async () => {
  let obsolete: AbortSignal | undefined
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url.includes('date=2026-04-06')) {
      return Promise.resolve(Response.json(slots))
    }
    obsolete = init?.signal ?? undefined
    return new Promise<Response>(() => {})
  })
  vi.stubGlobal('fetch', fetchMock)
  const { rerender } = render(<AvailabilityTimeField {...fieldProps} />)
  expect(screen.getByLabelText('Start time')).toHaveAttribute('type', 'datetime-local')
  expect(fetchMock).not.toHaveBeenCalled()

  mocks.fields.resource.value = 'r1'
  rerender(<AvailabilityTimeField {...fieldProps} />)
  const day = screen.getByLabelText('Start time')
  await waitFor(() => expect(obsolete?.aborted).toBe(false))
  fireEvent.change(day, { target: { value: '2026-04-06' } })
  fireEvent.click(await screen.findByRole('button'))
  expect(obsolete?.aborted).toBe(true)
  expect(mocks.setValue).toHaveBeenCalledWith(start)

  fireEvent.change(day, { target: { value: '2026-04-07' } })
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
  fireEvent.change(day, { target: { value: '2026-04-06' } })
  expect(await screen.findByRole('button')).toBeVisible()
  expect(fetchMock).toHaveBeenCalledTimes(3)
})

it('shows a retryable failure instead of reporting a server error as no slots', async () => {
  mocks.fields.resource.value = 'r1'
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: 'unavailable' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ slots: [] }))
  vi.stubGlobal('fetch', fetchMock)
  render(<AvailabilityTimeField {...fieldProps} />)

  expect(await screen.findByText('Could not load availability.')).toBeVisible()
  expect(screen.queryByText('No available times for this day.')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('No available times for this day.')).toBeVisible()
  expect(fetchMock).toHaveBeenCalledTimes(2)
})
