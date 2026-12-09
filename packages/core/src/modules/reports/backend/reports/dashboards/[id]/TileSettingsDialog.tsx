"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { measureAlias, type ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { Plus, X } from 'lucide-react'
import type { DashboardFilterInput, DashboardTileInput } from '../../../../data/validators'
import { definitionMeasures, thresholdRanges, type DashboardTone, type Threshold, type ThresholdRange } from '../../../../lib/dashboard-tiles'
import { useNumberFormat } from './TileKinds'

export type TileDraft = DashboardTileInput

type DatasetField = { key: string; labelKey: string; kind: string }
type DatasetSummary = { id: string; labelKey: string }

const NONE = '__none__'
const TONES: DashboardTone[] = ['success', 'warning', 'error', 'neutral']
const RECORD_LIST_MAX_COLUMNS = 5

function useDatasetFields(datasetId: string | null): DatasetField[] {
  const [fields, setFields] = React.useState<DatasetField[]>([])
  React.useEffect(() => {
    if (!datasetId) {
      setFields([])
      return
    }
    let active = true
    apiCall<{ fields?: DatasetField[] }>(`/api/reports/datasets/${encodeURIComponent(datasetId)}`, undefined, { fallback: { fields: [] } })
      .then((call) => {
        if (active) setFields(call.ok && Array.isArray(call.result?.fields) ? call.result!.fields! : [])
      })
    return () => { active = false }
  }, [datasetId])
  return fields
}

function useDatasets(enabled: boolean): DatasetSummary[] {
  const [datasets, setDatasets] = React.useState<DatasetSummary[]>([])
  React.useEffect(() => {
    if (!enabled) return
    let active = true
    apiCall<{ items?: DatasetSummary[] }>('/api/reports/datasets', undefined, { fallback: { items: [] } }).then((call) => {
      if (active) setDatasets(call.ok && Array.isArray(call.result?.items) ? call.result!.items! : [])
    })
    return () => { active = false }
  }, [enabled])
  return datasets
}

