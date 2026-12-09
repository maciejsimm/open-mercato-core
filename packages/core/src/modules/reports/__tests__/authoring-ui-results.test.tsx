/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { ConditionalFormat } from '@open-mercato/shared/modules/reports/dsl'

const apiCallMock = jest.fn()
const routerReplace = jest.fn()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/Page', () => ({
  Page: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PageBody: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: routerReplace }),
  usePathname: () => '/backend/reports/report',
  useSearchParams: () => new URLSearchParams(),
}))

import { ResultTable } from '../backend/reports/[id]/components/ResultView'
import { ReportResultView, visibleRows } from '../widgets/injection/record-embed-host/ReportResultView'
import { buildRunRequestBody, showRecordsDrill } from '../backend/reports/[id]/components/authoring-helpers'
import { defaultDefinition, type BuilderDefinition } from '../lib/definition-migrate'
import ReportBuilderPage from '../backend/reports/[id]/page'

const t: TranslateFn = (key, fallbackOrParams, params) => {
  const fallback = typeof fallbackOrParams === 'string' ? fallbackOrParams : key
  const vars = typeof fallbackOrParams === 'object' ? fallbackOrParams : params
  if (!vars) return fallback
  return fallback.replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name] ?? `{${name}}`))
}

const FORMATS: ConditionalFormat[] = [
  { column: 'sum_amount', rules: [{ op: 'gte', value: 100, tone: 'success' }, { op: 'lt', value: 10, tone: 'error' }] },
]

const GROUPED: BuilderDefinition = {
  ...defaultDefinition('grouped'),
  groupBy: ['region', 'status'],
  measures: [{ field: 'amount', aggregation: 'sum' }],
} as BuilderDefinition

const ROLLUP_ROWS = [
  { region: 'EU', status: 'open', sum_amount: 150, _level: 0 },
  { region: 'EU', status: 'won', sum_amount: 5, _level: 0 },
  { region: 'EU', status: null, sum_amount: 155, _level: 1 },
  { region: 'US', status: 'open', sum_amount: 50, _level: 0 },
  { region: 'US', status: null, sum_amount: 50, _level: 1 },
  { region: null, status: null, sum_amount: 205, _level: -1 },
]

function renderTable(extra: Partial<React.ComponentProps<typeof ResultTable>> = {}) {
  renderWithProviders(
    <ResultTable
      rows={ROLLUP_ROWS}
      columnKeys={['region', 'status', 'sum_amount', '_level']}
      definition={GROUPED}
      fieldByKey={new Map()}
      canEditFormats={false}
      conditionalFormats={FORMATS}
      groupKeys={['region', 'status']}
      t={t}
      {...extra}
    />,
  )
}

