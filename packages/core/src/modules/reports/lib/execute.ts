import {
  effectiveChartGroupBy,
  measureAlias,
  type Dataset,
  type DateGranularity,
  type MeasureExpr,
  type FilterExpr,
  type ParameterDef,
  type ReportColumnDescriptor,
  type ReportDefinition,
  type Sort as DslSort,
} from '@open-mercato/shared/modules/reports/dsl'
import { SortDir, type Filter, type QueryEngine, type QueryOptions } from '@open-mercato/shared/lib/query/types'
import { buildColumnDescriptors, definitionMeasures, describeField } from './columns'
import { createProfiler, shouldEnableProfiler, type Profiler } from '@open-mercato/shared/lib/profiler'
import { bindFiltersToParameters, resolveParameters } from './parameters'
import { translateFlatList } from './query-translator'
import { resolveFkLabels } from './fk-labels'
import { readFieldValue, type Row } from './aggregator'
import { loadDataset } from './datasets-registry'
import { collectReferencedFieldPaths, FieldAclDeniedError, isFieldVisible, validateDefinitionAgainstAcl } from './field-redact'
import { PIVOT_OTHER_COLUMN, pivotGroupRows, readPivotMaxCols } from './pivot'
import { buildKeysetFilters, cursorAfterRow, decodeCursor, keysetSort, KEYSET_TIEBREAKER } from './keyset'
import { readTierConfig, type CostEstimate } from './tiers'
import { ReportTimeoutError } from './sql/errors'
import {
  readMaxGroups,
  runAggregate,
  type AggregateDeps,
  type AggregateFunction,
  type AggregateMeasure,
  type AggregateRequest,
  type AggregateResponse,
} from './sql/aggregate'

function createReportsProfiler(definition: ReportDefinition, dataset: Dataset): Profiler {
  const target = `${definition.type}:${dataset.id}`
  const enabled = shouldEnableProfiler(target) || shouldEnableProfiler(`reports.${definition.type}`)
  return createProfiler({
    scope: 'reports',
    target,
    label: `reports:${target}`,
    loggerLabel: '[reports:profile]',
    enabled,
  })
}

export type ExecutionInput = {
  dataset: Dataset
  definition: ReportDefinition
  /** The features of the **running** user, not the report owner. */
  userFeatures: ReadonlySet<string>
  tenantId: string
  organizationId: string
  /** Raw parameter values from the request body / URL / schedule frozen state. */
  params?: Record<string, unknown>
  /** Parameter declarations from the report (preferred) or dataset.parameters fallback. */
  parameterDefs?: ParameterDef[]
  /**
   * Flat-list multi-page read cap (exports / schedules / async). Defaults to
   * `OM_REPORTS_INMEMORY_CAP` (25 000). Aggregated reports ignore it: they
   * aggregate in SQL and are bounded by `OM_REPORTS_MAX_GROUPS` instead.
   */
  inMemoryCap?: number
  /** Pin the clock when resolving relative date-range tokens. */
  now?: Date
  /**
   * Running user id. Forwarded with `userFeatures` to the QueryEngine so the
   * row-level RBAC layer (sync `*.querying` subscribers, query enrichers)
   * applies to report reads exactly like it does to CRUD list reads.
   */
  userId?: string
  /** Flat-list page (1-based). Aggregated reports always read every page up to the cap. */
  page?: number
  /**
   * Flat-list only: read every page up to the cap instead of one page.
   * Used by exports, schedules and async runs, which must deliver the full
   * result set, not the first screen.
   */
  readAllPages?: boolean
  /** Resolve `meta.fkLabels` after execution (default true). */
  resolveFkLabels?: boolean
  /** Required for aggregated types: request `em` + DI container for the SQL aggregation builder. */
  aggregateDeps?: AggregateDeps
  /** IANA timezone for date buckets (default `UTC`). */
  timezone?: string
  /** Statement timeout for the aggregate (default `OM_REPORTS_AGGREGATE_TIMEOUT_MS`, 30 s). */
  timeoutMs?: number
  /** Aborting cancels the running statement (`pg_cancel_backend`). */
  signal?: AbortSignal
  /** Aggregate over the first N filtered rows only (preview sample mode). */
  sampleRows?: number
  /** Flat-list keyset cursor (`meta.nextCursor` of the previous page). Wins over `page`. */
  cursor?: string
  /** Flat-list page size (≤ 100). */
  pageSize?: number
}

