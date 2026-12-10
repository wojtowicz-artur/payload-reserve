'use client'
import type { DateFieldClientProps } from 'payload'

import { FieldLabel, useConfig, useField, useFormFields, useTranslation } from '@payloadcms/ui'
import { useQuery } from '@tanstack/react-query'
import React, { useId, useState } from 'react'

import type { PluginT } from '../../translations/index.js'

import { safeLocale } from '../../utilities/adminLocale.js'
import { classMap } from '../../utilities/classMap.js'
import { AvailabilityQueryProvider } from '../availability/AvailabilityQueryProvider.js'
import { slotAvailabilityOptions } from '../availability/queries.js'
import './AvailabilityTimeField.css'

const styles = classMap('reserve-time-field')

function extractId(value: unknown): string {
  const id = typeof value === 'object' && value !== null ? (value as { id?: unknown }).id : value
  return typeof id === 'string' || typeof id === 'number' ? String(id) : ''
}

/** `locale` = the admin language, so server and client render the same text. */
const fmt = (iso: string, locale: string) =>
  new Date(iso).toLocaleString(locale, {
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    month: 'short',
  })

const pad = (n: number) => String(n).padStart(2, '0')
/** Local YYYY-MM-DD for the date picker (not UTC). */
const toLocalDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
/** Local YYYY-MM-DDTHH:mm for a `datetime-local` input (browsers treat it as local). */
const toLocalInput = (d: Date) => `${toLocalDay(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`

export const AvailabilityTimeField: React.FC<DateFieldClientProps> = (props) => (
  <AvailabilityQueryProvider>
    <AvailabilityTimeFieldContent {...props} />
  </AvailabilityQueryProvider>
)

function AvailabilityTimeFieldContent({ field, path: pathProp }: DateFieldClientProps) {
  const inputId = useId()
  const fieldPath = pathProp ?? field?.name ?? 'startTime'
  const { config } = useConfig()
  const { i18n, t: _t } = useTranslation()
  const t = _t as PluginT
  const locale = safeLocale(i18n.language)
  const { setValue, value } = useField<string>({ path: fieldPath })

  const service = useFormFields(([fields]) => fields?.service?.value)
  const resource = useFormFields(([fields]) => fields?.resource?.value)

  const [day, setDay] = useState<string>(() =>
    value ? toLocalDay(new Date(value)) : toLocalDay(new Date()),
  )

  const serviceId = extractId(service)
  const resourceId = extractId(resource)
  const apiBase = `${config.serverURL ?? ''}${config.routes.api}`

  const { data: slots = [], isError, isFetching, refetch } = useQuery(
    slotAvailabilityOptions(apiBase, resourceId, serviceId, day),
  )

  if (!serviceId || !resourceId) {
    return (
      <div className={styles.wrapper}>
        <FieldLabel htmlFor={inputId} label={field?.label} path={fieldPath} />
        <input
          className={styles.fallback}
          id={inputId}
          onChange={(e) => setValue(e.target.value ? new Date(e.target.value).toISOString() : '')}
          type="datetime-local"
          value={value ? toLocalInput(new Date(value)) : ''}
        />
        <p className={styles.hint}>{t('reservation:pickPrompt')}</p>
      </div>
    )
  }

  return (
    <div className={styles.wrapper}>
      <FieldLabel htmlFor={inputId} label={field?.label} path={fieldPath} />
      <input className={styles.day} id={inputId} onChange={(e) => setDay(e.target.value)} type="date" value={day} />
      {isFetching ? (
        <p className={styles.hint} role="status">{t('reservation:pickLoading')}</p>
      ) : isError ? (
        <p className={styles.hint} role="status">
          {t('reservation:availabilityLoadError')}{' '}
          <button onClick={() => void refetch()} type="button">
            {t('reservation:availabilityRetry')}
          </button>
        </p>
      ) : slots.length === 0 ? (
        <p className={styles.hint}>{t('reservation:pickNone')}</p>
      ) : (
        <div className={styles.slots}>
          {slots.map((s) => (
            <button
              className={value === s.start ? `${styles.slot} ${styles.selected}` : styles.slot}
              key={s.start}
              onClick={() => setValue(s.start)}
              type="button"
            >
              {fmt(s.start, locale)}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