describe('result table authoring features', () => {
  it('colours cells with the first matching conditional rule (DS status tokens)', () => {
    renderTable()
    const rows = screen.getAllByTestId('reports-result-row')
    const amountCell = (row: HTMLElement) => row.querySelectorAll('td')[2]
    expect(amountCell(rows[0]).className).toContain('bg-status-success-bg')
    expect(amountCell(rows[0]).getAttribute('data-tone')).toBe('success')
    expect(amountCell(rows[1]).className).toContain('bg-status-error-bg')
    expect(amountCell(rows[3]).getAttribute('data-tone')).toBeNull()
    expect(screen.queryByText('_level')).toBeNull()
  })

  it('styles subtotal and total rows and collapses a group', () => {
    renderTable()
    const kinds = screen.getAllByTestId('reports-result-row').map((row) => row.getAttribute('data-row-kind'))
    expect(kinds).toEqual(['detail', 'detail', 'subtotal', 'detail', 'subtotal', 'total'])
    expect(screen.getByText('Grand total')).toBeTruthy()
    const [euToggle] = screen.getAllByTestId('reports-result-group-toggle')
    fireEvent.click(euToggle)
    expect(screen.getAllByTestId('reports-result-row').map((row) => row.getAttribute('data-row-kind')))
      .toEqual(['subtotal', 'detail', 'subtotal', 'total'])
    expect(euToggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(euToggle)
    expect(screen.getAllByTestId('reports-result-row')).toHaveLength(6)
  })

  it('offers "Show records" per drillable group row', () => {
    const onShowRecords = jest.fn()
    renderTable({ onShowRecords, canShowRecords: (row) => showRecordsDrill(row, ['region', 'status']) !== null })
    const rows = screen.getAllByTestId('reports-result-row')
    expect(within(rows[5]).queryByTestId('reports-show-records')).toBeNull()
    fireEvent.click(within(rows[2]).getByTestId('reports-show-records'))
    expect(onShowRecords).toHaveBeenCalledWith(ROLLUP_ROWS[2])
  })

  it('opens the conditional format editor from the column menu', () => {
    const onConditionalFormatChange = jest.fn()
    renderTable({ canEditFormats: true, onColumnFormatChange: jest.fn(), onConditionalFormatChange })
    const triggers = screen.getAllByTestId('reports-conditional-format-trigger')
    fireEvent.click(triggers[2])
    const editor = screen.getByTestId('reports-conditional-format')
    expect(within(editor).getAllByTestId('reports-conditional-rule')).toHaveLength(2)
    const [firstValue] = within(editor).getAllByRole('textbox', { name: 'value' })
    fireEvent.change(firstValue, { target: { value: '200' } })
    expect(onConditionalFormatChange).toHaveBeenLastCalledWith('sum_amount', [
      { op: 'gte', value: 200, tone: 'success' },
      { op: 'lt', value: 10, tone: 'error' },
    ])
  })
})

describe('show records helpers', () => {
  it('drills detail rows on every key and subtotal rows on their prefix', () => {
    expect(showRecordsDrill(ROLLUP_ROWS[0], ['region', 'status'])).toEqual([
      { field: 'region', op: 'eq', value: 'EU' },
      { field: 'status', op: 'eq', value: 'open' },
    ])
    expect(showRecordsDrill(ROLLUP_ROWS[2], ['region', 'status'])).toEqual([{ field: 'region', op: 'eq', value: 'EU' }])
    expect(showRecordsDrill(ROLLUP_ROWS[5], ['region', 'status'])).toBeNull()
    expect(showRecordsDrill({ region: 'EU', sum_amount: 1 }, ['region'])).toEqual([{ field: 'region', op: 'eq', value: 'EU' }])
  })

  it('builds the run body with drill and records', () => {
    expect(buildRunRequestBody({ mode: 'sync', params: {}, drill: [{ field: 'region', op: 'eq', value: 'EU' }], records: true, cursor: 'c1' }))
      .toEqual({ mode: 'sync', tier: 'run', timeZone: expect.any(String), cursor: 'c1', params: {}, drill: [{ field: 'region', op: 'eq', value: 'EU' }], records: true })
    expect(buildRunRequestBody({ mode: 'async', params: { a: 1 }, drill: [] })).toEqual({ mode: 'async', tier: 'run', timeZone: expect.any(String), params: { a: 1 } })
  })
})

describe('embed result view tones', () => {
  it('applies conditional formats from the definition', () => {
    renderWithProviders(
      <ReportResultView
        rows={[{ region: 'EU', sum_amount: 150 }, { region: 'US', sum_amount: 3 }]}
        meta={{ fields: ['region', 'sum_amount'], columns: [{ key: 'sum_amount', kind: 'float', label: 'Revenue' }] }}
        definition={{ type: 'grouped', fields: [], groupBy: ['region'], measures: [{ field: 'amount', aggregation: 'sum' }], filters: [], sort: [], conditionalFormats: FORMATS }}
      />,
    )
    expect(screen.getByText('Revenue')).toBeTruthy()
    const cells = screen.getAllByRole('cell').filter((cell) => cell.textContent && /\d/.test(cell.textContent))
    expect(cells[0].className).toContain('bg-status-success-bg')
    expect(cells[1].className).toContain('bg-status-error-bg')
  })
})

describe('embed result view totals', () => {
  const definition = { type: 'grouped' as const, fields: [], groupBy: ['region', 'status'], measures: [{ field: 'amount', aggregation: 'sum' as const }], filters: [], sort: [] }
  const rows = [
    { region: 'EU', status: 'open', sum_amount: 2, _level: 0 },
    { region: 'EU', status: null, sum_amount: 2, _level: 1 },
    { region: null, status: null, sum_amount: 2, _level: -1 },
  ]

  it('labels subtotal and grand total rows', () => {
    renderWithProviders(<ReportResultView rows={rows} meta={{ fields: ['region', 'status', 'sum_amount'] }} definition={definition} />)
    expect(screen.getByText('Subtotal')).toBeTruthy()
    expect(screen.getByText('Grand total')).toBeTruthy()
    expect(screen.getByText('Grand total').closest('tr')?.className).toContain('font-medium')
  })

  it('says how many rows a cut table shows', () => {
    renderWithProviders(<ReportResultView rows={rows} meta={{ fields: ['region', 'status', 'sum_amount'] }} definition={definition} maxRows={2} />)
    expect(screen.getByTestId('reports-rows-shown').textContent).toBe('Showing 2 of 3 rows.')
    expect(screen.getByText('Grand total')).toBeTruthy()
  })

  it('keeps the grand total when rows are cut at maxRows', () => {
    expect(visibleRows(rows, 2)).toEqual([rows[0], rows[2]])
    expect(visibleRows(rows, 5)).toEqual(rows)
    expect(visibleRows(rows.slice(0, 2), 1)).toEqual([rows[0]])
  })
})

describe('builder page: show records', () => {
  const REPORT_ID = '22222222-2222-4222-8222-222222222222'
  const REPORT = {
    id: REPORT_ID,
    name: 'Deals by region',
    description: null,
    type: 'grouped',
    datasetId: 'customers.deals',
    folderId: 'f1',
    permission: 'view',
    definition: {
      type: 'grouped',
      fields: [],
      groupBy: ['region'],
      measures: [{ field: 'amount', aggregation: 'sum' }],
      filters: [{ kind: 'relative_date', field: 'created_at', op: 'within', anchor: 'today', offset: -7, unit: 'day' }],
      sort: [],
      showGrandTotal: true,
    },
    parameters: [],
    version: 1,
    lastExecutedAt: null,
    updatedAt: null,
  }
  const DATASET = {
    id: 'customers.deals',
    moduleId: 'customers',
    labelKey: 'Deals',
    entityType: 'customers:deal',
    fields: [
      { key: 'region', labelKey: 'Region', kind: 'text' },
      { key: 'amount', labelKey: 'Amount', kind: 'money' },
      { key: 'title', labelKey: 'Title', kind: 'text' },
      { key: 'created_at', labelKey: 'Created', kind: 'datetime' },
    ],
    joins: [],
    relations: [],
  }

  function runBodies(): Array<Record<string, unknown>> {
    return apiCallMock.mock.calls
      .filter(([url]) => typeof url === 'string' && url.endsWith('/run'))
      .map(([, init]) => JSON.parse(String((init as { body: string }).body)))
  }

  beforeEach(() => {
    window.history.replaceState(null, '', '/')
    apiCallMock.mockReset()
    routerReplace.mockReset()
    window.localStorage.clear()
    apiCallMock.mockImplementation(async (url: string, init?: { body?: string }) => {
      if (url === '/api/auth/feature-check') return { ok: true, status: 200, result: { granted: ['reports.view'] } }
      if (url.endsWith('/run')) {
        const body = JSON.parse(String(init?.body ?? '{}'))
        if (body.records) {
          return { ok: true, status: 200, result: { mode: 'sync', rows: [{ title: 'Big deal', region: 'EU' }], total: 1, meta: { fields: ['title', 'region'] } } }
        }
        return {
          ok: true,
          status: 200,
          result: {
            mode: 'sync',
            rows: [
              { region: 'EU', sum_amount: 10, _level: 0 },
              { region: null, sum_amount: 10, _level: -1 },
            ],
            total: 2,
            meta: { fields: ['region', 'sum_amount'] },
          },
        }
      }
      if (url.startsWith('/api/reports/reports')) return { ok: true, status: 200, result: { items: [REPORT] } }
      if (url.startsWith('/api/reports/datasets/')) return { ok: true, status: 200, result: DATASET }
      return { ok: false, status: 404, result: null }
    })
  })

  it('re-runs the group with drill + records and goes back to the groups', async () => {
    renderWithProviders(<ReportBuilderPage params={{ id: REPORT_ID }} />)
    // Opening the report runs it once.
    const showRecords = await screen.findAllByTestId('reports-show-records')
    expect(runBodies()).toHaveLength(1)
    expect(showRecords).toHaveLength(1)
    fireEvent.click(showRecords[0])
    await screen.findByText('Big deal')
    const bodies = runBodies()
    expect(bodies[bodies.length - 1]).toEqual({
      mode: 'sync',
      tier: 'run',
      timeZone: expect.any(String),
      params: {},
      drill: [{ field: 'region', op: 'eq', value: 'EU' }],
      records: true,
    })
    const notice = screen.getByTestId('reports-run-drill-notice')
    expect(notice.textContent).toContain('Showing the records behind the selected group (1 filters).')
    expect(screen.queryByTestId('reports-show-records')).toBeNull()
    fireEvent.click(within(notice).getByRole('button', { name: 'Back to groups' }))
    await waitFor(() => expect(runBodies()).toHaveLength(3))
    expect(runBodies()[2]).toEqual({ mode: 'sync', tier: 'run', timeZone: expect.any(String), params: {} })
    await screen.findAllByTestId('reports-show-records')
  })
})