export type ExecutionResult = {
  mode: 'sync'
  rows: Record<string, unknown>[]
  total: number
  meta: {
    duration_ms: number
    truncated: boolean
    cap: number
    /** Field list the caller can use to drive a header row (aggregated reports only). */
    fields?: string[]
    /** One descriptor per output column (kind, currency, format) — drives display formatting. */
    columns?: ReportColumnDescriptor[]
    /** Money measure columns aggregated over rows with more than one currency. */
    mixedCurrencyColumns?: string[]
    /** Raw rows read before aggregation (legacy in-memory path; no longer set). */
    scannedRows?: number
    /** Groups returned by the SQL aggregate (aggregated reports only). */
    groupCount?: number
    /** The aggregate ran over a row sample (`sampleRows`). */
    sample?: boolean
    /** Builder warnings, e.g. grouping a non-indexed field on a `large` dataset. */
    warnings?: ReportWarning[]
    /** Display labels for fk values in `rows` (`id → label`), resolved with the running user's ACL. */
    fkLabels?: Record<string, string>
    /** Flat lists: cursor of the next keyset page (absent on the last page). */
    nextCursor?: string
    /** Flat lists: `total` is a floor (`OM_LIST_COUNT_CAP`); offer "Count all". */
    totalIsFloor?: boolean
    /** Flat lists: page size used. */
    pageSize?: number
  }
}

export type AsyncDispatch = {
  mode: 'async'
  reason: 'over_cap' | 'requested'
  estimatedRows: number
  cap: number
}

/** Row cap for async runs (`OM_REPORTS_ASYNC_CAP`, default 100 000). */
export function readAsyncCap(): number {
  const raw = process.env.OM_REPORTS_ASYNC_CAP
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 100_000
}

/** Flat-list multi-page read cap (`OM_REPORTS_INMEMORY_CAP`, default 25 000). Not used for aggregates. */
export function readEnvCap(): number {
  const raw = process.env.OM_REPORTS_INMEMORY_CAP
  if (!raw) return 25_000
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 25_000
}

/**
 * Execute a report definition synchronously over the QueryEngine.
 *
 * Enforcement order matches the spec's three-point ACL contract:
 *   1. validate the definition against the **running** user's features
 *      (never the owner's)
 *   2. resolve + bind parameters
 *   3. translate to QueryOptions and pin tenant/org scopes
 *   4. run; if the result is at the cap we mark it truncated so the
 *      caller can offer async re-dispatch
 */
