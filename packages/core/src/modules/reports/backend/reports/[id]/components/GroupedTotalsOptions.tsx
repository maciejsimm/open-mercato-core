"use client"

import * as React from 'react'
import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { withExtra, type AuthoringDefinition } from './authoring-helpers'

type GroupedDefinitionWithExtras = Extract<AuthoringDefinition, { type: 'grouped' }>

type GroupedTotalsOptionsProps = {
  definition: GroupedDefinitionWithExtras
  canEdit: boolean
  onChange: (next: AuthoringDefinition) => void
  t: TranslateFn
}

type ToggleKey = 'showSubtotals' | 'showGrandTotal' | 'hideDetails'

/** Subtotals / Grand total / Hide details toggles of a grouped report. */
export function GroupedTotalsOptions({ definition, canEdit, onChange, t }: GroupedTotalsOptionsProps) {
  const multiLevel = definition.groupBy.length >= 2
  const toggles: Array<{ key: ToggleKey; label: string; hint: string; disabled?: boolean }> = [
    {
      key: 'showSubtotals',
      label: t('reports.authoring.totals.subtotals', 'Subtotals'),
      hint: t('reports.authoring.totals.subtotalsHint', 'A subtotal row per group of the outer group keys.'),
      disabled: !multiLevel,
    },
    {
      key: 'showGrandTotal',
      label: t('reports.authoring.totals.grandTotal', 'Grand total'),
      hint: t('reports.authoring.totals.grandTotalHint', 'One total row over every group.'),
    },
    {
      key: 'hideDetails',
      label: t('reports.authoring.totals.hideDetails', 'Hide details'),
      hint: t('reports.authoring.totals.hideDetailsHint', 'Show only subtotal and total rows (needs 2+ group keys).'),
      disabled: !multiLevel,
    },
  ]
  const set = (key: ToggleKey, value: boolean) => onChange(withExtra(definition, key, value ? true : undefined))
  return (
    <section className="space-y-1.5 rounded-md border border-dashed border-border bg-card/60 px-3 py-2" data-testid="reports-grouped-totals">
      <h3 className="text-sm font-medium text-foreground">{t('reports.authoring.totals.title', 'Totals')}</h3>
      <div className="flex flex-wrap gap-x-6 gap-y-2">
        {toggles.map((toggle) => (
          <label key={toggle.key} className="flex items-center gap-2 text-sm" title={toggle.hint}>
            <Switch
              checked={definition[toggle.key] === true}
              onCheckedChange={(checked) => set(toggle.key, checked)}
              disabled={!canEdit || toggle.disabled}
              aria-label={toggle.label}
              data-testid={`reports-toggle-${toggle.key}`}
            />
            <span>{toggle.label}</span>
          </label>
        ))}
      </div>
      {!multiLevel ? (
        <p className="text-xs text-muted-foreground">
          {t('reports.authoring.totals.multiLevelHint', 'Subtotals and Hide details need at least two group keys.')}
        </p>
      ) : null}
    </section>
  )
}
