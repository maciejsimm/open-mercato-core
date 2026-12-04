import { buildTileReportHref } from '../lib/dashboard-params'
import { decodeDrill, decodeDrillParams } from '../lib/drill'

function parse(href: string) {
  const url = new URL(href, 'http://localhost')
  return {
    path: url.pathname,
    drill: decodeDrill(url.searchParams.get('drill')),
    params: decodeDrillParams(url.searchParams.get('params')),
    drillFrom: url.searchParams.get('drillFrom'),
  }
}

describe('dashboard tile report links (DASH-04)', () => {
  it('drills with the parameters the tile ran with, not only the dashboard values', () => {
    const href = buildTileReportHref({
      reportId: 'r1',
      filters: [{ field: 'status', op: 'eq', value: 'active' }],
      dashboardParams: { period: 'last_30_days' },
      paramBindings: {
        k: { source: 'literal', value: 'company' },
        range: { source: 'parameter', parameter: 'period' },
        host: { source: 'record-field', recordField: 'company.id' },
      },
      fromRunAs: false,
    })
    const parsed = parse(href)
    expect(parsed.path).toBe('/backend/reports/r1')
    expect(parsed.drill).toEqual([{ field: 'status', op: 'eq', value: 'active' }])
    expect(parsed.params).toEqual({ period: 'last_30_days', k: 'company', range: 'last_30_days' })
    expect(parsed.drillFrom).toBeNull()
  })

  it('marks a metric drill from a run-as dashboard even without drill filters or params', () => {
    const parsed = parse(buildTileReportHref({ reportId: 'r1', filters: [], dashboardParams: {}, paramBindings: undefined, fromRunAs: true }))
    expect(parsed.drill).toEqual([])
    expect(parsed.params).toEqual({})
    expect(parsed.drillFrom).toBe('run_as')
  })

  it('"Open report" carries the tile parameters and stays a plain link without them', () => {
    expect(parse(buildTileReportHref({ reportId: 'r1', filters: [], dashboardParams: {}, paramBindings: { k: { source: 'literal', value: 'company' } }, fromRunAs: false })).params).toEqual({ k: 'company' })
    expect(buildTileReportHref({ reportId: 'r1', filters: [], dashboardParams: {}, paramBindings: undefined, fromRunAs: false })).toBe('/backend/reports/r1')
  })
})