export async function executeFlatList(
  queryEngine: QueryEngine,
  input: ExecutionInput,
): Promise<ExecutionResult> {
  if (input.definition.type !== 'flat_list') {
    throw new Error(`executeFlatList only supports flat_list (got '${input.definition.type}')`)
  }
  const flatDefinition = input.definition
  const profiler = createReportsProfiler(input.definition, input.dataset)
  try {
    // Step 1: field-ACL — re-resolved against the running user.
    await profiler.measure('field-acl', () => {
      validateDefinitionAgainstAcl(input.definition, input.dataset, input.userFeatures)
    })

    // Step 2: parameter resolution + filter binding.
    const now = input.now ?? new Date()
    const boundFilters = await profiler.measure('parameters', () => {
      const resolved = resolveParameters(input.params, input.parameterDefs, now)
      return bindFiltersToParameters(input.definition.filters, resolved, now)
    })

    // Step 3: query translation. `definition.limit` bounds both the page
    // size and the number of rows a paged run can reach.
    const cap = Math.max(1, input.inMemoryCap ?? readEnvCap())
    const limit = typeof flatDefinition.limit === 'number' && flatDefinition.limit > 0 ? flatDefinition.limit : undefined
    const requestedPageSize = Math.min(100, Math.max(1, Math.floor(input.pageSize ?? 100)))
    const baseOpts = await profiler.measure('translate', () =>
      translateFlatList(input.definition, input.dataset, {
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        filters: boundFilters,
        pageSize: Math.min(cap, requestedPageSize, limit ?? 100),
        page: Math.max(1, input.page ?? 1),
        rbac: { userId: input.userId, userFeatures: [...input.userFeatures] },
      }),
    )
    // `id` is always the final sort key: stable paging and a keyset tiebreaker.
    const order = keysetSort(baseOpts.sort)
    const selected = new Set(baseOpts.fields ?? [])
    const extraFields = [KEYSET_TIEBREAKER, ...order.map((entry) => entry.field)].filter((field) => !selected.has(field))
    const opts: QueryOptions = {
      ...baseOpts,
      fields: [...(baseOpts.fields ?? []), ...extraFields],
      sort: order.map((entry) => ({ field: entry.field, dir: entry.dir === 'desc' ? SortDir.Desc : SortDir.Asc })),
    }
    const stripExtras = (row: Record<string, unknown>) => {
      if (!extraFields.length) return row
      const out = { ...row }
      for (const field of extraFields) delete out[field]
      return out
    }

    // Step 4: run + measure.
    const started = Date.now()
    let rows: Record<string, unknown>[]
    let total: number
    let readAllTruncated = false
    let totalIsFloor = false
    let nextCursor: string | undefined
    const pageSize = opts.page?.pageSize ?? 100
    if (input.readAllPages) {
      const read = await profiler.measure('query.execute', () =>
        readPagesUntilCap(
          queryEngine,
          input.dataset.entityType,
          opts,
          limit !== undefined ? Math.min(cap, limit) : cap,
        ),
      )
      rows = read.rows.map(stripExtras)
      total = read.total ?? rows.length
      readAllTruncated = read.hitCap && rows.length < (limit ?? Number.POSITIVE_INFINITY)
    } else {
      const cursor = decodeCursor(input.cursor)
      const keysetFilters = cursor ? buildKeysetFilters(order, cursor) : null
      const offset = cursor ? cursor.o : (Math.max(1, input.page ?? 1) - 1) * pageSize
      if (limit !== undefined && offset >= limit) {
        rows = []
        total = limit
      } else {
        const pageOpts: QueryOptions = keysetFilters
          ? { ...opts, filters: [...((opts.filters as Filter[] | undefined) ?? []), ...keysetFilters], page: { page: 1, pageSize } }
          : { ...opts, page: { page: Math.floor(offset / pageSize) + 1, pageSize } }
        const result = await profiler.measure('query.execute', () => queryEngine.query(input.dataset.entityType, pageOpts))
        let raw = result.items as Record<string, unknown>[]
        if (limit !== undefined && offset + raw.length > limit) raw = raw.slice(0, Math.max(0, limit - offset))
        totalIsFloor = Boolean(result.meta?.listCountCapWarning)
        const reported = typeof result.total === 'number' ? result.total : raw.length
        // Under keyset the engine counts the rows after the cursor only.
        const absolute = keysetFilters ? offset + reported : reported
        total = limit !== undefined ? Math.min(absolute, limit) : absolute
        if (limit !== undefined && absolute >= limit) totalIsFloor = false
        const reached = offset + raw.length
        const more = raw.length === pageSize && reached < (limit ?? Number.POSITIVE_INFINITY) && (totalIsFloor || reached < total)
        if (more && raw.length) nextCursor = cursorAfterRow(order, raw[raw.length - 1], reached) ?? undefined
        rows = raw.map(stripExtras)
      }
    }
    const duration_ms = Date.now() - started
    const truncated = input.readAllPages ? readAllTruncated : false

    profiler.end({ rows: rows.length, total, truncated, cap })
    return {
      mode: 'sync',
      rows,
      total,
      meta: {
        duration_ms,
        truncated,
        cap,
        pageSize,
        ...(nextCursor ? { nextCursor } : {}),
        ...(totalIsFloor ? { totalIsFloor: true } : {}),
        columns: input.definition.fields.map((key) => {
          const descriptor = describeField(input.dataset, key)
          const override = input.definition.columnFormats?.[key]
          return override ? { ...descriptor, format: { ...(descriptor.format ?? {}), ...override } } : descriptor
        }),
      },
    }
  } catch (err) {
    profiler.end({ error: err instanceof Error ? err.message : String(err) })
    throw err
  }
}

/**
 * Decide if a definition should be dispatched to the async worker before any
 * query is issued. Phase 1 uses a simple heuristic: if the caller explicitly
 * requested async mode, or the dataset declares an estimated row count
 * exceeding the in-memory cap, switch to async. The full cap is then
 * authoritative; the async worker streams results into the attachments
 * module.
 */
export function shouldDispatchAsync(
  estimatedRows: number,
  requested: 'sync' | 'async' | undefined,
  cap: number = readEnvCap(),
): AsyncDispatch | null {
  if (requested === 'async') return { mode: 'async', reason: 'requested', estimatedRows, cap }
  if (estimatedRows > cap) return { mode: 'async', reason: 'over_cap', estimatedRows, cap }
  return null
}

/**
 * Row-count probe used before a sync run: a `pageSize: 1` query whose
 * `total` tells us whether the report would scan more than the in-memory
 * cap. Same filters, scope and RBAC context as the real run.
 */
