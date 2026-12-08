'use client'

import * as DateTime from 'effect/DateTime'
import React, { useEffect, useId, useRef, useState } from 'react'

import type { ResourceOption } from '../shared/types.js'

import { instantAtHour } from '../../utilities/calendarGrid.js'
import { addDaysToDayKey, combineDayKeyAndTime } from '../../utilities/timezoneUtils.js'

type Mode = 'block' | 'choose' | 'list'
type Block = {
  endTime: string
  id: number | string
  reason?: string
  resource: number | string
  startTime: string
}

const text = {
  en: {
    block: 'Block time',
    choose: 'Calendar actions',
    close: 'Close',
    create: 'New appointment',
    delete: 'Remove',
    empty: 'No blocks on this day.',
    end: 'End',
    failure: 'Could not save your change. Try again.',
    invalid: 'Choose valid start and end times.',
    list: 'Time blocks',
    loading: 'Loading…',
    reason: 'Reason (optional)',
    resource: 'Resource',
    save: 'Save block',
    select: 'Choose a resource',
    start: 'Start',
  },
  pl: {
    block: 'Zablokuj czas',
    choose: 'Akcje kalendarza',
    close: 'Zamknij',
    create: 'Nowa wizyta',
    delete: 'Usuń',
    empty: 'Brak blokad w tym dniu.',
    end: 'Do',
    failure: 'Nie udało się zapisać zmiany. Spróbuj ponownie.',
    invalid: 'Wybierz prawidłowy początek i koniec.',
    list: 'Blokady czasu',
    loading: 'Ładowanie…',
    reason: 'Powód (opcjonalnie)',
    resource: 'Zasób',
    save: 'Zapisz blokadę',
    select: 'Wybierz zasób',
    start: 'Od',
  },
}

