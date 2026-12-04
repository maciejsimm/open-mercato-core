import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { Dataset, DatasetField, DateGranularity, FilterExpr, Sort } from '@open-mercato/shared/modules/reports/dsl'
import { ReportSnapshotRow } from '../data/entities'
import { aggregateGroupBy, aggregateSummary, type MeasureExpr as AggregatorMeasure, type Row } from './aggregator'
import { resolveDateRange } from './date-ranges'
import { bindRelativeDate, localDateOf } from './relative-dates'
import { DatasetNotAggregatableError } from './sql/errors'
import type { AggregateRequest, AggregateResponse } from './sql/aggregate'
import { parseSnapshotDatasetId, readSnapshotReadCap, SNAPSHOT_AT_FIELD } from './snapshots'

/**
 * In-memory query engine for snapshot datasets (spec 8). Snapshot rows are
 * encrypted JSON (`row_json`), so the SQL aggregation builder cannot read
 * them; the rows of one snapshot are bounded by its retention and the
 * per-capture group cap, and a run reads at most `OM_REPORTS_SNAPSHOT_READ_CAP`
 * rows (refused beyond, never silently truncated).
 */

export type SnapshotRowSource = (snapshotId: string, scope: { tenantId: string; organizationId: string }, cap: number) => Promise<Row[]>

/** Decrypted rows of one snapshot, `snapshot_at` as ISO string, oldest first. */
export async function loadSnapshotRows(
  em: EntityManager,
  snapshotId: string,
  scope: { tenantId: string; organizationId: string },
  cap: number,
): Promise<Row[]> {
  const records = await findWithDecryption(
    em,
    ReportSnapshotRow,
    { snapshotId, tenantId: scope.tenantId, organizationId: scope.organizationId } as Record<string, unknown>,
    { orderBy: { snapshotAt: 'ASC' }, limit: cap + 1 } as Record<string, unknown>,
    scope,
  )
  if (records.length > cap) {
    throw new DatasetNotAggregatableError('snapshot_too_large', `Snapshot has more than ${cap} stored rows; narrow its retention or the captured report`)
  }
  return records.map((record) => {
    const stored = record.rowJson && typeof record.rowJson === 'object' ? (record.rowJson as Row) : {}
    return { ...stored, [SNAPSHOT_AT_FIELD]: record.snapshotAt.toISOString() }
  })
}

let rowSourceOverride: SnapshotRowSource | null = null

/** Test seam: replace the row loader. */
export function __setSnapshotRowSource(source: SnapshotRowSource | null): void {
  rowSourceOverride = source
}