export async function estimateReportRows(queryEngine: QueryEngine, input: ExecutionInput): Promise<number> {
  validateDefinitionAgainstAcl(input.definition, input.dataset, input.userFeatures)
  // Aggregates run in SQL and return at most OM_REPORTS_MAX_GROUPS rows, so
  // the source row count no longer decides sync vs async (the EXPLAIN-based
  // cost guard of spec 3 does).
  if (input.definition.type !== 'flat_list') return 0
  const now = input.now ?? new Date()
  const resolved = resolveParameters(input.params, input.parameterDefs, now)
  const boundFilters = bindFiltersToParameters(input.definition.filters, resolved, now)
  const opts = translateFlatList(input.definition, input.dataset, {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    filters: boundFilters,
    pageSize: 1,
    page: 1,
    rbac: { userId: input.userId, userFeatures: [...input.userFeatures] },
  })
  const probe = await queryEngine.query(input.dataset.entityType, { ...opts, page: { page: 1, pageSize: 1 } })
  if (typeof probe.total === 'number') return probe.total
  return probe.items.length
}

/**
 * Read every page (`pageSize ≤ 100`, the platform cap) until `cap` rows are
 * collected or a short page proves the result set is exhausted.
 *
 * `total` is trusted only when the engine reports it exactly: under
 * `meta.listCountCapWarning` (`OM_LIST_COUNT_CAP`) it is a floor, so paging
 * ignores it and `total` is returned as `null`. `hitCap` is true when more
 * rows exist beyond `cap` (verified with a one-row probe when the total is
 * unknown), so callers can flag the result as truncated.
 */
export async function readPagesUntilCap(
  queryEngine: QueryEngine,
  entityType: Dataset['entityType'],
  baseOpts: QueryOptions,
  cap: number,
): Promise<{ rows: Row[]; total: number | null; hitCap: boolean }> {
  const pageSize = Math.min(100, Math.max(1, cap))
  const rows: Row[] = []
  let total: number | null = null
  let totalIsFloor = false
  let exhausted = false
  for (let page = 1; rows.length < cap; page += 1) {
    const result = await queryEngine.query(entityType, { ...baseOpts, page: { page, pageSize } })
    const items = result.items as Row[]
    if (result.meta?.listCountCapWarning) totalIsFloor = true
    if (typeof result.total === 'number') total = result.total
    for (const item of items) {
      if (rows.length >= cap) break
      rows.push(item)
    }
    if (items.length < pageSize) {
      exhausted = true
      break
    }
    if (!totalIsFloor && total !== null && page * pageSize >= total) {
      exhausted = true
      break
    }
  }
  const exactTotal = totalIsFloor ? null : total
  let hitCap = false
  if (!exhausted && rows.length >= cap) {
    if (exactTotal !== null) {
      hitCap = exactTotal > rows.length
    } else {
      const probe = await queryEngine.query(entityType, { ...baseOpts, page: { page: cap + 1, pageSize: 1 } })
      hitCap = probe.items.length > 0
    }
  }
  return { rows, total: exactTotal, hitCap }
}

// ============================================================================
// Aggregated execution paths (grouped / pivot / chart / summary) — SQL
// ============================================================================

const DEFAULT_AGGREGATE_TIMEOUT_MS = 30_000

/** Statement timeout for interactive aggregate runs (`OM_REPORTS_AGGREGATE_TIMEOUT_MS`, default 30 s). */
export function readAggregateTimeoutMs(): number {
  const raw = process.env.OM_REPORTS_AGGREGATE_TIMEOUT_MS
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_AGGREGATE_TIMEOUT_MS
}

/**
 * Statement timeout for worker-run aggregates: the `async` tier budget
 * (`OM_REPORTS_ASYNC_TIMEOUT_MS`, default 10 min). The legacy
 * `OM_REPORTS_BACKGROUND_TIMEOUT_MS` still wins when set.
 */
export function readBackgroundAggregateTimeoutMs(): number {
  const raw = process.env.OM_REPORTS_BACKGROUND_TIMEOUT_MS
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : readTierConfig().asyncTimeoutMs
}

type AggregatedDefinition = Exclude<ReportDefinition, { type: 'flat_list' }>

/** Group keys of an aggregated definition (pivot: rows then cols). */
export function definitionGroupKeys(definition: AggregatedDefinition): string[] {
  switch (definition.type) {
    case 'grouped':
      return definition.groupBy
    case 'chart':
      return effectiveChartGroupBy(definition)
    case 'pivot':
      return [...definition.rows, ...definition.cols]
    case 'summary':
      return []
  }
}

function definitionGranularity(definition: AggregatedDefinition): Record<string, DateGranularity> {
  if (definition.type === 'summary') return {}
  return definition.granularity ?? {}
}

