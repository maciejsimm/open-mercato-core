"use client"

import * as React from 'react'
import { Pencil, Plus, X } from 'lucide-react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { measureAlias, type BucketDef, type FormulaDef, type MeasureExpr } from '@open-mercato/shared/modules/reports/dsl'
import { Button } from '@open-mercato/ui/primitives/button'
import { AUTHORING_LIMITS } from '../../../../data/validators'
import {
  SUMMARY_FORMULA_TYPES,
  claimedAliases,
  replaceAliasReferences,
  withExtra,
  type AuthoringDefinition,
} from './authoring-helpers'
import { BucketEditorDialog, type BucketSourceField } from './BucketEditorDialog'
import { FormulaEditorDialog, measureIdentifiers, type FormulaIdentifier } from './FormulaEditorDialog'

type ComputedFieldsPanelProps = {
  definition: AuthoringDefinition
  datasetId: string
  /** Dataset + joined fields (sources for buckets, identifiers for formulas). */
  fields: readonly BucketSourceField[]
  canEdit: boolean
  onChange: (next: AuthoringDefinition) => void
  measureLabel: (measure: MeasureExpr) => string
  t: TranslateFn
}

type EditorState<T> = { open: boolean; editing: T | null }

function definitionMeasures(definition: AuthoringDefinition): MeasureExpr[] {
  if (definition.type === 'grouped' || definition.type === 'chart' || definition.type === 'summary') return definition.measures
  return []
}

function ComputedRow({
  alias,
  label,
  detail,
  canEdit,
  onEdit,
  onRemove,
  t,
}: {
  alias: string
  label: string
  detail: string
  canEdit: boolean
  onEdit: () => void
  onRemove: () => void
  t: TranslateFn
}) {
  return (
    <li className="flex items-center gap-2 rounded-md border border-border bg-background px-2 py-1 text-sm" data-testid="reports-computed-row">
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-medium">{label}</span>
        <span className="truncate font-mono text-xs text-muted-foreground">{alias} · {detail}</span>
      </div>
      <button
        type="button"
        className="rounded-sm p-1 hover:bg-muted disabled:opacity-50"
        onClick={onEdit}
        disabled={!canEdit}
        aria-label={t('reports.authoring.computed.edit', 'Edit {name}', { name: label })}
      >
        <Pencil className="size-3.5" aria-hidden />
      </button>
      <button
        type="button"
        className="rounded-sm p-1 hover:bg-muted disabled:opacity-50"
        onClick={onRemove}
        disabled={!canEdit}
        aria-label={t('reports.authoring.computed.remove', 'Remove {name}', { name: label })}
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </li>
  )
}

/**
 * Buckets, row-level formulas and (aggregated types) summary formulas. New
 * computed columns appear in the field list under their alias.
 */
