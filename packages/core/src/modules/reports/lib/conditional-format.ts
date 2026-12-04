import type {
  ConditionalFormat,
  ConditionalFormatRule,
  ConditionalFormatTone,
} from '@open-mercato/shared/modules/reports/dsl'

/**
 * Conditional formatting: per output column, up to three rules; the first
 * matching rule gives the cell its tone. Pure so the result table, the PDF
 * renderer and the XLSX writer share one decision.
 */

export const CONDITIONAL_FORMAT_MAX_RULES = 3
export const CONDITIONAL_FORMAT_TONES: readonly ConditionalFormatTone[] = ['success', 'warning', 'error', 'info', 'neutral']

function toComparable(value: unknown): number | string | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value ? 1 : 0
  const text = String(value)
  if (/^\s*-?\d+(\.\d+)?(e[-+]?\d+)?\s*$/i.test(text)) return Number(text)
  return text
}

function compare(a: number | string, b: number | string): number {
  if (typeof a === 'number' && typeof b === 'number') return a === b ? 0 : a < b ? -1 : 1
  const left = String(a)
  const right = String(b)
  return left === right ? 0 : left < right ? -1 : 1
}

export function ruleMatches(rule: ConditionalFormatRule, raw: unknown): boolean {
  const value = toComparable(raw)
  if (rule.op === 'is_null') return value === null
  if (rule.op === 'is_not_null') return value !== null
  if (value === null) return false
  if (rule.op === 'between') {
    const range = rule.value as { from?: unknown; to?: unknown } | null | undefined
    const from = toComparable(range?.from)
    const to = toComparable(range?.to)
    if (from === null && to === null) return false
    if (from !== null && compare(value, from) < 0) return false
    if (to !== null && compare(value, to) > 0) return false
    return true
  }
  const target = toComparable(rule.value)
  if (target === null) return false
  const cmp = compare(value, target)
  switch (rule.op) {
    case 'eq':
      return cmp === 0
    case 'ne':
      return cmp !== 0
    case 'gt':
      return cmp > 0
    case 'gte':
      return cmp >= 0
    case 'lt':
      return cmp < 0
    case 'lte':
      return cmp <= 0
  }
  return false
}

/** Tone of one cell, or `null` when no rule matches. */
export function cellTone(format: ConditionalFormat | undefined, value: unknown): ConditionalFormatTone | null {
  if (!format) return null
  for (const rule of format.rules.slice(0, CONDITIONAL_FORMAT_MAX_RULES)) {
    if (ruleMatches(rule, value)) return rule.tone
  }
  return null
}

/** Column → format lookup (last declaration of a column wins). */
export function conditionalFormatMap(formats: readonly ConditionalFormat[] | undefined): Map<string, ConditionalFormat> {
  const map = new Map<string, ConditionalFormat>()
  for (const format of formats ?? []) map.set(format.column, format)
  return map
}

/** DS status token classes per tone (result table cells). */
export const TONE_CELL_CLASSES: Record<ConditionalFormatTone, string> = {
  success: 'bg-status-success-bg text-status-success-text',
  warning: 'bg-status-warning-bg text-status-warning-text',
  error: 'bg-status-error-bg text-status-error-text',
  info: 'bg-status-info-bg text-status-info-text',
  neutral: 'bg-status-neutral-bg text-status-neutral-text',
}

/**
 * Static fills for file formats that cannot read CSS tokens (XLSX cell
 * fills, PDF HTML). Light tints of the DS status palette.
 */
export const TONE_FILE_COLORS: Record<ConditionalFormatTone, { fill: string; text: string }> = {
  success: { fill: 'E7F6EC', text: '1E6B3A' },
  warning: { fill: 'FDF3E1', text: '8A5A00' },
  error: { fill: 'FDE8E8', text: 'A12828' },
  info: { fill: 'E6F0FD', text: '1F4E99' },
  neutral: { fill: 'F1F2F4', text: '3F4652' },
}