function parseNumber(raw: string): number | undefined {
  if (raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

function ThresholdEditor({ value, onChange, bounds }: { value: Threshold[]; onChange: (next: Threshold[]) => void; bounds?: { min: number; max: number } }) {
  const t = useT()
  const format = useNumberFormat()
  const ranges = thresholdRanges(value, bounds && bounds.max > bounds.min ? bounds : undefined)
  const uncovered = ranges.find((range) => !range.covered)
  const describe = (range: ThresholdRange) => {
    if (range.from === null && range.to === null) return t('reports.dashboard.tile.thresholds.range.any', 'Any value')
    if (range.from === null) return t('reports.dashboard.tile.thresholds.range.upTo', 'Up to {to}', { to: format(range.to) })
    if (range.to === null) return t('reports.dashboard.tile.thresholds.range.above', 'Above {from}', { from: format(range.from) })
    return t('reports.dashboard.tile.thresholds.range.between', 'Above {from} up to {to}', { from: format(range.from), to: format(range.to) })
  }
  return (
    <div className="space-y-2">
      {value.length > 0 ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground" aria-hidden>
          <span className="w-28">{t('reports.dashboard.tile.thresholds.upTo', 'Up to')}</span>
          <span className="w-32">{t('reports.dashboard.tile.thresholds.color', 'Colour')}</span>
        </div>
      ) : null}
      {value.map((threshold, index) => (
        <div key={index} className="flex items-center gap-2">
          <Input
            type="number"
            className="h-8 w-28"
            value={threshold.upTo ?? ''}
            placeholder={t('reports.dashboard.tile.thresholds.above', 'and above')}
            aria-label={t('reports.dashboard.tile.thresholds.upTo', 'Up to')}
            onChange={(event) => onChange(value.map((entry, i) => (i === index ? { ...entry, upTo: parseNumber(event.target.value) ?? null } : entry)))}
          />
          <Select value={threshold.tone} onValueChange={(tone) => onChange(value.map((entry, i) => (i === index ? { ...entry, tone: tone as DashboardTone } : entry)))}>
            <SelectTrigger className="h-8 w-32" aria-label={t('reports.dashboard.tile.thresholds.color', 'Colour')}><SelectValue /></SelectTrigger>
            <SelectContent>
              {TONES.map((tone) => <SelectItem key={tone} value={tone}>{t(`reports.dashboard.tile.tone.${tone}`, tone)}</SelectItem>)}
            </SelectContent>
          </Select>
          <IconButton variant="ghost" size="sm" aria-label={t('reports.dashboard.tile.thresholds.remove', 'Remove threshold')} onClick={() => onChange(value.filter((_, i) => i !== index))}>
            <X className="size-3.5" aria-hidden />
          </IconButton>
        </div>
      ))}
      {value.length < 10 ? (
        <Button type="button" variant="outline" size="sm" onClick={() => onChange([...value, { upTo: null, tone: 'success' }])}>
          <Plus className="size-3.5" aria-hidden />
          <span>{t('reports.dashboard.tile.thresholds.add', 'Add threshold')}</span>
        </Button>
      ) : null}
      {ranges.length > 0 ? (
        <ul className="space-y-1 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs" data-testid="reports-threshold-ranges">
          {ranges.map((range, index) => (
            <li key={index} className="flex items-center gap-2">
              <span className={`size-2.5 shrink-0 rounded-full ${TONE_SWATCH[range.covered ? range.tone : 'neutral']}`} aria-hidden />
              <span className="text-muted-foreground">{describe(range)}</span>
              <span className="font-medium">
                {range.covered
                  ? t(`reports.dashboard.tile.tone.${range.tone}`, range.tone)
                  : t('reports.dashboard.tile.thresholds.uncovered', 'No colour')}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {uncovered && uncovered.from !== null ? (
        <p className="text-xs text-muted-foreground">
          {t('reports.dashboard.tile.thresholds.uncoveredHint', 'Values above {value} get no colour. Leave "Up to" empty on the last band to colour them.', { value: format(uncovered.from) })}
        </p>
      ) : null}
    </div>
  )
}

const TONE_SWATCH: Record<DashboardTone, string> = {
  success: 'bg-status-success-icon',
  warning: 'bg-status-warning-icon',
  error: 'bg-status-error-icon',
  neutral: 'bg-muted-foreground/40',
}

/**
 * Settings of one tile by kind (metric / gauge / text / record list) plus the
 * mapping of every dashboard filter to a field of the tile's dataset.
 */
export function TileSettingsDialog({
  open,
  onOpenChange,
  tile,
  reportDefinition,
  reportDatasetId,
  filters,
  mapping,
  onApply,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  tile: TileDraft
  reportDefinition: ReportDefinition | null
  reportDatasetId: string | null
  filters: readonly DashboardFilterInput[]
  mapping: Record<string, string>
  onApply: (tile: TileDraft, mapping: Record<string, string>) => void
}) {
  const t = useT()
  const [draft, setDraft] = React.useState<TileDraft>(tile)
  const [draftMapping, setDraftMapping] = React.useState<Record<string, string>>(mapping)
  React.useEffect(() => {
    if (open) {
      setDraft(tile)
      setDraftMapping(mapping)
    }
  }, [open, tile, mapping])

  const datasets = useDatasets(open && draft.kind === 'record_list')
  const datasetId = draft.kind === 'record_list' ? draft.recordList?.datasetId ?? null : reportDatasetId
  const fields = useDatasetFields(open ? datasetId : null)
  const measures = React.useMemo(() => (reportDefinition ? definitionMeasures(reportDefinition).map((measure) => measureAlias(measure)) : []), [reportDefinition])
  const fieldLabel = (field: DatasetField) => t(field.labelKey, field.key)

  const valid = (() => {
    if (draft.kind === 'metric') return Boolean(draft.metric?.measure)
    if (draft.kind === 'gauge') return Boolean(draft.gauge?.measure) && (draft.gauge?.max ?? 0) > (draft.gauge?.min ?? 0)
    if (draft.kind === 'record_list') return Boolean(draft.recordList?.datasetId) && (draft.recordList?.columns.length ?? 0) > 0
    return true
  })()

  const apply = () => {
    if (!valid) return
    const cleaned: Record<string, string> = {}
    for (const [filterId, field] of Object.entries(draftMapping)) if (field) cleaned[filterId] = field
    onApply(draft, cleaned)
    onOpenChange(false)
  }

  const metric = draft.metric ?? { measure: '', comparison: 'none' as const }
  const gauge = draft.gauge ?? { measure: '', min: 0, max: 100 }
  const recordList = draft.recordList ?? { datasetId: '', filters: [], columns: [], sort: [], limit: 10 }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-xl"
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            apply()
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('reports.dashboard.tile.settings', 'Tile settings')}</DialogTitle>
          <DialogDescription>{t(`reports.dashboard.tile.kind.${draft.kind}`, draft.kind)}</DialogDescription>
        </DialogHeader>
        <div className="max-h-96 space-y-4 overflow-y-auto">
          {draft.kind === 'metric' || draft.kind === 'gauge' ? (
            <div className="space-y-1">
              <Label>{t('reports.dashboard.tile.measure', 'Measure')}</Label>
              <Select
                value={(draft.kind === 'metric' ? metric.measure : gauge.measure) || NONE}
                onValueChange={(value) => setDraft((prev) => (prev.kind === 'metric'
                  ? { ...prev, metric: { ...metric, measure: value === NONE ? '' : value } }
                  : { ...prev, gauge: { ...gauge, measure: value === NONE ? '' : value } }))}
              >
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>{t('reports.dashboard.tile.pickMeasure', 'Pick a measure')}</SelectItem>
                  {measures.map((alias) => <SelectItem key={alias} value={alias}>{alias}</SelectItem>)}
                </SelectContent>
              </Select>
              {measures.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('reports.dashboard.tile.noMeasures', 'The report has no measures. Pick an aggregated report.')}</p>
              ) : null}
            </div>
          ) : null}

          {draft.kind === 'metric' ? (
            <>
              <div className="space-y-1">
                <Label htmlFor="tile-metric-label">{t('reports.dashboard.tile.label', 'Label')}</Label>
                <Input id="tile-metric-label" value={metric.label ?? ''} onChange={(event) => setDraft((prev) => ({ ...prev, metric: { ...metric, label: event.target.value || undefined } }))} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="tile-metric-target">{t('reports.dashboard.tile.target', 'Target')}</Label>
                <Input
                  id="tile-metric-target"
                  type="number"
                  value={metric.target?.source === 'number' ? metric.target.value : ''}
                  onChange={(event) => {
                    const value = parseNumber(event.target.value)
                    setDraft((prev) => ({ ...prev, metric: { ...metric, target: value === undefined ? undefined : { source: 'number', value } } }))
                  }}
                />
              </div>
              <div className="space-y-1">
                <Label>{t('reports.dashboard.tile.comparison', 'Compare with')}</Label>
                <Select value={metric.comparison ?? 'none'} onValueChange={(value) => setDraft((prev) => ({ ...prev, metric: { ...metric, comparison: value as 'none' | 'previous_period' | 'same_period_last_year' } }))}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {(['none', 'previous_period', 'same_period_last_year'] as const).map((value) => (
                      <SelectItem key={value} value={value}>{t(`reports.dashboard.tile.comparisonOption.${value}`, value)}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>{t('reports.dashboard.tile.thresholds.title', 'Thresholds')}</Label>
                <ThresholdEditor value={metric.thresholds ?? []} onChange={(thresholds) => setDraft((prev) => ({ ...prev, metric: { ...metric, thresholds } }))} />
              </div>
            </>
          ) : null}

          {draft.kind === 'gauge' ? (
            <>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="tile-gauge-min">{t('reports.dashboard.tile.min', 'Minimum')}</Label>
                  <Input id="tile-gauge-min" type="number" value={gauge.min} onChange={(event) => setDraft((prev) => ({ ...prev, gauge: { ...gauge, min: parseNumber(event.target.value) ?? 0 } }))} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="tile-gauge-max">{t('reports.dashboard.tile.max', 'Maximum')}</Label>
                  <Input id="tile-gauge-max" type="number" value={gauge.max} onChange={(event) => setDraft((prev) => ({ ...prev, gauge: { ...gauge, max: parseNumber(event.target.value) ?? 0 } }))} />
                </div>
              </div>
              <div className="space-y-1">
                <Label>{t('reports.dashboard.tile.bands', 'Bands')}</Label>
                <ThresholdEditor value={gauge.bands ?? []} bounds={{ min: gauge.min, max: gauge.max }} onChange={(bands) => setDraft((prev) => ({ ...prev, gauge: { ...gauge, bands } }))} />
              </div>
            </>
          ) : null}

          {draft.kind === 'text' ? (
            <div className="space-y-1">
              <Label htmlFor="tile-text">{t('reports.dashboard.tile.markdown', 'Text (markdown)')}</Label>
              <Textarea id="tile-text" rows={8} value={draft.text?.markdown ?? ''} onChange={(event) => setDraft((prev) => ({ ...prev, text: { markdown: event.target.value } }))} />
              <p className="text-xs text-muted-foreground">{t('reports.dashboard.tile.markdownHint', 'Headings (#), lists (-), **bold**, *italic*, `code` and [links](https://…). HTML is not rendered.')}</p>
            </div>
          ) : null}

          {draft.kind === 'record_list' ? (
            <>
              <div className="space-y-1">
                <Label>{t('reports.dashboard.tile.dataset', 'Dataset')}</Label>
                <Select value={recordList.datasetId || NONE} onValueChange={(value) => setDraft((prev) => ({ ...prev, recordList: { ...recordList, datasetId: value === NONE ? '' : value, columns: [], sort: [], filters: [] } }))}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>{t('reports.dashboard.tile.pickDataset', 'Pick a dataset')}</SelectItem>
                    {datasets.map((dataset) => <SelectItem key={dataset.id} value={dataset.id}>{t(dataset.labelKey, dataset.id)}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              {fields.length ? (
                <div className="space-y-1">
                  <Label>{t('reports.dashboard.tile.columns', 'Columns (up to 5)')}</Label>
                  <ul className="grid max-h-48 grid-cols-2 gap-1 overflow-y-auto">
                    {fields.map((field) => {
                      const checked = recordList.columns.includes(field.key)
                      const disabled = !checked && recordList.columns.length >= RECORD_LIST_MAX_COLUMNS
                      return (
                        <li key={field.key}>
                          <label className="flex items-center gap-2 text-sm">
                            <Checkbox
                              checked={checked}
                              disabled={disabled}
                              onCheckedChange={(next) => setDraft((prev) => ({
                                ...prev,
                                recordList: {
                                  ...recordList,
                                  columns: next === true ? [...recordList.columns, field.key] : recordList.columns.filter((column) => column !== field.key),
                                },
                              }))}
                            />
                            <span className="truncate">{fieldLabel(field)}</span>
                          </label>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              ) : null}
              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2 space-y-1">
                  <Label>{t('reports.dashboard.tile.sort', 'Sort by')}</Label>
                  <Select
                    value={recordList.sort[0]?.field ?? NONE}
                    onValueChange={(value) => setDraft((prev) => ({ ...prev, recordList: { ...recordList, sort: value === NONE ? [] : [{ field: value, dir: recordList.sort[0]?.dir ?? 'desc' }] } }))}
                  >
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>{t('reports.dashboard.tile.defaultSort', 'Default')}</SelectItem>
                      {fields.map((field) => <SelectItem key={field.key} value={field.key}>{fieldLabel(field)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>{t('reports.dashboard.tile.direction', 'Direction')}</Label>
                  <Select
                    value={recordList.sort[0]?.dir ?? 'desc'}
                    onValueChange={(value) => setDraft((prev) => ({ ...prev, recordList: { ...recordList, sort: recordList.sort[0] ? [{ field: recordList.sort[0].field, dir: value as 'asc' | 'desc' }] : [] } }))}
                  >
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="asc">{t('reports.dashboard.tile.asc', 'Ascending')}</SelectItem>
                      <SelectItem value="desc">{t('reports.dashboard.tile.desc', 'Descending')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="tile-record-limit">{t('reports.dashboard.tile.limit', 'Rows (max 20)')}</Label>
                <Input
                  id="tile-record-limit"
                  type="number"
                  min={1}
                  max={20}
                  value={recordList.limit}
                  onChange={(event) => setDraft((prev) => ({ ...prev, recordList: { ...recordList, limit: Math.min(20, Math.max(1, Math.round(parseNumber(event.target.value) ?? 10))) } }))}
                />
              </div>
            </>
          ) : null}

          {filters.length && draft.kind !== 'text' ? (
            <section className="space-y-2">
              <h3 className="text-overline text-muted-foreground">{t('reports.dashboard.filters.mapping', 'Dashboard filters')}</h3>
              {filters.map((filter) => (
                <div key={filter.id} className="flex items-center gap-2">
                  <span className="w-36 truncate text-sm">{filter.label}</span>
                  <Select value={draftMapping[filter.id] || NONE} onValueChange={(value) => setDraftMapping((prev) => ({ ...prev, [filter.id]: value === NONE ? '' : value }))}>
                    <SelectTrigger className="h-8 flex-1"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>{t('reports.dashboard.filters.unmapped', 'Ignore this filter')}</SelectItem>
                      {fields.map((field) => <SelectItem key={field.key} value={field.key}>{fieldLabel(field)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              ))}
            </section>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t('reports.dashboards.detail.bindings.cancel', 'Cancel')}</Button>
          <Button type="button" onClick={apply} disabled={!valid}>{t('reports.dashboards.detail.bindings.apply', 'Apply')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
