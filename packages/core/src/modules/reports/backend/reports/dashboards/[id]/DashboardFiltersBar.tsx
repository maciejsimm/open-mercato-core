"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Label } from '@open-mercato/ui/primitives/label'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { Popover, PopoverContent, PopoverTrigger } from '@open-mercato/ui/primitives/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { ChevronDown } from 'lucide-react'
import type { DashboardFilterInput } from '../../../../data/validators'

export type FilterOption = { value: string | number | boolean | null; label: string }

/** Date range tokens offered by the dashboard date filter picker. */
export const DASHBOARD_DATE_TOKENS = ['today', 'last_7_days', 'last_30_days', 'mtd', 'last_month', 'qtd', 'last_quarter', 'ytd', 'last_year'] as const

const ALL = '__all__'

function optionKey(value: FilterOption['value']): string {
  return value === null ? '__null__' : String(value)
}

/** Distinct values for a filter: static options, or `GET /api/reports/datasets/:id/values`. */
export function useFilterOptions(filter: DashboardFilterInput): { options: FilterOption[]; loading: boolean } {
  const t = useT()
  const [options, setOptions] = React.useState<FilterOption[]>([])
  const [loading, setLoading] = React.useState(false)
  const source = filter.source
  const sourceKey = source.type === 'field' ? `${source.datasetId}:${source.field}` : null
  React.useEffect(() => {
    if (source.type === 'static') {
      setOptions(source.options.map((option) => ({ value: option.value, label: option.label ?? String(option.value) })))
      return
    }
    if (filter.mode === 'date_range') return
    let active = true
    setLoading(true)
    const search = new URLSearchParams({ field: source.field, limit: '200' })
    apiCall<{ items?: Array<{ value: FilterOption['value']; label: string | null; labelKey?: string }> }>(
      `/api/reports/datasets/${encodeURIComponent(source.datasetId)}/values?${search.toString()}`,
      undefined,
      { fallback: { items: [] } },
    )
      .then((call) => {
        if (!active) return
        const items = call.ok && Array.isArray(call.result?.items) ? call.result!.items! : []
        setOptions(items.map((item) => ({
          value: item.value,
          label: item.labelKey ? t(item.labelKey, item.label ?? String(item.value)) : item.label ?? t('reports.dashboard.filters.empty', '(empty)'),
        })))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceKey, filter.mode, source.type === 'static' ? JSON.stringify(source.options) : ''])
  return { options, loading }
}

function FilterPicker({ filter, value, onChange }: { filter: DashboardFilterInput; value: unknown; onChange: (value: unknown) => void }) {
  const t = useT()
  const { options, loading } = useFilterOptions(filter)
  const id = `dashboard-filter-${filter.id}`

  if (filter.mode === 'date_range') {
    const current = typeof value === 'string' ? value : ALL
    return (
      <Select value={current} onValueChange={(next) => onChange(next === ALL ? undefined : next)}>
        <SelectTrigger id={id} className="h-9 min-w-44"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>{t('reports.dashboard.filters.any', 'Any')}</SelectItem>
          {DASHBOARD_DATE_TOKENS.map((token) => (
            <SelectItem key={token} value={token}>{t(`reports.detail.filters.dateRangeToken.${token}`, token)}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    )
  }

  if (filter.mode === 'single') {
    const current = value === undefined || value === null || value === '' ? ALL : optionKey(value as FilterOption['value'])
    return (
      <Select
        value={current}
        onValueChange={(next) => onChange(next === ALL ? undefined : options.find((option) => optionKey(option.value) === next)?.value ?? undefined)}
      >
        <SelectTrigger id={id} className="h-9 min-w-44" disabled={loading}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL}>{t('reports.dashboard.filters.all', 'All')}</SelectItem>
          {options.map((option) => (
            <SelectItem key={optionKey(option.value)} value={optionKey(option.value)}>{option.label}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    )
  }

  const selected = new Set((Array.isArray(value) ? value : []).map((entry) => optionKey(entry as FilterOption['value'])))
  const toggle = (option: FilterOption, checked: boolean) => {
    const next = options.filter((candidate) => (candidate === option ? checked : selected.has(optionKey(candidate.value)))).map((candidate) => candidate.value)
    onChange(next.length ? next : undefined)
  }
  const summary = selected.size === 0
    ? t('reports.dashboard.filters.all', 'All')
    : t('reports.dashboard.filters.selectedCount', '{count} selected', { count: selected.size })
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button id={id} type="button" variant="outline" className="h-9 min-w-44 justify-between" disabled={loading}>
          <span className="truncate">{summary}</span>
          <ChevronDown className="size-4 text-muted-foreground" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="max-h-72 w-64 overflow-y-auto p-2">
        {options.length === 0 ? (
          <p className="px-2 py-1 text-sm text-muted-foreground">{t('reports.dashboard.filters.noValues', 'No values')}</p>
        ) : (
          <ul className="space-y-1">
            {options.map((option) => {
              const key = optionKey(option.value)
              return (
                <li key={key}>
                  <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-sm hover:bg-muted">
                    <Checkbox checked={selected.has(key)} onCheckedChange={(checked) => toggle(option, checked === true)} />
                    <span className="truncate">{option.label}</span>
                  </label>
                </li>
              )
            })}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  )
}

export function DashboardFiltersBar({
  filters,
  values,
  onChange,
}: {
  filters: readonly DashboardFilterInput[]
  values: Record<string, unknown>
  onChange: (filterId: string, value: unknown) => void
}) {
  const t = useT()
  if (!filters.length) return null
  return (
    <section
      className="flex flex-wrap items-end gap-4 rounded-md border border-border bg-card px-4 py-3"
      aria-label={t('reports.dashboard.filters.bar', 'Dashboard filters')}
    >
      {filters.map((filter) => (
        <div key={filter.id} className="flex flex-col gap-1">
          <Label htmlFor={`dashboard-filter-${filter.id}`} className="text-xs text-muted-foreground">{filter.label}</Label>
          <FilterPicker filter={filter} value={values[filter.id]} onChange={(value) => onChange(filter.id, value)} />
        </div>
      ))}
    </section>
  )
}