export function ComputedFieldsPanel({ definition, datasetId, fields, canEdit, onChange, measureLabel, t }: ComputedFieldsPanelProps) {
  const buckets = definition.buckets ?? []
  const formulas = definition.formulas ?? []
  const summaryFormulas = definition.summaryFormulas ?? []
  const measures = definitionMeasures(definition)
  const supportsSummary = SUMMARY_FORMULA_TYPES.has(definition.type)

  const [bucketEditor, setBucketEditor] = React.useState<EditorState<BucketDef>>({ open: false, editing: null })
  const [formulaEditor, setFormulaEditor] = React.useState<EditorState<FormulaDef>>({ open: false, editing: null })
  const [summaryEditor, setSummaryEditor] = React.useState<EditorState<FormulaDef>>({ open: false, editing: null })

  const bucketSources = React.useMemo(() => {
    const formulaAliases = new Set(formulas.map((formula) => formula.alias))
    const bucketAliases = new Set(buckets.map((bucket) => bucket.alias))
    return fields.filter((field) => !bucketAliases.has(field.key) && (formulaAliases.has(field.key) || field.kind !== 'json'))
  }, [buckets, fields, formulas])
  const rowIdentifiers = React.useMemo<FormulaIdentifier[]>(() => {
    const computed = new Set([...buckets.map((bucket) => bucket.alias), ...formulas.map((formula) => formula.alias)])
    return fields
      .filter((field) => !computed.has(field.key) && field.kind !== 'json')
      .map((field) => ({ name: field.key, label: field.label ?? t(field.labelKey, field.key) }))
  }, [buckets, fields, formulas, t])
  const summaryIdentifiers = React.useMemo(() => measureIdentifiers(measures, measureLabel), [measureLabel, measures])
  const editingSummaryIndex = summaryEditor.editing ? summaryFormulas.findIndex((entry) => entry.alias === summaryEditor.editing?.alias) : summaryFormulas.length
  const earlierSummaryAliases = React.useMemo(
    () => summaryFormulas.slice(0, editingSummaryIndex < 0 ? summaryFormulas.length : editingSummaryIndex).map((entry) => entry.alias),
    [editingSummaryIndex, summaryFormulas],
  )

  const taken = (except?: string) => {
    const out = claimedAliases(definition, except)
    for (const measure of measures) out.add(measureAlias(measure))
    return out
  }

  const upsert = <T extends { alias: string }>(
    key: 'buckets' | 'formulas' | 'summaryFormulas',
    list: readonly T[],
    previous: T | null,
    entry: T,
  ) => {
    const index = previous ? list.findIndex((item) => item.alias === previous.alias) : -1
    const nextList = index >= 0 ? list.map((item, i) => (i === index ? entry : item)) : [...list, entry]
    let next = withExtra(definition, key, nextList as never)
    if (previous && previous.alias !== entry.alias) next = replaceAliasReferences(next, previous.alias, entry.alias)
    onChange(next)
  }

  const remove = <T extends { alias: string }>(key: 'buckets' | 'formulas' | 'summaryFormulas', list: readonly T[], alias: string) => {
    const next = withExtra(definition, key, list.filter((item) => item.alias !== alias) as never)
    onChange(replaceAliasReferences(next, alias, null))
  }

  const bucketDetail = (bucket: BucketDef) => {
    const source = fields.find((field) => field.key === bucket.field)
    const sourceLabel = source ? source.label ?? t(source.labelKey, source.key) : bucket.field
    const count = bucket.kind === 'ranges' ? bucket.ranges?.length ?? 0 : bucket.groups?.length ?? 0
    return t('reports.authoring.bucket.summary', '{field} · {count} categories', { field: sourceLabel, count })
  }

  return (
    <section className="space-y-3 rounded-md border border-dashed border-border bg-card/60 px-3 py-2" data-testid="reports-computed-panel">
      <div>
        <h3 className="text-sm font-medium text-foreground">{t('reports.authoring.computed.title', 'Computed fields')}</h3>
        <p className="text-xs text-muted-foreground">
          {t('reports.authoring.computed.hint', 'Buckets and formulas become fields you can use as columns or group keys.')}
        </p>
      </div>
      {buckets.length + formulas.length > 0 ? (
        <ul className="space-y-1">
          {buckets.map((bucket) => (
            <ComputedRow
              key={`bucket-${bucket.alias}`}
              alias={bucket.alias}
              label={bucket.label || bucket.alias}
              detail={bucketDetail(bucket)}
              canEdit={canEdit}
              onEdit={() => setBucketEditor({ open: true, editing: bucket })}
              onRemove={() => remove('buckets', buckets, bucket.alias)}
              t={t}
            />
          ))}
          {formulas.map((formula) => (
            <ComputedRow
              key={`formula-${formula.alias}`}
              alias={formula.alias}
              label={formula.label || formula.alias}
              detail={formula.expr}
              canEdit={canEdit}
              onEdit={() => setFormulaEditor({ open: true, editing: formula })}
              onRemove={() => remove('formulas', formulas, formula.alias)}
              t={t}
            />
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => setBucketEditor({ open: true, editing: null })}
          disabled={!canEdit || buckets.length >= AUTHORING_LIMITS.buckets}
          data-testid="reports-add-bucket"
        >
          <Plus className="size-3.5" aria-hidden />
          <span>{t('reports.authoring.bucket.add', 'Add bucket')}</span>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => setFormulaEditor({ open: true, editing: null })}
          disabled={!canEdit || formulas.length >= AUTHORING_LIMITS.formulas}
          data-testid="reports-add-formula"
        >
          <Plus className="size-3.5" aria-hidden />
          <span>{t('reports.authoring.formula.add', 'Add formula')}</span>
        </Button>
      </div>

      {supportsSummary ? (
        <div className="space-y-2 border-t border-border pt-2" data-testid="reports-summary-formulas">
          <div>
            <h3 className="text-sm font-medium text-foreground">{t('reports.authoring.summaryFormula.section', 'Summary formulas')}</h3>
            <p className="text-xs text-muted-foreground">
              {t('reports.authoring.summaryFormula.sectionHint', 'Calculated from the measures after aggregation and shown as extra columns.')}
            </p>
          </div>
          {summaryFormulas.length > 0 ? (
            <ul className="space-y-1">
              {summaryFormulas.map((formula) => (
                <ComputedRow
                  key={`summary-${formula.alias}`}
                  alias={formula.alias}
                  label={formula.label || formula.alias}
                  detail={formula.expr}
                  canEdit={canEdit}
                  onEdit={() => setSummaryEditor({ open: true, editing: formula })}
                  onRemove={() => remove('summaryFormulas', summaryFormulas, formula.alias)}
                  t={t}
                />
              ))}
            </ul>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setSummaryEditor({ open: true, editing: null })}
            disabled={!canEdit || measures.length === 0 || summaryFormulas.length >= AUTHORING_LIMITS.summaryFormulas}
            data-testid="reports-add-summary-formula"
          >
            <Plus className="size-3.5" aria-hidden />
            <span>{t('reports.authoring.summaryFormula.add', 'Add summary formula')}</span>
          </Button>
          {measures.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('reports.authoring.summaryFormula.needsMeasures', 'Add a measure first.')}</p>
          ) : null}
        </div>
      ) : null}

      <BucketEditorDialog
        open={bucketEditor.open}
        onOpenChange={(open) => setBucketEditor((prev) => ({ ...prev, open }))}
        initial={bucketEditor.editing}
        fields={bucketSources}
        takenAliases={taken(bucketEditor.editing?.alias)}
        onSubmit={(bucket) => upsert('buckets', buckets, bucketEditor.editing, bucket)}
        t={t}
      />
      <FormulaEditorDialog
        open={formulaEditor.open}
        onOpenChange={(open) => setFormulaEditor((prev) => ({ ...prev, open }))}
        initial={formulaEditor.editing}
        scope="row"
        datasetId={datasetId}
        takenAliases={taken(formulaEditor.editing?.alias)}
        identifiers={rowIdentifiers}
        onSubmit={(formula) => upsert('formulas', formulas, formulaEditor.editing, formula)}
        t={t}
      />
      {supportsSummary ? (
        <FormulaEditorDialog
          open={summaryEditor.open}
          onOpenChange={(open) => setSummaryEditor((prev) => ({ ...prev, open }))}
          initial={summaryEditor.editing}
          scope="summary"
          datasetId={datasetId}
          takenAliases={taken(summaryEditor.editing?.alias)}
          identifiers={[...summaryIdentifiers, ...earlierSummaryAliases.map((alias) => ({ name: alias, label: alias }))]}
          measures={measures}
          summaryAliases={earlierSummaryAliases}
          onSubmit={(formula) => upsert('summaryFormulas', summaryFormulas, summaryEditor.editing, formula)}
          t={t}
        />
      ) : null}
    </section>
  )
}