/** Field refs (`<joinId>.<field>`) that address a declared many-to-one join. */
function referencedJoinIds(definition: ReportDefinition, dataset: Dataset): string[] {
  const joinIds = new Set((dataset.joins ?? []).map((join) => join.id))
  const out = new Set<string>()
  const datasetKeys = new Set(dataset.fields.map((field) => field.key))
  for (const path of collectReferencedFieldPaths(definition)) {
    if (datasetKeys.has(path)) continue
    const dot = path.indexOf('.')
    if (dot > 0 && joinIds.has(path.slice(0, dot))) out.add(path.slice(0, dot))
  }
  return Array.from(out)
}

/**
 * Load the joined datasets a definition references, with the running user's
 * visibility and the joined dataset's own field ACL.
 */
async function resolveJoinedDatasets(
  definition: ReportDefinition,
  dataset: Dataset,
  userFeatures: ReadonlySet<string>,
): Promise<Record<string, Dataset>> {
  const out: Record<string, Dataset> = {}
  const denied: string[] = []
  for (const joinId of referencedJoinIds(definition, dataset)) {
    const join = dataset.joins?.find((entry) => entry.id === joinId)
    if (!join) continue
    const target = out[join.dataset] ?? (await loadDataset(join.dataset, userFeatures))
    if (!target) {
      denied.push(joinId)
      continue
    }
    out[join.dataset] = target
    for (const path of collectReferencedFieldPaths(definition)) {
      if (!path.startsWith(`${joinId}.`)) continue
      const field = path.slice(joinId.length + 1)
      if (!isFieldVisible(field, target.fieldAcl, userFeatures).allowed) denied.push(path)
    }
  }
  if (denied.length) throw new FieldAclDeniedError(denied)
  return out
}

/**
 * Builder warnings for `large` datasets: grouping or range-filtering a field
 * that is not in `indexedFields` likely scans the table.
 */
export function indexWarnings(definition: AggregatedDefinition, dataset: Dataset): ReportWarning[] {
  if (!dataset.large) return []
  const indexed = new Set(dataset.indexedFields ?? [])
  const fields = new Set<string>()
  for (const key of definitionGroupKeys(definition)) fields.add(key)
  const walk = (filters: FilterExpr[] | undefined) => {
    for (const filter of filters ?? []) {
      if (filter.kind === 'group') walk(filter.children)
      else if (filter.kind === 'date_range') fields.add(filter.field)
      else if (filter.op === 'gt' || filter.op === 'gte' || filter.op === 'lt' || filter.op === 'lte' || filter.op === 'between') fields.add(filter.field)
    }
  }
  walk(definition.filters)
  return Array.from(fields)
    .filter((field) => !indexed.has(field))
    .map((field) => ({ code: 'non_indexed_field' as const, field }))
}

export type ReportWarning = { code: 'non_indexed_field'; field: string }

/**
 * Build an enum-aware comparator map for the supplied dataset. Each entry
 * maps a field key → enum option index lookup, so a value declared first
 * in the dataset's `options` array sorts before later ones (default enum
 * order). Fields that aren't enums, or enums without inline `options`,
 * are absent from the map and fall back to `compareValues`.
 */
function buildEnumOrderMap(dataset: Dataset): Map<string, (v: unknown) => number> {
  const map = new Map<string, (v: unknown) => number>()
  for (const f of dataset.fields) {
    if (f.kind !== 'enum') continue
    const enumField = f as { options?: Array<string | number | { value: string | number }> }
    const opts = Array.isArray(enumField.options) ? enumField.options : []
    if (opts.length === 0) continue
    const order = new Map<string, number>()
    opts.forEach((opt, i) => {
      const v = typeof opt === 'object' && opt !== null ? String((opt as { value: unknown }).value) : String(opt)
      order.set(v, i)
    })
    map.set(f.key, (value) => {
      if (value == null) return Number.MAX_SAFE_INTEGER
      const idx = order.get(String(value))
      return idx == null ? Number.MAX_SAFE_INTEGER : idx
    })
  }
  return map
}

/**
 * Default ascending sort over the leading enum keys (declared option order),
 * used when a report does not specify its own sort. Non-enum keys keep the
 * aggregator's first-seen order.
 */
function naturalEnumSort(
  keys: readonly string[],
  enumOrder: Map<string, (v: unknown) => number>,
): DslSort[] | undefined {
  const sort: DslSort[] = []
  for (const key of keys) {
    if (!enumOrder.has(key)) break
    sort.push({ field: key, dir: 'asc' })
  }
  return sort.length ? sort : undefined
}

