import type { AggregateRequest, AggregateResponse } from '../lib/sql/aggregate'

const runAggregateMock = jest.fn<Promise<AggregateResponse>, [unknown, AggregateRequest]>()
jest.mock('../lib/sql/aggregate', () => {
  const actual = jest.requireActual('../lib/sql/aggregate')
  return { ...actual, runAggregate: (deps: unknown, req: AggregateRequest) => runAggregateMock(deps, req) }
})

import { buildAggregateShape, executeReport } from '../lib/execute'
import { defineDataset, type Dataset, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'

const deals: Dataset = defineDataset({
  id: 'customers.deals',
  moduleId: 'customers',
  labelKey: 'deals',
  entityType: 'customers:deal',
  fields: [
    { key: 'id', labelKey: 'id', kind: 'id' },
    { key: 'status', labelKey: 'status', kind: 'text' },
    { key: 'probability', labelKey: 'probability', kind: 'integer' },
    { key: 'value_currency', labelKey: 'currency', kind: 'text' },
    { key: 'value_amount', labelKey: 'value', kind: 'money', currencyField: 'value_currency' },
    { key: 'expected_close_at', labelKey: 'close', kind: 'datetime', aggregations: ['min', 'max', 'count'] },
  ],
})

const engine = {} as QueryEngine
const deps = { em: {} as never, container: { resolve: () => undefined } as never }

function run(definition: ReportDefinition) {
  return executeReport(engine, {
    dataset: deals,
    definition,
    userFeatures: new Set(['customers.view']),
    tenantId: 't1',
    organizationId: 'o1',
    aggregateDeps: deps,
    resolveFkLabels: false,
  })
}

beforeEach(() => runAggregateMock.mockReset())

describe('BUILDER-09: ROLLUP totals over a currency group key are flagged as mixed', () => {
  test('meta.mixedCurrencyColumns lists the money measure when a total adds currencies', async () => {
    runAggregateMock.mockResolvedValue({
      mode: 'sync',
      rows: [
        { status: 'won', value_currency: 'EUR', v: '400.40', _level: 0 },
        { status: 'won', value_currency: 'USD', v: '10.00', _level: 0 },
        { status: 'won', value_currency: null, v: '410.40', _level: 1 },
        { status: null, value_currency: null, v: '410.40', _level: -1 },
      ],
      groupCount: 4,
      truncatedGroups: false,
      currencies: { v: { codes: ['EUR', 'USD'], mixed: true } },
    })
    const out = await run({
      type: 'grouped',
      fields: [],
      groupBy: ['status', 'value_currency'],
      measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'v' }],
      filters: [],
      sort: [],
      showSubtotals: true,
      showGrandTotal: true,
    })
    expect(runAggregateMock.mock.calls[0][1].rollup).toBe(true)
    expect(out.meta.mixedCurrencyColumns).toEqual(['v'])
    const column = out.meta.columns?.find((entry) => entry.key === 'v')
    expect(column?.currencyField).toBe('value_currency')
  })
})
