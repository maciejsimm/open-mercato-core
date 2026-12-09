"use client"

import * as React from 'react'
import { Pencil, Plus, X } from 'lucide-react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { BucketDef } from '@open-mercato/shared/modules/reports/dsl'
import { Button } from '@open-mercato/ui/primitives/button'
import { useComputedFieldEditors } from './ComputedFieldEditors'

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
        <span className="truncate font-mono text-[10px] leading-tight text-muted-foreground">{alias} · {detail}</span>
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
 * Buckets, row-level formulas and (aggregated types) summary formulas of the
 * report. New computed columns appear in the field list under their alias.
 * The editors live in `ComputedFieldEditorsProvider`, so "Add computed field"
 * in a zone's field picker opens the same dialogs.
 */
export function ComputedFieldsPanel() {
  const editors = useComputedFieldEditors()
  if (!editors) return null
  const { definition, fields, canEdit, supportsSummary, measures, canAdd, open, remove, t } = editors
  const buckets = definition.buckets ?? []
  const formulas = definition.formulas ?? []
  const summaryFormulas = definition.summaryFormulas ?? []

  const bucketDetail = (bucket: BucketDef) => {
    const source = fields.find((field) => field.key === bucket.field)
    const sourceLabel = source ? source.label ?? t(source.labelKey, source.key) : bucket.field
    const count = bucket.kind === 'ranges' ? bucket.ranges?.length ?? 0 : bucket.groups?.length ?? 0
    return t('reports.authoring.bucket.summary', '{field} · {count} categories', { field: sourceLabel, count })
  }

  return (
    <section className="space-y-3" data-testid="reports-computed-panel">
      <p className="text-xs text-muted-foreground">
        {t('reports.authoring.computed.hint', 'Buckets and formulas become fields you can use as columns or group keys.')}
      </p>
      {buckets.length + formulas.length > 0 ? (
        <ul className="space-y-1">
          {buckets.map((bucket) => (
            <ComputedRow
              key={`bucket-${bucket.alias}`}
              alias={bucket.alias}
              label={bucket.label || bucket.alias}
              detail={bucketDetail(bucket)}
              canEdit={canEdit}
              onEdit={() => open('buckets', bucket)}
              onRemove={() => remove('buckets', bucket.alias)}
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
              onEdit={() => open('formulas', formula)}
              onRemove={() => remove('formulas', formula.alias)}
              t={t}
            />
          ))}
        </ul>
      ) : (
        <p className="rounded-md border border-dashed border-muted-foreground/40 bg-muted/30 px-3 py-3 text-center text-sm text-muted-foreground">
          {t('reports.authoring.computed.empty', 'No computed fields yet. You can also add one from "Add field" in any zone.')}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => open('buckets', null)}
          disabled={!canAdd('buckets')}
          data-testid="reports-add-bucket"
        >
          <Plus className="size-3.5" aria-hidden />
          <span>{t('reports.authoring.bucket.add', 'Add bucket')}</span>
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => open('formulas', null)}
          disabled={!canAdd('formulas')}
          data-testid="reports-add-formula"
        >
          <Plus className="size-3.5" aria-hidden />
          <span>{t('reports.authoring.formula.add', 'Add formula')}</span>
        </Button>
      </div>

      {supportsSummary ? (
        <div className="space-y-2 border-t border-border pt-3" data-testid="reports-summary-formulas">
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
                  onEdit={() => open('summaryFormulas', formula)}
                  onRemove={() => remove('summaryFormulas', formula.alias)}
                  t={t}
                />
              ))}
            </ul>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => open('summaryFormulas', null)}
            disabled={!canAdd('summaryFormulas')}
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
    </section>
  )
}