function sortRows(
  rows: Row[],
  sort: DslSort[] | undefined,
  enumOrder?: Map<string, (v: unknown) => number>,
): Row[] {
  if (!sort?.length) return rows
  const sorted = [...rows]
  sorted.sort((a, b) => {
    for (const s of sort) {
      const av = readFieldValue(a, s.field)
      const bv = readFieldValue(b, s.field)
      const enumIdx = enumOrder?.get(s.field)
      let cmp: number
      if (enumIdx) {
        const ai = enumIdx(av)
        const bi = enumIdx(bv)
        cmp = ai === bi ? 0 : ai < bi ? -1 : 1
      } else {
        cmp = compareValues(av, bv)
      }
      if (cmp !== 0) return s.dir === 'desc' ? -cmp : cmp
    }
    return 0
  })
  return sorted
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0
  if (a == null && b == null) return 0
  if (a == null) return -1
  if (b == null) return 1
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0
  return String(a).localeCompare(String(b))
}

/**
 * Generic dispatcher — pick the right execution path for the definition
 * type. flat_list delegates to `executeFlatList`. Aggregated types run one
 * SQL aggregate (`lib/sql/aggregate.ts`) in Postgres; there is no in-memory
 * fallback (decision D3).
 *
 * Returned shape is always `{ mode: 'sync', rows, total, meta }`. For
 * pivot, `rows` is wide-format (one row per row-key combination with
 * one column per col-key combination); for summary it's a single row;
 * for grouped/chart it's one row per group.
 */
export async function executeReport(
  queryEngine: QueryEngine,
  input: ExecutionInput,
): Promise<ExecutionResult> {
  const out = await executeReportRows(queryEngine, input)
  if (input.resolveFkLabels === false) return out
  const fkLabels = await resolveFkLabels(queryEngine, {
    dataset: input.dataset,
    columns: out.meta.columns,
    rows: out.rows,
    userFeatures: input.userFeatures,
    userId: input.userId,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
  })
  return Object.keys(fkLabels).length ? { ...out, meta: { ...out.meta, fkLabels } } : out
}

function toAggregateFunction(aggregation: MeasureExpr['aggregation']): AggregateFunction {
  return aggregation
}

function buildAggregateMeasures(measures: readonly MeasureExpr[]): AggregateMeasure[] {
  const seen = new Set<string>()
  const out: AggregateMeasure[] = []
  for (const measure of measures) {
    const alias = measureAlias(measure)
    if (seen.has(alias)) continue
    seen.add(alias)
    out.push({ fn: toAggregateFunction(measure.aggregation), field: measure.field, alias })
  }
  return out
}

/** Map the definition to an aggregate request (without scope / runtime knobs). */
export function buildAggregateShape(definition: AggregatedDefinition): Pick<
  AggregateRequest,
  'dimensions' | 'measures' | 'rollup' | 'having' | 'sort' | 'limit' | 'otherBucket'
> {
  const granularity = definitionGranularity(definition)
  const dimensions = definitionGroupKeys(definition).map((field) => ({
    field,
    alias: field,
    ...(granularity[field] ? { granularity: granularity[field] } : {}),
  }))
  switch (definition.type) {
    case 'grouped':
      return {
        dimensions,
        measures: buildAggregateMeasures(definition.measures),
        rollup: definition.rollup === true,
        having: definition.having,
        sort: (definition.sort ?? []).map((entry) => ({ alias: entry.field, dir: entry.dir })),
        limit: definition.limit,
        otherBucket: definition.otherBucket === true && typeof definition.limit === 'number',
      }
    case 'chart':
      return {
        dimensions,
        measures: buildAggregateMeasures(definition.measures ?? []),
        having: definition.having,
        limit: definition.limit,
        otherBucket: definition.otherBucket === true && typeof definition.limit === 'number',
      }
    case 'pivot':
      return { dimensions, measures: definition.value ? buildAggregateMeasures([definition.value]) : [] }
    case 'summary':
      return { dimensions: [], measures: buildAggregateMeasures(definition.measures) }
  }
}

function applyCurrencyInfo(
  columns: ReportColumnDescriptor[],
  currencies: AggregateResponse['currencies'],
  groupKeys: readonly string[],
  pivotValueAlias?: string,
): string[] {
  const mixed: string[] = []
  for (const column of columns) {
    if (column.kind !== 'money' || !column.aggregation || !column.currencyField) continue
    if (groupKeys.includes(column.currencyField)) continue
    const alias = pivotValueAlias ?? column.key
    const info = currencies?.[alias]
    if (!info) {
      delete column.currencyField
      continue
    }
    delete column.currencyField
    if (info.mixed) {
      mixed.push(column.key)
      delete column.currency
    } else if (info.codes.length === 1) {
      column.currency = info.codes[0]
    }
  }
  return mixed
}

