import { executeFlatList, executeReport } from '../lib/execute'
import { memoryDeps } from './support/memory-aggregate'

jest.mock('../lib/sql/aggregate', () => {
  const actual = jest.requireActual('../lib/sql/aggregate')
  const memory = jest.requireActual('./support/memory-aggregate')
  return { ...actual, runAggregate: memory.memoryRunAggregate }
})
import { FieldAclDeniedError, validateDefinitionAgainstAcl } from '../lib/field-redact'
import { AuthoringError } from '../lib/authoring'
import { reportDefinitionSchema } from '../data/validators'
import { defineDataset, type Dataset, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine, QueryResult } from '@open-mercato/shared/lib/query/types'

const dataset: Dataset = defineDataset({
  id: 'customers.people',
  moduleId: 'customers',
  labelKey: 'customers.reports.datasets.people.label',
  entityType: 'customers:person',
  fields: [
    { key: 'id', labelKey: 'customers.fields.id', kind: 'id' },
    { key: 'email', labelKey: 'customers.fields.email', kind: 'text' },
    { key: 'status', labelKey: 'customers.fields.status', kind: 'enum' },
    { key: 'amount', labelKey: 'customers.fields.amount', kind: 'float' },
  ],
  fieldAcl: { email: ['customers.view_pii'] },
})

const employee = new Set(['customers.view'])

function engineReturning(items: Record<string, unknown>[]): QueryEngine {
  return {
    async query() {
      return { items, page: 1, pageSize: 100, total: items.length } as QueryResult
    },
  }
}

const shadowing: ReportDefinition = {
  type: 'flat_list',
  fields: ['id', 'email'],
  filters: [],
  sort: [],
  formulas: [{ alias: 'email', expr: '1', kind: 'number' }],
}

describe('BUILDER-01: a computed alias never exposes a field hidden by field ACL', () => {
  test('the field ACL checks a computed alias as the dataset field it shadows', () => {
    expect(() => validateDefinitionAgainstAcl(shadowing, dataset, employee)).toThrow(FieldAclDeniedError)
    const bucket: ReportDefinition = {
      type: 'flat_list',
      fields: ['id', 'email'],
      filters: [],
      sort: [],
      buckets: [{ alias: 'email', field: 'status', kind: 'values', groups: [{ label: 'A', values: ['a'] }] }],
    }
    expect(() => validateDefinitionAgainstAcl(bucket, dataset, employee)).toThrow(FieldAclDeniedError)
  })

  test('a plain alias (not a dataset field) stays allowed', () => {
    const def: ReportDefinition = { ...shadowing, fields: ['id', 'one'], formulas: [{ alias: 'one', expr: '1', kind: 'number' }] }
    expect(() => validateDefinitionAgainstAcl(def, dataset, employee)).not.toThrow()
  })

  test('the executor runs the authoring checks: alias conflict answers 400, the hidden value is never read', async () => {
    const engine = engineReturning([{ id: 'p1', email: 'secret@example.com' }])
    const run = executeReport(engine, {
      dataset,
      definition: shadowing,
      userFeatures: employee,
      tenantId: 't1',
      organizationId: 'o1',
      aggregateDeps: memoryDeps([]),
    })
    await expect(run).rejects.toBeInstanceOf(AuthoringError)
    await expect(run).rejects.toMatchObject({ reason: 'alias_conflict' })
  })
})

describe('BUILDER-14: save, preview and run validate authoring the same way', () => {
  test('the executor rejects an unknown identifier in a summary formula (preview no longer shows null)', async () => {
    const def: ReportDefinition = {
      type: 'summary',
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [],
      summaryFormulas: [{ alias: 'x', expr: 'nope * 2', kind: 'number' }],
    }
    await expect(
      executeReport(engineReturning([]), {
        dataset,
        definition: def,
        userFeatures: employee,
        tenantId: 't1',
        organizationId: 'o1',
        aggregateDeps: memoryDeps([{ id: 'a' }]),
      }),
    ).rejects.toMatchObject({ reason: 'unknown_identifier' })
  })

  test('the flat-list executor runs the same checks', async () => {
    const def: ReportDefinition = { type: 'flat_list', fields: ['id'], filters: [], sort: [], formulas: [{ alias: 'x', expr: 'nope + 1', kind: 'number' }] }
    await expect(
      executeFlatList(engineReturning([]), { dataset, definition: def, userFeatures: employee, tenantId: 't1', organizationId: 'o1' }),
    ).rejects.toBeInstanceOf(AuthoringError)
  })

  test('save rejects a NOT over an operator that cannot be inverted', () => {
    const parsed = reportDefinitionSchema.safeParse({
      type: 'summary',
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [
        { kind: 'literal', field: 'status', op: 'eq', value: 'a' },
        { kind: 'literal', field: 'email', op: 'contains', value: 'U' },
      ],
      filterLogic: '1 AND NOT 2',
    })
    expect(parsed.success).toBe(false)
    if (!parsed.success) expect(parsed.error.issues[0].message).toMatch(/NOT cannot be applied/)
  })

  test('a NOT over an invertible operator still saves', () => {
    const parsed = reportDefinitionSchema.safeParse({
      type: 'summary',
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [
        { kind: 'literal', field: 'status', op: 'eq', value: 'a' },
        { kind: 'literal', field: 'amount', op: 'gt', value: 1 },
      ],
      filterLogic: '1 AND NOT 2',
    })
    expect(parsed.success).toBe(true)
  })
})