export async function readSnapshotDatasetRows(
  em: EntityManager | undefined,
  dataset: Dataset,
  scope: { tenantId: string; organizationId: string },
): Promise<Row[]> {
  const snapshotId = parseSnapshotDatasetId(dataset.id)
  if (!snapshotId) throw new Error('[internal] not a snapshot dataset')
  const cap = readSnapshotReadCap()
  if (rowSourceOverride) return rowSourceOverride(snapshotId, scope, cap)
  if (!em) throw new Error('[internal] snapshot datasets require aggregateDeps ({ em, container })')
  return loadSnapshotRows(em, snapshotId, scope, cap)
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

function fieldOf(dataset: Dataset, key: string): DatasetField | undefined {
  return dataset.fields.find((field) => field.key === key)
}

function isNumericKind(kind: string | undefined): boolean {
  return kind === 'integer' || kind === 'float' || kind === 'money'
}

function toComparable(value: unknown, kind: string | undefined): number | string | boolean | null {
  if (value === null || value === undefined || value === '') return null
  if (isNumericKind(kind)) {
    const n = typeof value === 'number' ? value : Number(value)
    return Number.isFinite(n) ? n : null
  }
  if (kind === 'datetime') {
    const ms = value instanceof Date ? value.getTime() : Date.parse(String(value))
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value
  return String(value)
}

function compare(a: number | string | boolean, b: number | string | boolean): number {
  if (typeof a === 'number' && typeof b === 'number') return a === b ? 0 : a < b ? -1 : 1
  const left = String(a)
  const right = String(b)
  return left === right ? 0 : left < right ? -1 : 1
}

function matchesLiteral(row: Row, field: string, op: string, value: unknown, kind: string | undefined): boolean {
  const actual = toComparable(row[field], kind)
  switch (op) {
    case 'is_null':
      return actual === null
    case 'is_not_null':
      return actual !== null
    case 'in':
    case 'nin': {
      const list = (Array.isArray(value) ? value : [value]).map((entry) => toComparable(entry, kind))
      const hit = actual !== null && list.some((entry) => entry !== null && compare(actual, entry) === 0)
      return op === 'in' ? hit : !hit
    }
    case 'between': {
      const bounds = Array.isArray(value) ? value : []
      const low = toComparable(bounds[0], kind)
      const high = toComparable(bounds[1], kind)
      if (actual === null) return false
      return (low === null || compare(actual, low) >= 0) && (high === null || compare(actual, high) <= 0)
    }
    case 'contains':
    case 'starts_with':
    case 'ends_with': {
      if (actual === null) return false
      const haystack = String(row[field]).toLowerCase()
      const needle = String(value ?? '').toLowerCase()
      if (op === 'contains') return haystack.includes(needle)
      if (op === 'starts_with') return haystack.startsWith(needle)
      return haystack.endsWith(needle)
    }
    default: {
      const expected = toComparable(value, kind)
      // `ne` drops NULL rows (SQL `<>`), the same semantics as the live engines.
      if (op === 'ne') return expected === null ? actual !== null : actual !== null && compare(actual, expected) !== 0
      if (actual === null || expected === null) return false
      const cmp = compare(actual, expected)
      if (op === 'eq') return cmp === 0
      if (op === 'gt') return cmp > 0
      if (op === 'gte') return cmp >= 0
      if (op === 'lt') return cmp < 0
      if (op === 'lte') return cmp <= 0
      throw new DatasetNotAggregatableError('snapshot_unsupported', `Filter operator '${op}' is not supported on snapshot datasets`)
    }
  }
}

export type SnapshotFilterOptions = { now: Date; timezone: string; kindOf: (field: string) => string | undefined }

/** Does `row` satisfy every filter (AND), with nested AND / OR groups? */
export function rowMatchesFilters(row: Row, filters: readonly FilterExpr[], options: SnapshotFilterOptions): boolean {
  return filters.every((filter) => rowMatchesFilter(row, filter, options))
}

function rowMatchesFilter(row: Row, filter: FilterExpr, options: SnapshotFilterOptions): boolean {
  switch (filter.kind) {
    case 'group':
      return filter.op === 'or'
        ? filter.children.some((child) => rowMatchesFilter(row, child, options))
        : filter.children.every((child) => rowMatchesFilter(row, child, options))
    case 'literal':
      return matchesLiteral(row, filter.field, filter.op, filter.value, options.kindOf(filter.field))
    case 'date_range': {
      const range = resolveDateRange(filter.token, options.now, { from: filter.from, to: filter.to })
      return matchesLiteral(row, filter.field, 'between', [range.from, range.to], options.kindOf(filter.field) ?? 'datetime')
    }
    case 'relative_date': {
      const kind = options.kindOf(filter.field)
      const bound = bindRelativeDate(filter, { now: options.now, timezone: options.timezone, fieldKind: kind === 'date' ? 'date' : 'datetime' })
      return rowMatchesFilter(row, bound, options)
    }
    case 'parameter':
      return true
  }
}

// ---------------------------------------------------------------------------
// Date buckets
// ---------------------------------------------------------------------------

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function isoDay(year: number, month: number, day: number): string {
  return `${year}-${pad(month)}-${pad(day)}`
}

/** Bucket start (`YYYY-MM-DD`) of a date / datetime value in `timezone`; ISO weeks start on Monday. */
export function dateBucket(value: unknown, granularity: DateGranularity, timezone: string): string | null {
  if (value === null || value === undefined || value === '') return null
  let local: { year: number; month: number; day: number }
  const text = String(value)
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (dateOnly) local = { year: Number(dateOnly[1]), month: Number(dateOnly[2]), day: Number(dateOnly[3]) }
  else {
    const ms = value instanceof Date ? value.getTime() : Date.parse(text)
    if (!Number.isFinite(ms)) return null
    local = localDateOf(ms, timezone)
  }
  switch (granularity) {
    case 'day':
      return isoDay(local.year, local.month, local.day)
    case 'week': {
      const utc = new Date(Date.UTC(local.year, local.month - 1, local.day))
      const dow = (utc.getUTCDay() + 6) % 7
      utc.setUTCDate(utc.getUTCDate() - dow)
      return isoDay(utc.getUTCFullYear(), utc.getUTCMonth() + 1, utc.getUTCDate())
    }
    case 'month':
      return isoDay(local.year, local.month, 1)
    case 'quarter':
      return isoDay(local.year, Math.floor((local.month - 1) / 3) * 3 + 1, 1)
    case 'year':
      return isoDay(local.year, 1, 1)
  }
}

// ---------------------------------------------------------------------------
// Aggregate (same contract as the SQL `runAggregate`)
// ---------------------------------------------------------------------------

function assertSupported(req: Pick<AggregateRequest, 'computed' | 'crossFilters' | 'otherBucket'>): void {
  if (req.computed?.buckets?.length || req.computed?.formulas?.length) {
    throw new DatasetNotAggregatableError('snapshot_unsupported', 'Buckets and row formulas are not supported on snapshot datasets')
  }
  if (req.crossFilters?.length) {
    throw new DatasetNotAggregatableError('snapshot_unsupported', 'Cross filters are not supported on snapshot datasets')
  }
  if (req.otherBucket) {
    throw new DatasetNotAggregatableError('snapshot_unsupported', 'The "Other" bucket is not supported on snapshot datasets')
  }
}

function sortRowsBy(rows: Row[], sort: readonly { alias: string; dir: 'asc' | 'desc' }[]): Row[] {
  if (!sort.length) return rows
  return [...rows].sort((a, b) => {
    for (const entry of sort) {
      const left = a[entry.alias]
      const right = b[entry.alias]
      let cmp: number
      if (left === right) cmp = 0
      else if (left === null || left === undefined) cmp = -1
      else if (right === null || right === undefined) cmp = 1
      else if (typeof left === 'number' && typeof right === 'number') cmp = left < right ? -1 : 1
      else cmp = String(left).localeCompare(String(right))
      if (cmp !== 0) return entry.dir === 'desc' ? -cmp : cmp
    }
    return 0
  })
}

function aggregatorMeasures(req: Pick<AggregateRequest, 'measures'>): AggregatorMeasure[] {
  return req.measures.map((measure) => ({ field: measure.field ?? '', aggregation: measure.fn, alias: measure.alias }))
}

/** Pure core: filters, date buckets, GROUP BY (+ ROLLUP), HAVING, sort and limit over in-memory rows. */
export function aggregateSnapshotRows(rows: readonly Row[], req: AggregateRequest, now: Date = new Date(), maxGroups = Number.POSITIVE_INFINITY): AggregateResponse {
  assertSupported(req)
  const kindOf = (field: string) => fieldOf(req.dataset, field)?.kind
  const filtered = rows.filter((row) => rowMatchesFilters(row, req.filters, { now, timezone: req.timezone, kindOf }))
  const sampled = typeof req.sampleRows === 'number' && req.sampleRows > 0 ? filtered.slice(0, req.sampleRows) : filtered
  const projected = sampled.map((row) => {
    const out: Row = { ...row }
    for (const dimension of req.dimensions) {
      const value = row[dimension.field]
      out[dimension.alias] = dimension.granularity ? dateBucket(value, dimension.granularity, req.timezone) : value ?? null
    }
    return out
  })
  const measures = aggregatorMeasures(req)
  const aliases = req.dimensions.map((dimension) => dimension.alias)
  let groups: Row[] = aliases.length ? aggregateGroupBy({ rows: projected, groupBy: aliases, measures }) : [aggregateSummary({ rows: projected, measures })]
  if (req.having?.length) {
    const kindOfAlias = (alias: string) => (req.measures.some((measure) => measure.alias === alias) ? 'float' : kindOf(alias))
    groups = groups.filter((row) => rowMatchesFilters(row, req.having ?? [], { now, timezone: req.timezone, kindOf: kindOfAlias }))
  }
  groups = sortRowsBy(groups, req.sort ?? [])
  const groupCount = groups.length
  const limit = Math.min(typeof req.limit === 'number' && req.limit > 0 ? req.limit : Number.POSITIVE_INFINITY, maxGroups)
  const truncatedGroups = groups.length > limit
  if (truncatedGroups) groups = groups.slice(0, limit)
  if (req.rollup && aliases.length) {
    const allowed = new Set(groups.map((row) => JSON.stringify(aliases.map((alias) => row[alias] ?? null))))
    const kept = projected.filter((row) => allowed.has(JSON.stringify(aliases.map((alias) => row[alias] ?? null))))
    const detail = groups.map((row) => ({ ...row, _level: 0 }))
    const subtotals: Row[] = []
    for (let level = aliases.length - 1; level >= 1; level--) {
      const prefix = aliases.slice(0, level)
      for (const row of aggregateGroupBy({ rows: kept, groupBy: prefix, measures })) {
        const subtotal: Row = { ...row, _level: level }
        for (const alias of aliases.slice(level)) subtotal[alias] = null
        subtotals.push(subtotal)
      }
    }
    const total: Row = { ...aggregateSummary({ rows: kept, measures }), _level: -1 }
    for (const alias of aliases) total[alias] = null
    groups = [...detail, ...subtotals, total]
  }
  return { rows: groups, groupCount, truncatedGroups, mode: req.sampleRows ? 'sample' : 'full' }
}

/** `runAggregate` for snapshot datasets. */
export async function runSnapshotAggregate(em: EntityManager | undefined, req: AggregateRequest, maxGroups: number, now: Date = new Date()): Promise<AggregateResponse> {
  if (req.explainOnly) return { rows: [], groupCount: 0, truncatedGroups: false, mode: 'full' }
  const rows = await readSnapshotDatasetRows(em, req.dataset, { tenantId: req.tenantId, organizationId: req.organizationId })
  return aggregateSnapshotRows(rows, req, now, maxGroups)
}

// ---------------------------------------------------------------------------
// Flat lists
// ---------------------------------------------------------------------------

export type SnapshotListRequest = {
  dataset: Dataset
  fields: readonly string[]
  filters: readonly FilterExpr[]
  sort: readonly Sort[]
  timezone: string
  /** Rows to return, from `offset`. */
  pageSize: number
  offset: number
  limit?: number
}

/** Filter, sort and page snapshot rows; `total` counts every match (bounded by `limit`). */
export function listSnapshotRows(rows: readonly Row[], req: SnapshotListRequest, now: Date = new Date()): { rows: Row[]; total: number } {
  const kindOf = (field: string) => fieldOf(req.dataset, field)?.kind
  const filtered = rows.filter((row) => rowMatchesFilters(row, req.filters, { now, timezone: req.timezone, kindOf }))
  const sort = req.sort.length ? req.sort : (req.dataset.defaultSort ?? [])
  const sorted = sortRowsBy(filtered, sort.map((entry) => ({ alias: entry.field, dir: entry.dir })))
  const bounded = typeof req.limit === 'number' && req.limit > 0 ? sorted.slice(0, req.limit) : sorted
  const page = bounded.slice(req.offset, req.offset + req.pageSize).map((row) => {
    const out: Row = {}
    for (const field of req.fields) out[field] = row[field] ?? null
    return out
  })
  return { rows: page, total: bounded.length }
}
