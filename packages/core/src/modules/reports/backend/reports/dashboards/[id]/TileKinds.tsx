"use client"

import * as React from 'react'
import Link from 'next/link'
import { useOptionalLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { parseMarkdown, type MarkdownInline } from '../../../../lib/markdown'
import type { DashboardTone } from '../../../../lib/dashboard-tiles'

export type MetricView = {
  value: number | null
  label: string | null
  target: number | null
  tone: DashboardTone
  comparison: 'previous_period' | 'same_period_last_year' | 'none'
  comparisonAvailable: boolean
  previous: number | null
  delta: number | null
  ratio: number | null
}

export type GaugeView = { value: number | null; min: number; max: number; fraction: number; tone: DashboardTone }

const TONE_TEXT: Record<DashboardTone, string> = {
  success: 'text-status-success-text',
  warning: 'text-status-warning-text',
  error: 'text-status-error-text',
  neutral: 'text-foreground',
}

const TONE_ICON: Record<DashboardTone, string> = {
  success: 'text-status-success-icon',
  warning: 'text-status-warning-icon',
  error: 'text-status-error-icon',
  neutral: 'text-muted-foreground',
}

function useNumberFormat() {
  const locale = useOptionalLocale() ?? 'en'
  return React.useCallback(
    (value: number | null, options?: Intl.NumberFormatOptions) => (value === null ? '—' : value.toLocaleString(locale, { maximumFractionDigits: 2, ...options })),
    [locale],
  )
}

function renderInline(nodes: readonly MarkdownInline[], keyPrefix: string): React.ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`
    switch (node.type) {
      case 'text':
        return <React.Fragment key={key}>{node.text}</React.Fragment>
      case 'strong':
        return <strong key={key}>{renderInline(node.children, key)}</strong>
      case 'em':
        return <em key={key}>{renderInline(node.children, key)}</em>
      case 'code':
        return <code key={key} className="rounded bg-muted px-1 font-mono text-xs">{node.text}</code>
      case 'link':
        return node.href.startsWith('/') ? (
          <Link key={key} href={node.href} className="text-primary underline">{renderInline(node.children, key)}</Link>
        ) : (
          <a key={key} href={node.href} target="_blank" rel="noopener noreferrer nofollow" className="text-primary underline">
            {renderInline(node.children, key)}
          </a>
        )
    }
  })
}

/** Sanitised markdown (no HTML; http/https and internal links only). */
export function MarkdownView({ source }: { source: string }) {
  const blocks = React.useMemo(() => parseMarkdown(source), [source])
  return (
    <div className="space-y-2 text-sm text-foreground">
      {blocks.map((block, index) => {
        const key = `b${index}`
        if (block.type === 'heading') {
          const className = block.level === 1 ? 'text-lg font-semibold' : block.level === 2 ? 'text-base font-semibold' : 'text-sm font-semibold'
          return <p key={key} role="heading" aria-level={block.level} className={className}>{renderInline(block.children, key)}</p>
        }
        if (block.type === 'list') {
          const items = block.items.map((item, itemIndex) => <li key={`${key}-${itemIndex}`}>{renderInline(item, `${key}-${itemIndex}`)}</li>)
          return block.ordered
            ? <ol key={key} className="list-decimal space-y-1 pl-5">{items}</ol>
            : <ul key={key} className="list-disc space-y-1 pl-5">{items}</ul>
        }
        return <p key={key}>{renderInline(block.children, key)}</p>
      })}
    </div>
  )
}

export function MetricTileView({ metric, onDrill }: { metric: MetricView; onDrill?: () => void }) {
  const t = useT()
  const format = useNumberFormat()
  const deltaTone: DashboardTone = metric.delta === null || metric.delta === 0 ? 'neutral' : metric.delta > 0 ? 'success' : 'error'
  const value = (
    <span className={`text-3xl font-semibold ${TONE_TEXT[metric.tone]}`} data-testid="dashboard-metric-value">
      {format(metric.value)}
    </span>
  )
  return (
    <div className="flex h-full flex-col justify-center gap-1">
      {metric.label ? <span className="text-xs text-muted-foreground">{metric.label}</span> : null}
      {onDrill ? (
        <button type="button" className="w-fit text-left hover:underline" onClick={onDrill}>{value}</button>
      ) : value}
      {metric.target !== null ? (
        <span className="text-xs text-muted-foreground">
          {t('reports.dashboard.metric.targetLine', 'Target {target}', { target: format(metric.target) })}
        </span>
      ) : null}
      {metric.comparison !== 'none' ? (
        metric.comparisonAvailable ? (
          <span className={`text-xs ${TONE_TEXT[deltaTone]}`}>
            {metric.delta === null
              ? t('reports.dashboard.metric.noPrevious', 'No data for the comparison period')
              : t(`reports.dashboard.metric.delta.${metric.comparison}`, '{delta} vs previous', {
                delta: `${metric.delta > 0 ? '+' : ''}${format(metric.delta)}${metric.ratio !== null ? ` (${metric.ratio > 0 ? '+' : ''}${format(metric.ratio * 100, { maximumFractionDigits: 1 })}%)` : ''}`,
              })}
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">
            {t('reports.dashboard.metric.comparisonUnavailable', 'Comparison needs a date range filter or parameter on the report')}
          </span>
        )
      ) : null}
    </div>
  )
}

/** Half-circle gauge; the arc length encodes `fraction`, the tone colours it. */
export function GaugeTileView({ gauge }: { gauge: GaugeView }) {
  const format = useNumberFormat()
  const radius = 40
  const circumference = Math.PI * radius
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1">
      <svg viewBox="0 0 100 56" className="w-full max-w-56" role="img" aria-label={format(gauge.value)}>
        <path d="M10 50 A40 40 0 0 1 90 50" fill="none" stroke="currentColor" strokeWidth="10" className="text-muted" strokeLinecap="round" />
        <path
          d="M10 50 A40 40 0 0 1 90 50"
          fill="none"
          stroke="currentColor"
          strokeWidth="10"
          strokeLinecap="round"
          className={TONE_ICON[gauge.tone]}
          strokeDasharray={`${circumference * gauge.fraction} ${circumference}`}
        />
      </svg>
      <span className={`text-2xl font-semibold ${TONE_TEXT[gauge.tone]}`}>{format(gauge.value)}</span>
      <span className="flex w-full max-w-56 justify-between text-xs text-muted-foreground">
        <span>{format(gauge.min)}</span>
        <span>{format(gauge.max)}</span>
      </span>
    </div>
  )
}

export function RecordListTileView({
  rows,
  columns,
  recordHref,
  columnLabel,
  formatValue,
}: {
  rows: Record<string, unknown>[]
  columns: string[]
  recordHref: string | null
  columnLabel: (column: string) => string
  formatValue: (value: unknown, column: string, row: Record<string, unknown>) => string
}) {
  const t = useT()
  if (!rows.length) return <p className="text-sm text-muted-foreground">{t('reports.embed.empty', 'No data.')}</p>
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border">
            {columns.map((column) => (
              <th key={column} className="px-2 py-1.5 text-left text-xs font-medium text-muted-foreground">{columnLabel(column)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const id = typeof row.id === 'string' || typeof row.id === 'number' ? String(row.id) : null
            const href = recordHref && id ? recordHref.replace('{id}', encodeURIComponent(id)) : null
            return (
              <tr key={id ?? index} className="border-b border-border/60 last:border-b-0">
                {columns.map((column, columnIndex) => (
                  <td key={column} className="px-2 py-1.5 align-top">
                    {href && columnIndex === 0 ? (
                      <Link href={href} className="text-primary hover:underline">{formatValue(row[column], column, row)}</Link>
                    ) : formatValue(row[column], column, row)}
                  </td>
                ))}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
