/**
 * SEC-08: a QueryEngine response enricher can add keys the dataset never declares
 * (staff time entries carried `description`, `tags`, `isLocked`). Flat-list rows must
 * hold the selected fields only, so field ACL governs everything a report returns.
 */
import { executeFlatList } from '../lib/execute'
import { defineDataset, type Dataset, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine, QueryResult } from '@open-mercato/shared/lib/query/types'

const dataset: Dataset = defineDataset({
  id: 'staff.time_entries',
  moduleId: 'staff',
  labelKey: 'staff.reports.datasets.time_entries.label',
  entityType: 'staff:staff_time_entry',
  fields: [
    { key: 'id', labelKey: 'staff.fields.id', kind: 'id' },
    { key: 'duration_minutes', labelKey: 'staff.fields.duration', kind: 'integer' },
    { key: 'date', labelKey: 'staff.fields.date', kind: 'date' },
    { key: 'cf:priority', labelKey: 'staff.fields.priority', kind: 'custom_field', customField: { entityId: 'staff:staff_time_entry', key: 'priority', valueKind: 'text' } },
  ],
  defaultSort: [{ field: 'date', dir: 'desc' }],
})

function engineReturning(items: Record<string, unknown>[]): QueryEngine {
  return {
    async query(_entity, opts) {
      return { items, page: 1, pageSize: opts?.page?.pageSize ?? 100, total: items.length } as QueryResult
    },
  }
}

describe('flat-list row projection', () => {
  const run = (definition: ReportDefinition, items: Record<string, unknown>[]) =>
    executeFlatList(engineReturning(items), {
      dataset,
      definition,
      userFeatures: new Set(['staff.timesheets.view']),
      tenantId: 't1',
      organizationId: 'o1',
    })

  it('drops enricher keys the definition did not select', async () => {
    const out = await run(
      { type: 'flat_list', fields: ['id', 'duration_minutes'], filters: [], sort: [{ field: 'date', dir: 'desc' }] },
      [{ id: 'e1', duration_minutes: 30, date: '2026-01-01', description: 'secret', tags: ['x'], isLocked: true, lockedReportId: 'r1' }],
    )
    expect(out.rows).toEqual([{ id: 'e1', duration_minutes: 30 }])
  })

  it('keeps custom field values, returned under their sanitized alias', async () => {
    const out = await run(
      { type: 'flat_list', fields: ['id', 'cf:priority'], filters: [], sort: [] },
      [{ id: 'e1', cf_priority: 'high', roundedMinutes: 30 }],
    )
    expect(out.rows).toEqual([{ id: 'e1', cf_priority: 'high' }])
  })
})
