/** @jest-environment jsdom */
import { alertMeasuresOf } from '../lib/alert-condition'
import { alertMeasureLabel } from '../backend/reports/schedules/components/AlertConditionEditor'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: jest.fn() }))

const t = ((key: string, fallback?: unknown, params?: Record<string, string>) => {
  const dictionary: Record<string, string> = { 'reports.detail.aggregation.sum': 'SUM', 'deals.value': 'Value' }
  const template = dictionary[key] ?? (typeof fallback === 'string' ? fallback : key)
  return template.replace(/\{(\w+)\}/g, (_, name: string) => params?.[name] ?? `{${name}}`)
}) as never

describe('alert condition measure labels', () => {
  const fields = new Map([['value_amount', { key: 'value_amount', labelKey: 'deals.value', kind: 'money' }]])

  it('names an unnamed measure by aggregation and field label, not by its alias', () => {
    const [measure] = alertMeasuresOf({ type: 'grouped', fields: ['status'], groupBy: ['status'], measures: [{ field: 'value_amount', aggregation: 'sum' }], filters: [], sort: [] } as never)
    expect(measure.alias).toBe('sum_value_amount')
    expect(alertMeasureLabel(measure, fields, t)).toBe('SUM · Value')
  })

  it('keeps the author alias and falls back to the alias without dataset fields', () => {
    const [named] = alertMeasuresOf({ type: 'summary', measures: [{ field: 'value_amount', aggregation: 'sum', alias: 'pipeline' }], filters: [] } as never)
    expect(alertMeasureLabel(named, fields, t)).toBe('pipeline')
    expect(alertMeasureLabel({ alias: 'margin' }, fields, t)).toBe('margin')
  })
})

describe('schedule list alert measure names (server)', () => {
  const { alertMeasureDisplayName } = jest.requireActual('../lib/alert-measure-labels') as typeof import('../lib/alert-measure-labels')
  const translate = (key: string, fallback: string) => ({ 'reports.detail.aggregation.sum': 'SUM' } as Record<string, string>)[key] ?? fallback

  it('uses aggregation and field label for unnamed measures and keeps author aliases', () => {
    expect(alertMeasureDisplayName({ alias: 'sum_value_amount', aggregation: 'sum', field: 'value_amount' }, 'Value', translate)).toBe('SUM · Value')
    expect(alertMeasureDisplayName({ alias: 'pipeline', aggregation: 'sum', field: 'value_amount', customAlias: true }, 'Value', translate)).toBe('pipeline')
    expect(alertMeasureDisplayName({ alias: 'sum_x', aggregation: 'sum', field: 'x' }, null, translate)).toBe('SUM · x')
  })
})
