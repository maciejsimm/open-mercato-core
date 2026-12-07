"use client"

import * as React from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { z } from 'zod'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { CrudForm, type CrudField } from '@open-mercato/ui/backend/CrudForm'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { isValidCadence, isValidTimeZone } from '../../../../lib/schedule-cadence'
import { SNAPSHOT_RETENTION_DEFAULT_DAYS, SNAPSHOT_RETENTION_MAX_DAYS } from '../../../../data/validators'
import { CadencePicker, DEFAULT_CADENCE } from '../../schedules/components/CadencePicker'
import { listTimeZones } from '../../schedules/components/cadence-text'

const snapshotNewSchema = z.object({
  reportId: z.string().uuid({ message: 'reports.snapshots.new.validation.report' }),
  name: z.string().trim().min(1).max(200),
  cadence: z.string().trim().refine(isValidCadence, { message: 'reports.schedules.new.validation.cadence' }),
  timezone: z.string().trim().min(1).max(80).refine(isValidTimeZone, { message: 'reports.schedules.new.validation.timezone' }),
  retentionDays: z.coerce.number().int().min(1).max(SNAPSHOT_RETENTION_MAX_DAYS),
})
type SnapshotNewValues = z.infer<typeof snapshotNewSchema>

type ReportOption = { id: string; name: string; definition?: { type?: string } | null }

const SNAPSHOTTABLE_TYPES = new Set(['grouped', 'chart', 'summary'])

function detectDefaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

export default function SnapshotsNewPage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const t = useT()
  const initialReportId = searchParams?.get('reportId') ?? ''
  const defaultTimezone = React.useMemo(() => detectDefaultTimezone(), [])
  const timeZones = React.useMemo(() => listTimeZones(defaultTimezone), [defaultTimezone])

  // Searched on the server (`q`): an organization can hold more reports than one page.
  const loadReportOptions = React.useCallback(async (query?: string) => {
    const search = query?.trim() ? `&q=${encodeURIComponent(query.trim())}` : ''
    const call = await apiCall<{ items?: ReportOption[] }>(`/api/reports/reports?pageSize=100${search}`, undefined, { fallback: { items: [] } })
    if (!call.ok) return []
    const items = Array.isArray(call.result?.items) ? call.result!.items! : []
    return items
      .filter((report) => SNAPSHOTTABLE_TYPES.has(report.definition?.type ?? ''))
      .map((report) => ({ value: report.id, label: report.name }))
  }, [])

  const fields = React.useMemo<CrudField[]>(() => [
    {
      id: 'reportId',
      label: t('reports.snapshots.new.fields.report', 'Report'),
      type: 'combobox',
      allowCustomValues: false,
      required: true,
      loadOptions: loadReportOptions,
      description: t('reports.snapshots.new.fields.reportHint', 'A grouped, chart or summary report. Each capture stores its result rows as they are at that moment.'),
    },
    {
      id: 'name',
      label: t('reports.snapshots.new.fields.name', 'Name'),
      type: 'text',
      required: true,
      description: t('reports.snapshots.new.fields.nameHint', 'Also the name of the snapshot dataset you build trend reports on.'),
    },
    {
      id: 'cadence',
      label: t('reports.snapshots.new.fields.cadence', 'Capture'),
      type: 'custom',
      required: true,
      rendersOwnError: true,
      component: ({ id, value, values, error, disabled, setValue }) => (
        <CadencePicker
          id={id}
          value={typeof value === 'string' ? value : ''}
          timezone={typeof values?.timezone === 'string' ? values.timezone : ''}
          error={error}
          disabled={disabled}
          onChange={setValue}
        />
      ),
    },
    {
      id: 'timezone',
      label: t('reports.snapshots.new.fields.timezone', 'Timezone'),
      type: 'combobox',
      required: true,
      suggestions: timeZones,
      allowCustomValues: false,
    },
    {
      id: 'retentionDays',
      label: t('reports.snapshots.new.fields.retentionDays', 'Keep history (days)'),
      type: 'number',
      required: true,
      description: t('reports.snapshots.new.fields.retentionDaysHint', 'Captures older than this are deleted. Default: 730 days (2 years).'),
    },
  ], [loadReportOptions, t, timeZones])

  const handleSubmit = React.useCallback(async (values: SnapshotNewValues) => {
    try {
      const response = await readApiResultOrThrow<{ id: string; datasetId: string }>('/api/reports/snapshots', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          reportId: values.reportId,
          name: values.name,
          cadence: values.cadence,
          timezone: values.timezone,
          retentionDays: Number(values.retentionDays),
        }),
      })
      if (!response?.id) throw createCrudFormError(t('reports.snapshots.new.error.create', 'Failed to create the snapshot.'))
      flash(t('reports.snapshots.new.success', 'Snapshot created.'), 'success')
      router.push('/backend/reports/snapshots')
    } catch (err) {
      if (err && typeof err === 'object' && 'message' in err) throw err
      throw createCrudFormError(t('reports.snapshots.new.error.create', 'Failed to create the snapshot.'))
    }
  }, [router, t])

  return (
    <Page>
      <PageBody>
        <CrudForm<SnapshotNewValues>
          title={t('reports.snapshots.new.pageTitle', 'New Snapshot')}
          schema={snapshotNewSchema}
          fields={fields}
          initialValues={{
            reportId: initialReportId,
            cadence: DEFAULT_CADENCE,
            timezone: defaultTimezone,
            retentionDays: SNAPSHOT_RETENTION_DEFAULT_DAYS,
          } as Partial<SnapshotNewValues>}
          submitLabel={t('reports.snapshots.new.actions.create', 'Create snapshot')}
          cancelHref="/backend/reports/snapshots"
          backHref="/backend/reports/snapshots"
          onSubmit={handleSubmit}
        />
      </PageBody>
    </Page>
  )
}