function localTime(value: string, timeZone: string) {
  const zoned = DateTime.setZoneNamedUnsafe(DateTime.makeUnsafe(value), timeZone)
  const { hour, minute } = DateTime.toParts(zoned)
  return `${DateTime.formatIsoDate(zoned)}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

function instant(value: string, timeZone: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) {
    throw new Error('Invalid local time')
  }
  return DateTime.makeUnsafe(combineDayKeyAndTime(value.slice(0, 10), value.slice(11), timeZone, 'reject'))
}

function instantString(value: DateTime.Utc) {
  return DateTime.formatIso(value).replace(/\.000Z$/, 'Z')
}

function getEnd(start: string, minutes: number, timeZone: string) {
  try {
    return localTime(instantString(DateTime.add(instant(start, timeZone), { minutes })), timeZone)
  } catch {
    return ''
  }
}

export function TimeBlocksDialog({
  apiUrl,
  initial,
  locale,
  onClose,
  onNewVisit,
  onSaved,
  resources,
  timeZone,
}: {
  apiUrl: string
  initial: { mode: 'choose' | 'list'; resource: string; startAt: string }
  locale: string
  onClose(): void
  onNewVisit(): void
  onSaved(): void
  resources: ResourceOption[]
  timeZone: string
}) {
  const ui = locale.startsWith('pl') ? text.pl : text.en
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const titleId = useId()
  const [mode, setMode] = useState<Mode>(initial.mode)
  const [resource, setResource] = useState(initial.resource)
  const [start, setStart] = useState(() => localTime(initial.startAt, timeZone))
  const [end, setEnd] = useState(() => getEnd(start, 30, timeZone))
  const [reason, setReason] = useState('')
  const [blocks, setBlocks] = useState<Block[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const day = localTime(initial.startAt, timeZone).slice(0, 10)
  const timeFormatter = new Intl.DateTimeFormat(locale, {
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
  })

  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  useEffect(() => {
    title.current?.focus()
  }, [mode])

  useEffect(() => {
    if (mode !== 'list') {
      return
    }
    const controller = new AbortController()
    const params = new URLSearchParams({
      depth: '0',
      pagination: 'false',
      sort: 'startTime',
      'where[endTime][greater_than]': instantAtHour(day, 0, timeZone).toISOString(),
      'where[startTime][less_than]': instantAtHour(
        addDaysToDayKey(day, 1),
        0,
        timeZone,
      ).toISOString(),
      ...(initial.resource ? { 'where[resource][equals]': initial.resource } : {}),
    })
    void fetch(`${apiUrl}?${params}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error('Blocks unavailable')
        }
        const result = (await response.json()) as { docs: Block[] }
        if (!controller.signal.aborted) {
          setBlocks(result.docs)
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setBlocks([])
          setError(ui.failure)
        }
      })
    return () => controller.abort()
  }, [apiUrl, day, initial.resource, mode, timeZone, ui.failure])

  async function save(event: React.FormEvent) {
    event.preventDefault()
    if (busy) {
      return
    }
    const selectedResource = resources.find(({ id }) => String(id) === resource)
    if (!selectedResource) {
      setError(ui.select)
      return
    }
    setError('')
    let startTime: string
    let endTime: string
    try {
      startTime = instantString(instant(start, timeZone))
      endTime = instantString(instant(end, timeZone))
      if (Date.parse(endTime) <= Date.parse(startTime)) {
        throw new Error('Invalid period')
      }
    } catch {
      setError(ui.invalid)
      return
    }
    setBusy(true)
    try {
      const response = await fetch(apiUrl, {
        body: JSON.stringify({
          endTime,
          reason: reason.trim() || undefined,
          resource: selectedResource.id,
          startTime,
        }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      })
      if (!response.ok) {
        const result = (await response.json()) as {
          errors?: { data?: { errors?: { message?: string }[] } }[]
        }
        setError(result.errors?.[0]?.data?.errors?.[0]?.message ?? ui.failure)
        return
      }
      onSaved()
      dialog.current?.close()
    } catch {
      setError(ui.failure)
    } finally {
      setBusy(false)
    }
  }

  async function remove(id: Block['id']) {
    if (busy) {
      return
    }
    setBusy(true)
    setError('')
    try {
      const response = await fetch(`${apiUrl}/${encodeURIComponent(id)}`, { method: 'DELETE' })
      if (!response.ok) {
        throw new Error('Delete rejected')
      }
      setBlocks((previous) => previous?.filter((block) => block.id !== id) ?? [])
      onSaved()
    } catch {
      setError(ui.failure)
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog
      aria-labelledby={titleId}
      className="reserve-time-block-dialog"
      onCancel={(event) => {
        if (busy) {
          event.preventDefault()
        }
      }}
      onClose={onClose}
      ref={dialog}
    >
      <header>
        <h2 id={titleId} ref={title} tabIndex={-1}>
          {ui[mode]}
        </h2>
        <button disabled={busy} onClick={() => dialog.current?.close()} type="button">
          {ui.close}
        </button>
      </header>
      {mode === 'choose' && (
        <div className="reserve-time-block-actions">
          <button onClick={onNewVisit} type="button">
            {ui.create}
          </button>
          <button onClick={() => setMode('block')} type="button">
            {ui.block}
          </button>
        </div>
      )}
      {mode === 'block' && (
        <form onSubmit={save}>
          <fieldset disabled={busy}>
            <label>
              {ui.resource}
              <select
                onChange={(event) => setResource(event.target.value)}
                required
                value={resource}
              >
                <option value="">{ui.select}</option>
                {resources.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {ui.start}
              <input
                onChange={(event) => {
                  setStart(event.target.value)
                  setEnd(getEnd(event.target.value, 30, timeZone))
                }}
                required
                type="datetime-local"
                value={start}
              />
            </label>
            <div className="reserve-time-block-actions">
              {[15, 30, 60].map((minutes) => (
                <button
                  key={minutes}
                  onClick={() => setEnd(getEnd(start, minutes, timeZone))}
                  type="button"
                >
                  {minutes} min
                </button>
              ))}
            </div>
            <label>
              {ui.end}
              <input
                onChange={(event) => setEnd(event.target.value)}
                required
                type="datetime-local"
                value={end}
              />
            </label>
            <label>
              {ui.reason}
              <input
                maxLength={200}
                onChange={(event) => setReason(event.target.value)}
                value={reason}
              />
            </label>
            <button aria-busy={busy} className="reserve-time-block-primary" type="submit">
              {ui.save}
            </button>
          </fieldset>
        </form>
      )}
      {mode === 'list' &&
        (blocks?.length ? (
          <ul>
            {blocks.map((block) => (
              <li key={block.id}>
                <span>
                  <strong>
                    {timeFormatter.formatRange(new Date(block.startTime), new Date(block.endTime))}
                  </strong>
                  <span>
                    {resources.find((item) => String(item.id) === String(block.resource))?.name}
                  </span>
                  {block.reason && <span>{block.reason}</span>}
                </span>
                <button
                  disabled={busy}
                  onClick={() => {
                    void remove(block.id)
                  }}
                  type="button"
                >
                  {ui.delete}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p role="status">{blocks ? ui.empty : ui.loading}</p>
        ))}
      {error && <p role="alert">{error}</p>}
    </dialog>
  )
}
