import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { TimeBlocksDialog } from '../../src/components/CalendarView/TimeBlocksDialog.js'

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
})
afterEach(() => vi.unstubAllGlobals())

function openBlock(timeZone = 'Europe/Warsaw', startAt = '2026-03-29T00:45:00Z') {
  render(<TimeBlocksDialog
    apiUrl="/api/blocks"
    initial={{ mode: 'choose', resource: '2', startAt }}
    locale="en"
    onClose={vi.fn()} onNewVisit={vi.fn()} onSaved={vi.fn()}
    resources={[{ id: 2, name: 'Ada' }]}
    timeZone={timeZone}
  />)
  fireEvent.click(screen.getByRole('button', { name: 'Block time' }))
}

it('adds elapsed minutes across DST and saves the same UTC wire format and native resource ID', async () => {
  const fetch = vi.fn().mockResolvedValue({ ok: true })
  vi.stubGlobal('fetch', fetch)
  openBlock()
  expect(screen.getByLabelText('Start')).toHaveValue('2026-03-29T01:45')
  expect(screen.getByLabelText('End')).toHaveValue('2026-03-29T03:15')
  fireEvent.click(screen.getByRole('button', { name: 'Save block' }))
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ endTime: '2026-03-29T01:15:00Z', resource: 2, startTime: '2026-03-29T00:45:00Z' })
})

it.each([
  ['Europe/Warsaw', '2026-03-29T02:30'],
  ['Europe/Warsaw', '2026-10-25T02:30'],
  ['Australia/Lord_Howe', '2026-10-04T02:15'],
  ['Australia/Lord_Howe', '2026-04-05T01:45'],
])('does not submit a nonexistent or ambiguous block in %s at %s', async (zone, start) => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  openBlock(zone)
  fireEvent.change(screen.getByLabelText('Start'), { target: { value: start } })
  fireEvent.change(screen.getByLabelText('End'), { target: { value: `${start.slice(0, 10)}T04:00` } })
  fireEvent.submit(screen.getByRole('button', { name: 'Save block' }).closest('form')!)
  expect(await screen.findByRole('alert')).toHaveTextContent('Choose valid start and end times.')
  expect(fetch).not.toHaveBeenCalled()
})