async function executeReportRows(
  queryEngine: QueryEngine,
  input: ExecutionInput,
): Promise<ExecutionResult> {
  if (input.definition.type === 'flat_list') {
    const out = await executeFlatList(queryEngine, input)
    return { ...out, meta: { ...out.meta, fields: input.definition.fields } }
  }

  const profiler = createReportsProfiler(input.definition, input.dataset)
  const definition = input.definition
  try {
    await profiler.measure('field-acl', () => {
      validateDefinitionAgainstAcl(definition, input.dataset, input.userFeatures)
    })
    const joinedDatasets = await resolveJoinedDatasets(definition, input.dataset, input.userFeatures)
    const now = input.now ?? new Date()
    const boundFilters = await profiler.measure('parameters', () => {
      const resolved = resolveParameters(input.params, input.parameterDefs, now)
      return bindFiltersToParameters(definition.filters, resolved, now)
    })
    if (!input.aggregateDeps) {
      throw new Error('[internal] executeReport: aggregated reports require aggregateDeps ({ em, container })')
    }

    const shape = buildAggregateShape(definition)
    const started = Date.now()
    const aggregate = await profiler.measure('sql.aggregate', () =>
      runAggregate(input.aggregateDeps as AggregateDeps, {
        dataset: input.dataset,
        joinedDatasets,
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        userId: input.userId,
        userFeatures: [...input.userFeatures],
        filters: boundFilters,
        ...shape,
        timezone: input.timezone ?? 'UTC',
        timeoutMs: input.timeoutMs ?? readAggregateTimeoutMs(),
        signal: input.signal,
        sampleRows: input.sampleRows,
      }),
    )

    const enumOrder = buildEnumOrderMap(input.dataset)
    let rows: Row[] = aggregate.rows
    let outFields: string[] = []
    let pivotValueAlias: string | undefined
    let pivotHasOther = false

    if (definition.type === 'grouped') {
      if (!definition.sort?.length && !definition.rollup) {
        rows = sortRows(rows, naturalEnumSort(definition.groupBy, enumOrder), enumOrder)
      }
      if (aggregate.otherRow) rows = [...rows, aggregate.otherRow]
      outFields = [...definition.groupBy, ...shape.measures.map((m) => m.alias)]
    } else if (definition.type === 'chart') {
      const keys = effectiveChartGroupBy(definition)
      rows = sortRows(rows, naturalEnumSort(keys, enumOrder), enumOrder)
      if (aggregate.otherRow) rows = [...rows, aggregate.otherRow]
      outFields = [...keys, ...shape.measures.map((m) => m.alias)]
    } else if (definition.type === 'summary') {
      outFields = shape.measures.map((m) => m.alias)
    } else {
      const value = definition.value
      pivotValueAlias = value ? measureAlias(value) : undefined
      if (!value || !pivotValueAlias) {
        rows = []
        outFields = [...definition.rows]
      } else {
        const pivot = pivotGroupRows({
          groups: rows,
          rowKeys: definition.rows,
          colKeys: definition.cols,
          valueAlias: pivotValueAlias,
          aggregation: value.aggregation,
          maxCols: readPivotMaxCols(),
          sortRowHeaders: (headers) => sortRows(headers, naturalEnumSort(definition.rows, enumOrder), enumOrder),
          sortColHeaders: (headers) => sortRows(headers, naturalEnumSort(definition.cols, enumOrder), enumOrder),
        })
        rows = pivot.rows
        pivotHasOther = pivot.hasOtherColumn
        outFields = [...definition.rows, ...pivot.columns]
      }
    }

    const columns = buildColumnDescriptors(definition, input.dataset, outFields)
    const granularity = definitionGranularity(definition)
    for (const column of columns) {
      const unit = granularity[column.key]
      if (unit && definitionGroupKeys(definition).includes(column.key)) {
        column.kind = 'date'
        column.granularity = unit
      }
      if (pivotHasOther && column.key === PIVOT_OTHER_COLUMN) column.labelKey = 'reports.pivot.otherColumn'
    }
    const mixedCurrencyColumns = applyCurrencyInfo(columns, aggregate.currencies, definitionGroupKeys(definition), pivotValueAlias)
    const warnings = indexWarnings(definition, input.dataset)
    const duration_ms = Date.now() - started
    const cap = readMaxGroups()
    profiler.end({ rows: rows.length, groups: aggregate.groupCount, truncated: aggregate.truncatedGroups })
    return {
      mode: 'sync',
      rows,
      total: rows.length,
      meta: {
        duration_ms,
        truncated: aggregate.truncatedGroups,
        cap,
        fields: outFields,
        columns,
        groupCount: aggregate.groupCount,
        ...(aggregate.mode === 'sample' ? { sample: true } : {}),
        ...(mixedCurrencyColumns.length > 0 ? { mixedCurrencyColumns } : {}),
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    }
  } catch (err) {
    profiler.end({ error: err instanceof Error ? err.message : String(err) })
    throw err
  }
}

// ============================================================================
// Cost estimate + exact count (execution tiers)
// ============================================================================

async function bindForSql(input: ExecutionInput): Promise<{ filters: FilterExpr[]; joinedDatasets: Record<string, Dataset> }> {
  validateDefinitionAgainstAcl(input.definition, input.dataset, input.userFeatures)
  const joinedDatasets = await resolveJoinedDatasets(input.definition, input.dataset, input.userFeatures)
  const now = input.now ?? new Date()
  const resolved = resolveParameters(input.params, input.parameterDefs, now)
  return { filters: bindFiltersToParameters(input.definition.filters, resolved, now), joinedDatasets }
}

function requireAggregateDeps(input: ExecutionInput): AggregateDeps {
  if (!input.aggregateDeps) throw new Error('[internal] reports: SQL estimates require aggregateDeps ({ em, container })')
  return input.aggregateDeps
}

const DEFAULT_EXPLAIN_TIMEOUT_MS = 2_000

/**
 * Planner estimate (`EXPLAIN`) of the statement a run would issue. Flat lists
 * are estimated as a `count(*)` over the same filters and scope. Returns
 * `null` when the statement cannot be explained (dataset not aggregatable in
 * SQL, e.g. a row-dropping `*.queried` subscriber): the tier's
 * `statement_timeout` is then the only guard.
 */
export async function estimateReportCost(input: ExecutionInput): Promise<CostEstimate | null> {
  const deps = requireAggregateDeps(input)
  const { filters, joinedDatasets } = await bindForSql(input)
  const shape =
    input.definition.type === 'flat_list'
      ? { dimensions: [], measures: [{ fn: 'count' as const, alias: 'count' }] }
      : buildAggregateShape(input.definition)
  try {
    const out = await runAggregate(deps, {
      dataset: input.dataset,
      joinedDatasets,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      userId: input.userId,
      userFeatures: [...input.userFeatures],
      filters,
      ...shape,
      timezone: input.timezone ?? 'UTC',
      timeoutMs: Math.min(input.timeoutMs ?? DEFAULT_EXPLAIN_TIMEOUT_MS, DEFAULT_EXPLAIN_TIMEOUT_MS),
      signal: input.signal,
      explainOnly: true,
    })
    if (!out.estimate) return null
    return { scanRows: out.estimate.scanRows, seqScans: out.estimate.seqScans }
  } catch (err) {
    if (err instanceof FieldAclDeniedError) throw err
    if (err instanceof Error && 'code' in err && (err as { code?: string }).code === 'report_cancelled') throw err
    return null
  }
}

/**
 * Exact row count of a flat list ("Count all"), one SQL `count(*)` with the
 * same filters, scope and row-level RBAC as the list. Bounded by `timeoutMs`.
 */
export async function countFlatList(input: ExecutionInput): Promise<{ total: number; durationMs: number }> {
  if (input.definition.type !== 'flat_list') throw new Error('[internal] countFlatList only supports flat_list')
  const deps = requireAggregateDeps(input)
  const { filters } = await bindForSql(input)
  const started = Date.now()
  const out = await runAggregate(deps, {
    dataset: input.dataset,
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    userId: input.userId,
    userFeatures: [...input.userFeatures],
    filters,
    dimensions: [],
    measures: [{ fn: 'count', alias: 'count' }],
    timezone: input.timezone ?? 'UTC',
    timeoutMs: input.timeoutMs ?? readAggregateTimeoutMs(),
    signal: input.signal,
  })
  const raw = Number(out.rows[0]?.count ?? 0)
  const limit = input.definition.limit
  const total = typeof limit === 'number' && limit > 0 ? Math.min(raw, limit) : raw
  return { total: Number.isFinite(total) ? total : 0, durationMs: Date.now() - started }
}

/**
 * Soft time budget for statements that cannot carry `statement_timeout`
 * (flat lists run through the QueryEngine). Rejects with
 * `ReportTimeoutError` when `timeoutMs` elapses; the statement itself is not
 * cancelled.
 */
export async function withSoftTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReportTimeoutError(timeoutMs)), Math.max(1, timeoutMs))
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
