import type { EntityManager } from '@mikro-orm/postgresql'
import { sql, type Kysely } from 'kysely'
import {
  fieldGranularities,
  isFieldAggregatable,
  isFieldGroupable,
  type Dataset,
  type DatasetField,
  type FilterExpr,
} from '@open-mercato/shared/modules/reports/dsl'
import type { EntityId } from '@open-mercato/shared/modules/entities'
import type { Filter as EngineFilter, QueryOptions } from '@open-mercato/shared/lib/query/types'
import { normalizeFilters } from '@open-mercato/shared/lib/query/join-utils'
import {
  isEncryptedLikeField,
  resolveEncryptedLikeFieldSet,
  resolveRegisteredEntityTableName,
} from '@open-mercato/shared/lib/query/engine'
import {
  collectQuerySubscribers,
  entityIdToEventEntity,
  reapplyScopeGuards,
  runBeforeQueryEvent,
} from '@open-mercato/shared/lib/query/query-extension-runner'
import { getEnrichersForEntity } from '@open-mercato/shared/lib/crud/enricher-registry'
import { listEntityMetadataFromRegistry } from '@open-mercato/shared/lib/db/entityMetadata'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { findEntityIdsBySearchTokens } from '@open-mercato/shared/lib/search/tokenLookup'
import { translateFilterExprs, UnsupportedFilterError } from '../query-translator'
import {
  buildAggregateStatement,
  buildExplainStatement,
  columnNames,
  isDateGranularity,
  isSafeIdentifier,
  planHasOtherRow,
  type AggregateFunction,
  type AggregatePlan,
  type DateGranularity,
  type PlanFilter,
  type PlanHaving,
  type PlanJoin,
  type ResolvedField,
} from './build'
import {
  AggregateBlockedError,
  AggregateNotRowSafeError,
  DatasetNotAggregatableError,
  FieldNotAggregatableError,
  ReportCancelledError,
  ReportTimeoutError,
} from './errors'

export type { AggregateFunction, DateGranularity } from './build'

export type AggregateDimension = {
  /** Dataset field key, `cf:<key>`, or `<joinId>.<field>` for a many-to-one join. */
  field: string
  /** Date / datetime fields only. */
  granularity?: DateGranularity
  alias: string
}

export type AggregateMeasure = { fn: AggregateFunction; field?: string; alias: string }

export type AggregateRequest = {
  dataset: Dataset
  /** Datasets reachable through `dataset.joins[].dataset`, keyed by dataset id. Needed for `<joinId>.<field>` refs. */
  joinedDatasets?: Readonly<Record<string, Dataset>>
  tenantId: string
  organizationId: string
  userId?: string
  userFeatures: readonly string[]
  /** Already parameter-bound. */
  filters: FilterExpr[]
  dimensions: AggregateDimension[]
  measures: AggregateMeasure[]
  rollup?: boolean
  /** Literal filters on measure / dimension aliases. */
  having?: FilterExpr[]
  sort?: { alias: string; dir: 'asc' | 'desc' }[]
  /** Groups returned; capped by `OM_REPORTS_MAX_GROUPS`. */
  limit?: number
  /** Additive measures only (`count`, `sum`); others are `null` in the Other row. */
  otherBucket?: boolean
  /** IANA timezone used for date buckets. */
  timezone: string
  /** Aggregate over the first N filtered rows (preview sample mode). */
  sampleRows?: number
  timeoutMs: number
  signal?: AbortSignal
  explainOnly?: boolean
}

export type AggregateCurrencyInfo = {
  /** Distinct currency codes seen across the returned groups (upper-cased). */
  codes: string[]
  /** True when any group or the set of groups carries more than one currency. */
  mixed: boolean
}

export type AggregateEstimate = {
  rows: number
  cost: number
  seqScans: { table: string; rows: number }[]
  /** Rows the plan reads from its scan nodes (leaf scans summed); drives the cost guard. */
  scanRows: number
}

export type AggregateResponse = {
  /** ROLLUP rows carry `_level` (0 = detail, n = subtotal prefix length, -1 = grand total). */
  rows: Record<string, unknown>[]
  groupCount: number
  truncatedGroups: boolean
  otherRow?: Record<string, unknown>
  estimate?: AggregateEstimate
  mode: 'full' | 'sample'
  /** Per money measure alias (only when the dataset declares a `currencyField` that is not a dimension). */
  currencies?: Record<string, AggregateCurrencyInfo>
}

export type AggregateDeps = {
  em: EntityManager
  container: { resolve: <T = unknown>(name: string) => T }
}

const DEFAULT_MAX_GROUPS = 10_000

/** Hard cap on returned groups (`OM_REPORTS_MAX_GROUPS`, default 10 000). */
export function readMaxGroups(): number {
  const raw = process.env.OM_REPORTS_MAX_GROUPS
  const n = raw ? Number(raw) : NaN
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_GROUPS
}

// ---------------------------------------------------------------------------
// Row safety (D3)
// ---------------------------------------------------------------------------

/**
 * Names of result-modifying query extensions for `entityType` that are not
 * marked `aggregateSafe`. A non-empty result means SQL aggregates could count
 * rows the list path hides, so the dataset is "list only".
 */
export function collectRowSafetyBlockers(entityType: string): string[] {
  const eventEntity = entityIdToEventEntity(entityType)
  const blockers: string[] = []
  for (const subscriber of collectQuerySubscribers(`${eventEntity}.queried`)) {
    if (subscriber.metadata.aggregateSafe === true) continue
    blockers.push(`subscriber:${subscriber.metadata.id ?? subscriber.metadata.event}`)
  }
  for (const engine of ['basic', 'hybrid'] as const) {
    for (const entry of getEnrichersForEntity(eventEntity, { surface: 'query-engine', engine })) {
      const config = entry.enricher.queryEngine
      if (!config?.enabled) continue
      if (config.aggregateSafe === true) continue
      const name = `enricher:${entry.enricher.id}`
      if (!blockers.includes(name)) blockers.push(name)
    }
  }
  return blockers
}

export function assertRowSafe(entityType: string): void {
  const blockers = collectRowSafetyBlockers(entityType)
  if (blockers.length) throw new AggregateNotRowSafeError(entityType, blockers)
}

/** Whether a many-to-one join target can be read without its own row-level RBAC. */
function joinHasRowRbac(entityType: string): boolean {
  const eventEntity = entityIdToEventEntity(entityType)
  return collectQuerySubscribers(`${eventEntity}.querying`).length > 0
}

// ---------------------------------------------------------------------------
// Schema resolution (ORM metadata only, fail closed)
// ---------------------------------------------------------------------------

type TableSchema = { table: string; columns: ReadonlySet<string> }

type MetadataProperty = { fieldNames?: string[]; persist?: boolean }
type MetadataEntry = { tableName?: string; props?: MetadataProperty[]; properties?: Record<string, MetadataProperty> }

export function readTableColumns(em: EntityManager, table: string): ReadonlySet<string> | null {
  const registry = (em as unknown as { getMetadata?: () => unknown }).getMetadata?.()
  for (const raw of listEntityMetadataFromRegistry(registry)) {
    const meta = raw as unknown as MetadataEntry
    if (meta.tableName !== table) continue
    const props = meta.props ?? Object.values(meta.properties ?? {})
    const columns = new Set<string>()
    for (const prop of props) {
      if (prop.persist === false) continue
      for (const name of prop.fieldNames ?? []) columns.add(name)
    }
    return columns
  }
  return null
}

function resolveTableSchema(em: EntityManager, entityType: EntityId): TableSchema {
  const table = resolveRegisteredEntityTableName(em, entityType)
  if (!table || !isSafeIdentifier(table)) throw new DatasetNotAggregatableError('table_unresolved', `No registered table for entity '${entityType}'`)
  const columns = readTableColumns(em, table)
  if (!columns) throw new DatasetNotAggregatableError('table_unresolved', `No ORM metadata for table '${table}'`)
  if (!columns.has('tenant_id')) throw new DatasetNotAggregatableError('unscoped_table', `Table '${table}' has no tenant_id column`)
  return { table, columns }
}

function snakeCase(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`)
}

type FieldContext = {
  dataset: Dataset
  base: TableSchema
  joins: Map<string, { join: PlanJoin; dataset: Dataset; schema: TableSchema }>
  em: EntityManager
  joinedDatasets: Readonly<Record<string, Dataset>>
}

function datasetField(dataset: Dataset, key: string): DatasetField | undefined {
  return dataset.fields.find((field) => field.key === key)
}

function resolveJoin(ctx: FieldContext, joinId: string) {
  const existing = ctx.joins.get(joinId)
  if (existing) return existing
  const declared = ctx.dataset.joins?.find((join) => join.id === joinId)
  if (!declared) return null
  if (declared.cardinality !== 'many-to-one') {
    throw new FieldNotAggregatableError([joinId], 'only many-to-one joins can be aggregated')
  }
  const target = ctx.joinedDatasets[declared.dataset]
  if (!target) throw new FieldNotAggregatableError([joinId], `joined dataset '${declared.dataset}' is not visible`)
  assertRowSafe(target.entityType)
  if (joinHasRowRbac(target.entityType)) {
    throw new FieldNotAggregatableError([joinId], 'joined entity applies row-level RBAC')
  }
  const schema = resolveTableSchema(ctx.em, target.entityType)
  if (!ctx.base.columns.has(declared.on.local) || !schema.columns.has(declared.on.remote)) {
    throw new DatasetNotAggregatableError('join_unresolved', `Join '${joinId}' columns are not mapped`)
  }
  const entry = {
    join: {
      id: joinId,
      table: schema.table,
      localColumn: declared.on.local,
      remoteColumn: declared.on.remote,
      hasTenant: true,
      hasOrganization: schema.columns.has('organization_id'),
      hasDeletedAt: schema.columns.has('deleted_at'),
    },
    dataset: target,
    schema,
  }
  ctx.joins.set(joinId, entry)
  return entry
}

/** Resolve a dataset-declared field reference into a SQL source. */
function resolveDatasetField(ctx: FieldContext, ref: string): ResolvedField {
  const declared = datasetField(ctx.dataset, ref)
  if (declared?.kind === 'custom_field' && 'customField' in declared) {
    const key = declared.customField.key
    if (!isSafeIdentifier(key)) throw new FieldNotAggregatableError([ref], 'unsafe custom field key')
    return { ref, kind: declared.kind, source: 'cf', cfKey: key, valueKind: declared.customField.valueKind }
  }
  if (ref.startsWith('cf:')) {
    const key = ref.slice(3)
    if (!declared) throw new FieldNotAggregatableError([ref], 'field is not declared by the dataset')
    if (!isSafeIdentifier(key)) throw new FieldNotAggregatableError([ref], 'unsafe custom field key')
    return { ref, kind: declared.kind, source: 'cf', cfKey: key }
  }
  if (declared) {
    if (!ctx.base.columns.has(declared.key)) throw new FieldNotAggregatableError([ref], 'field is not a column of the dataset table')
    return { ref, kind: declared.kind, source: 'base', column: declared.key }
  }
  const dot = ref.indexOf('.')
  if (dot > 0) {
    const joinId = ref.slice(0, dot)
    const fieldKey = ref.slice(dot + 1)
    const entry = resolveJoin(ctx, joinId)
    if (entry) {
      const target = datasetField(entry.dataset, fieldKey)
      if (!target) throw new FieldNotAggregatableError([ref], 'field is not declared by the joined dataset')
      if (!entry.schema.columns.has(fieldKey)) throw new FieldNotAggregatableError([ref], 'joined field is not a column')
      return { ref, kind: target.kind, source: 'join', joinId, column: fieldKey }
    }
  }
  throw new FieldNotAggregatableError([ref], 'field is not declared by the dataset')
}

/**
 * Resolve a filter field coming from the definition or from a `*.querying`
 * subscriber. Subscriber filters may target any base column (camelCase is
 * mapped to snake_case). Unknown fields fail closed — dropping an RBAC
 * filter would widen the aggregate.
 */
function resolveFilterField(ctx: FieldContext, ref: string): ResolvedField {
  if (datasetField(ctx.dataset, ref) || ref.startsWith('cf:') || ref.includes('.')) {
    return resolveDatasetField(ctx, ref)
  }
  for (const candidate of [ref, snakeCase(ref)]) {
    if (isSafeIdentifier(candidate) && ctx.base.columns.has(candidate)) {
      return { ref, kind: 'text', source: 'base', column: candidate }
    }
  }
  throw new UnsupportedFilterError(`Filter field '${ref}' cannot be applied by SQL aggregation`)
}

// ---------------------------------------------------------------------------
// Encryption guard (D3)
// ---------------------------------------------------------------------------

type EncryptionServiceLike = {
  getEncryptedFieldNames?: (
    entityId: string,
    tenantId: string | null,
    organizationId?: string | null,
    options?: { ignoreRuntimeHealth?: boolean },
  ) => Promise<readonly string[]>
}

function tryResolve<T>(container: AggregateDeps['container'], name: string): T | null {
  try {
    return container.resolve<T>(name) ?? null
  } catch {
    return null
  }
}

async function encryptedFieldSet(deps: Pick<AggregateDeps, 'container'>, entityType: string, tenantId: string): Promise<ReadonlySet<string>> {
  if (!isTenantDataEncryptionEnabled()) return new Set()
  const service = tryResolve<EncryptionServiceLike>(deps.container, 'tenantEncryptionService')
  const read = service?.getEncryptedFieldNames?.bind(service)
  if (!read) {
    throw new DatasetNotAggregatableError('encryption_unknown', 'Encryption is enabled but the encryption map cannot be read')
  }
  return resolveEncryptedLikeFieldSet(
    () => read(entityType, tenantId, null, { ignoreRuntimeHealth: true }),
    entityType,
    tenantId,
  )
}

async function encryptedCustomFieldKeys(db: Kysely<any>, entityType: string, tenantId: string, keys: string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set()
  const result = await sql<{ key: string; config_json: unknown }>`select key, config_json from custom_field_defs where entity_id = ${entityType} and key in (${sql.join(keys.map((key) => sql`${key}`), sql`, `)}) and deleted_at is null and (tenant_id = ${tenantId} or tenant_id is null)`.execute(db)
  const out = new Set<string>()
  for (const row of result.rows) {
    const config = row.config_json
    if (config && typeof config === 'object' && (config as { encrypted?: unknown }).encrypted === true) out.add(row.key)
  }
  return out
}

/** Fields used as dimension / measure input / range filter. Equality filters on encrypted fields stay allowed. */
type GuardedUse = { field: ResolvedField; use: 'dimension' | 'measure' | 'range_filter' }

async function assertNoEncryptedUse(deps: AggregateDeps, db: Kysely<any>, ctx: FieldContext, tenantId: string, uses: GuardedUse[]): Promise<void> {
  const denied = new Set<string>()
  for (const { field } of uses) {
    const declared = field.source === 'join'
      ? datasetField(ctx.joins.get(field.joinId)?.dataset ?? ctx.dataset, field.column)
      : datasetField(ctx.dataset, field.ref)
    if (declared && (declared.encrypted === true || declared.aggregatable === false)) denied.add(field.ref)
  }
  const baseFields = uses.filter((use) => use.field.source === 'base')
  if (baseFields.length) {
    const encrypted = await encryptedFieldSet(deps, ctx.dataset.entityType, tenantId)
    for (const { field } of baseFields) {
      if (field.source === 'base' && isEncryptedLikeField(encrypted, field.column)) denied.add(field.ref)
    }
  }
  const joinFields = uses.filter((use) => use.field.source === 'join')
  for (const { field } of joinFields) {
    if (field.source !== 'join') continue
    const entry = ctx.joins.get(field.joinId)
    if (!entry) continue
    const encrypted = await encryptedFieldSet(deps, entry.dataset.entityType, tenantId)
    if (isEncryptedLikeField(encrypted, field.column)) denied.add(field.ref)
  }
  const cfKeys = uses.flatMap((use) => (use.field.source === 'cf' ? [use.field.cfKey] : []))
  if (cfKeys.length) {
    const encryptedKeys = await encryptedCustomFieldKeys(db, ctx.dataset.entityType, tenantId, Array.from(new Set(cfKeys)))
    for (const { field } of uses) {
      if (field.source === 'cf' && encryptedKeys.has(field.cfKey)) denied.add(field.ref)
    }
  }
  if (denied.size) throw new FieldNotAggregatableError(Array.from(denied), 'encrypted fields cannot be grouped, aggregated or range-filtered')
}

export type DatasetAggregationInfo = {
  aggregatable: boolean
  /** Row-safety blockers (subscriber / enricher ids) when not aggregatable. */
  blockers: string[]
  fields: Record<string, { groupable: boolean; aggregatable: boolean; granularities: DateGranularity[] }>
}

/**
 * Static + tenant-specific aggregation capabilities of a dataset, used by
 * `GET /api/reports/datasets/:id` so the builder disables aggregated report
 * types and non-groupable fields up front.
 */
export async function describeDatasetAggregation(
  deps: Pick<AggregateDeps, 'container'>,
  dataset: Dataset,
  tenantId: string,
): Promise<DatasetAggregationInfo> {
  const blockers = collectRowSafetyBlockers(dataset.entityType)
  let encrypted: ReadonlySet<string> = new Set()
  try {
    encrypted = await encryptedFieldSet(deps, dataset.entityType, tenantId)
  } catch {
    encrypted = new Set(dataset.fields.map((field) => field.key))
  }
  const fields: DatasetAggregationInfo['fields'] = {}
  for (const field of dataset.fields) {
    const isEncrypted = field.encrypted === true || isEncryptedLikeField(encrypted, field.key)
    fields[field.key] = {
      groupable: !isEncrypted && isFieldGroupable(field),
      aggregatable: !isEncrypted && isFieldAggregatable(field),
      granularities: isEncrypted ? [] : fieldGranularities(field),
    }
  }
  return { aggregatable: blockers.length === 0, blockers, fields }
}

// ---------------------------------------------------------------------------
// Plan assembly
// ---------------------------------------------------------------------------

const RANGE_OPS = new Set(['gt', 'gte', 'lt', 'lte'])
const TEXT_MATCH_OPS = new Set(['like', 'ilike'])

/**
 * Text match on an encrypted column: ILIKE over ciphertext matches nothing,
 * so — like the query engine — resolve ids through the `search_tokens` index
 * and filter by id. When the index was not consulted the run fails closed.
 */
async function resolveEncryptedTextMatch(db: Kysely<any>, req: AggregateRequest, field: ResolvedField, value: unknown): Promise<string[]> {
  const term = String(value ?? '').replace(/%/g, ' ').trim()
  const result = await findEntityIdsBySearchTokens({
    db,
    entityType: req.dataset.entityType,
    query: term,
    fields: field.source === 'base' ? [field.column] : [],
    scope: { tenantId: req.tenantId, organizationId: req.organizationId },
  })
  if (!result.matched) {
    throw new FieldNotAggregatableError([field.ref], `encrypted text match unavailable (${result.reason})`)
  }
  return result.ids
}

function havingFromFilters(filters: FilterExpr[] | undefined): PlanHaving[] {
  const out: PlanHaving[] = []
  for (const filter of filters ?? []) {
    if (filter.kind === 'group' && filter.op === 'and') {
      out.push(...havingFromFilters(filter.children))
      continue
    }
    if (filter.kind !== 'literal') {
      throw new UnsupportedFilterError('HAVING supports literal conditions on measure aliases only')
    }
    const op = filter.op
    if (op === 'contains' || op === 'starts_with' || op === 'ends_with') {
      throw new UnsupportedFilterError(`HAVING does not support '${op}'`)
    }
    out.push({ alias: filter.field, op, value: filter.value })
  }
  return out
}

function validateTimezone(timezone: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    return timezone
  } catch {
    throw new UnsupportedFilterError(`Unknown timezone '${timezone}'`)
  }
}

function measureNeedsCurrency(field: ResolvedField | undefined, fn: AggregateFunction): boolean {
  if (!field || field.kind !== 'money') return false
  return fn === 'sum' || fn === 'avg' || fn === 'min' || fn === 'max'
}

type PreparedAggregate = { plan: AggregatePlan; moneyAliases: Set<string>; countAliases: Set<string> }

async function prepareAggregate(deps: AggregateDeps, req: AggregateRequest): Promise<PreparedAggregate> {
  if (!req.tenantId) throw new Error('[internal] runAggregate: tenantId is required')
  if (!req.organizationId) throw new Error('[internal] runAggregate: organizationId is required')
  const em = deps.em
  const db = (em as unknown as { getKysely: () => Kysely<any> }).getKysely()

  assertRowSafe(req.dataset.entityType)
  const base = resolveTableSchema(em, req.dataset.entityType)
  const ctx: FieldContext = { dataset: req.dataset, base, joins: new Map(), em, joinedDatasets: req.joinedDatasets ?? {} }

  const guarded: GuardedUse[] = []
  const dimensions = req.dimensions.map((dimension) => {
    const field = resolveDatasetField(ctx, dimension.field)
    const declared = field.source === 'join' ? undefined : datasetField(req.dataset, dimension.field)
    if (declared?.groupable === false) throw new FieldNotAggregatableError([dimension.field], 'field is not groupable')
    if (dimension.granularity !== undefined) {
      if (!isDateGranularity(dimension.granularity)) throw new UnsupportedFilterError(`Unknown granularity '${String(dimension.granularity)}'`)
      const temporal = field.kind === 'date' || field.kind === 'datetime' ||
        (field.source === 'cf' && (field.valueKind === 'date' || field.valueKind === 'datetime'))
      if (!temporal) throw new FieldNotAggregatableError([dimension.field], 'granularity applies to date fields only')
    }
    guarded.push({ field, use: 'dimension' })
    return { field, granularity: dimension.granularity, alias: dimension.alias }
  })
  const measures = req.measures.map((measure) => {
    const wantsField = measure.fn !== 'count' && typeof measure.field === 'string' && measure.field.length > 0 && measure.field !== '*'
    const field = wantsField ? resolveDatasetField(ctx, measure.field as string) : undefined
    if (field) guarded.push({ field, use: 'measure' })
    return { fn: measure.fn, field, alias: measure.alias }
  })

  const dimensionRefs = new Set(req.dimensions.map((dimension) => dimension.field))
  const currencyChecks: AggregatePlan['currencyChecks'] = []
  const moneyAliases = new Set<string>()
  for (const measure of measures) {
    if (measure.field?.kind === 'money') moneyAliases.add(measure.alias)
    if (!measureNeedsCurrency(measure.field, measure.fn)) continue
    const declared = measure.field && measure.field.source === 'base' ? datasetField(req.dataset, measure.field.ref) : undefined
    const currencyField = declared?.currencyField
    if (!currencyField || dimensionRefs.has(currencyField)) continue
    currencyChecks.push({ measureAlias: measure.alias, currency: resolveDatasetField(ctx, currencyField) })
  }

  const engineFilters: EngineFilter[] = translateFilterExprs(req.filters)
  const eventEntity = entityIdToEventEntity(req.dataset.entityType)
  const query: QueryOptions = {
    filters: engineFilters,
    tenantId: req.tenantId,
    organizationId: req.organizationId,
    fields: Array.from(new Set([...dimensions.map((d) => d.field.ref), ...measures.flatMap((m) => (m.field ? [m.field.ref] : []))])),
    extensions: { userId: req.userId, userFeatures: [...req.userFeatures] },
  }
  const before = await runBeforeQueryEvent(
    {
      eventId: `${eventEntity}.querying`,
      entity: eventEntity,
      timing: 'before',
      engine: 'hybrid',
      mode: 'aggregate',
      query,
      userId: req.userId,
      organizationId: req.organizationId,
      tenantId: req.tenantId,
      em,
    },
    { resolve: <T = unknown>(name: string) => deps.container.resolve<T>(name) },
  )
  if (!before.ok) throw new AggregateBlockedError(before.errorMessage ?? 'Query blocked by subscriber', before.errorStatus ?? 422)
  const effective = reapplyScopeGuards(before.modifiedQuery ? { ...query, ...before.modifiedQuery } : query, req.tenantId, req.organizationId)

  const normalized = normalizeFilters(effective.filters)
  const textMatchesBase = normalized.some((filter) => TEXT_MATCH_OPS.has(String(filter.op)))
  const baseEncrypted = textMatchesBase ? await encryptedFieldSet(deps, req.dataset.entityType, req.tenantId) : new Set<string>()
  const filters: PlanFilter[] = []
  for (const filter of normalized) {
    const field = resolveFilterField(ctx, String(filter.field))
    const orGroup = filter.orGroup ? { orGroup: filter.orGroup } : {}
    if (TEXT_MATCH_OPS.has(String(filter.op)) && field.source === 'base' && isEncryptedLikeField(baseEncrypted, field.column)) {
      const ids = await resolveEncryptedTextMatch(db, req, field, filter.value)
      filters.push({ field: { ref: 'id', kind: 'id', source: 'base', column: 'id' }, op: 'in', value: ids, ...orGroup })
      continue
    }
    if (RANGE_OPS.has(String(filter.op)) || TEXT_MATCH_OPS.has(String(filter.op))) guarded.push({ field, use: 'range_filter' })
    filters.push({ field, op: filter.op, value: filter.value, ...orGroup })
  }

  await assertNoEncryptedUse(deps, db, ctx, req.tenantId, guarded)

  const maxGroups = readMaxGroups()
  const requestedLimit = typeof req.limit === 'number' && req.limit > 0 ? Math.floor(req.limit) : maxGroups
  const aliases = new Set([...dimensions.map((d) => d.alias), ...measures.map((m) => m.alias)])
  const having = havingFromFilters(req.having)
  for (const entry of having) {
    if (!aliases.has(entry.alias)) throw new UnsupportedFilterError(`HAVING references unknown alias '${entry.alias}'`)
  }
  const sort = (req.sort ?? []).filter((entry) => aliases.has(entry.alias))

  const usesCustomFields = [...dimensions.map((d) => d.field), ...measures.flatMap((m) => (m.field ? [m.field] : [])), ...filters.map((f) => f.field), ...currencyChecks.map((c) => c.currency)]
    .some((field) => field.source === 'cf')

  const plan: AggregatePlan = {
    baseTable: base.table,
    entityType: req.dataset.entityType,
    scope: {
      tenantId: effective.tenantId ?? req.tenantId,
      organizationId: req.organizationId,
      hasOrganization: base.columns.has('organization_id'),
      hasDeletedAt: base.columns.has('deleted_at'),
    },
    joins: Array.from(ctx.joins.values()).map((entry) => entry.join),
    usesCustomFields,
    filters,
    dimensions,
    measures,
    currencyChecks,
    rollup: req.rollup === true && dimensions.length > 0,
    having,
    sort,
    limit: Math.min(requestedLimit, maxGroups),
    otherBucket: req.otherBucket === true,
    timezone: validateTimezone(req.timezone || 'UTC'),
    sampleRows: req.sampleRows,
  }
  const countAliases = new Set(measures.filter((m) => m.fn === 'count' || m.fn === 'count_distinct').map((m) => m.alias))
  return { plan, moneyAliases, countAliases }
}

// ---------------------------------------------------------------------------
// Execution: dedicated connection, statement timeout, cancellation
// ---------------------------------------------------------------------------

const QUERY_CANCELED = '57014'

function isQueryCanceled(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === QUERY_CANCELED)
}

/**
 * Run `statement` in its own transaction (one pinned pool connection) with
 * `SET LOCAL statement_timeout`. On `signal` abort, `pg_cancel_backend(pid)`
 * is issued from another connection.
 */
async function executeGuarded<T>(
  db: Kysely<any>,
  statement: { execute: (executor: Kysely<any>) => Promise<{ rows: T[] }> },
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T[]> {
  if (signal?.aborted) throw new ReportCancelledError()
  const timeout = Math.max(1, Math.floor(timeoutMs))
  try {
    return await db.transaction().execute(async (trx) => {
      await sql`select set_config('statement_timeout', ${String(timeout)}, true)`.execute(trx)
      const pidResult = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx)
      const pid = pidResult.rows[0]?.pid
      const onAbort = () => {
        if (typeof pid === 'number') void sql`select pg_cancel_backend(${pid})`.execute(db).catch(() => undefined)
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        if (signal?.aborted) throw new ReportCancelledError()
        const result = await statement.execute(trx as unknown as Kysely<any>)
        return result.rows
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    })
  } catch (err) {
    if (err instanceof ReportCancelledError) throw err
    if (isQueryCanceled(err)) {
      if (signal?.aborted) throw new ReportCancelledError()
      throw new ReportTimeoutError(timeout)
    }
    throw err
  }
}

// ---------------------------------------------------------------------------
// Result mapping
// ---------------------------------------------------------------------------

type PlanNode = { 'Node Type'?: string; 'Relation Name'?: string; 'Plan Rows'?: number; 'Total Cost'?: number; Plans?: PlanNode[] }

const SCAN_NODE_TYPES = new Set(['Seq Scan', 'Index Scan', 'Index Only Scan', 'Bitmap Heap Scan', 'Parallel Seq Scan'])

export function parseExplain(raw: unknown): AggregateEstimate {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
  const root = (Array.isArray(parsed) ? parsed[0] : parsed) as { Plan?: PlanNode } | undefined
  const plan = root?.Plan
  const seqScans: { table: string; rows: number }[] = []
  let scanRows = 0
  const walk = (node: PlanNode | undefined) => {
    if (!node) return
    const type = node['Node Type'] ?? ''
    if (type === 'Seq Scan' && node['Relation Name']) {
      seqScans.push({ table: node['Relation Name'], rows: Number(node['Plan Rows'] ?? 0) })
    }
    if (SCAN_NODE_TYPES.has(type)) scanRows += Number(node['Plan Rows'] ?? 0)
    for (const child of node.Plans ?? []) walk(child)
  }
  walk(plan)
  return { rows: Number(plan?.['Plan Rows'] ?? 0), cost: Number(plan?.['Total Cost'] ?? 0), seqScans, scanRows }
}

function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return value
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/**
 * Numeric transport: money aggregates stay exact decimal strings (no JS float
 * sums), counts become numbers, other numerics become numbers.
 */
function normalizeMeasureValue(value: unknown, alias: string, prepared: PreparedAggregate): unknown {
  if (value === null || value === undefined) return null
  if (prepared.countAliases.has(alias)) return toNumberOrNull(value)
  if (prepared.moneyAliases.has(alias)) return typeof value === 'number' ? String(value) : value
  if (typeof value === 'string' && /^-?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(value.trim())) return Number(value)
  return value
}

function levelOf(row: Record<string, unknown>, dimensionCount: number): number {
  let kept = 0
  for (let index = 0; index < dimensionCount; index += 1) {
    if (Number(row[columnNames.grouping(index)] ?? 0) === 0) kept += 1
  }
  if (dimensionCount > 0 && kept === 0) return -1
  return kept === dimensionCount ? 0 : kept
}

export function mapAggregateRows(raw: Record<string, unknown>[], prepared: PreparedAggregate): Omit<AggregateResponse, 'mode' | 'estimate'> {
  const { plan } = prepared
  const detail: Record<string, unknown>[] = []
  let otherRaw: Record<string, unknown> | undefined
  for (const row of raw) {
    if (row[columnNames.other] === true || row[columnNames.other] === 't') otherRaw = row
    else detail.push(row)
  }
  const truncatedGroups = detail.length > plan.limit
  const kept = truncatedGroups ? detail.slice(0, plan.limit) : detail

  const currencies: Record<string, AggregateCurrencyInfo> = {}
  plan.currencyChecks.forEach((check, index) => {
    const codes = new Set<string>()
    let mixed = false
    const scan = (row: Record<string, unknown>) => {
      const code = row[columnNames.currencyMin(index)]
      const count = toNumberOrNull(row[columnNames.currencyCount(index)]) ?? 0
      if (count > 1) mixed = true
      if (typeof code === 'string' && code.length) codes.add(code.toUpperCase())
    }
    kept.forEach(scan)
    if (otherRaw) scan(otherRaw)
    if (codes.size > 1) mixed = true
    currencies[check.measureAlias] = { codes: Array.from(codes).sort(), mixed }
  })

  const project = (row: Record<string, unknown>, isOther: boolean): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    plan.dimensions.forEach((dimension, index) => {
      out[dimension.alias] = isOther ? null : row[columnNames.dimension(index)] ?? null
    })
    plan.measures.forEach((measure, index) => {
      out[measure.alias] = normalizeMeasureValue(row[columnNames.measure(index)], measure.alias, prepared)
    })
    if (plan.rollup) out._level = levelOf(row, plan.dimensions.length)
    return out
  }

  const rows = kept.map((row) => project(row, false))
  const result: Omit<AggregateResponse, 'mode' | 'estimate'> = {
    rows,
    groupCount: rows.length,
    truncatedGroups,
  }
  if (planHasOtherRow(plan) && otherRaw) result.otherRow = { ...project(otherRaw, true), _other: true }
  if (plan.currencyChecks.length) result.currencies = currencies
  return result
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Run one SQL aggregate for a reports dataset. Interface shaped like a future
 * `QueryEngine.aggregate()` (decision D2). Refuses (never falls back) when the
 * dataset cannot be aggregated safely (D3).
 */
export async function runAggregate(deps: AggregateDeps, req: AggregateRequest): Promise<AggregateResponse> {
  const prepared = await prepareAggregate(deps, req)
  const db = (deps.em as unknown as { getKysely: () => Kysely<any> }).getKysely()
  const mode: AggregateResponse['mode'] = typeof req.sampleRows === 'number' && req.sampleRows > 0 ? 'sample' : 'full'
  if (req.explainOnly) {
    const rows = await executeGuarded(db, buildExplainStatement(prepared.plan), req.timeoutMs, req.signal)
    const first = rows[0] ?? {}
    const estimate = parseExplain(first['QUERY PLAN'] ?? Object.values(first)[0])
    return { rows: [], groupCount: 0, truncatedGroups: false, estimate, mode }
  }
  const rows = await executeGuarded(db, buildAggregateStatement(prepared.plan), req.timeoutMs, req.signal)
  return { ...mapAggregateRows(rows, prepared), mode }
}

/** Test seam: assemble the plan without executing it. */
export async function prepareAggregatePlan(deps: AggregateDeps, req: AggregateRequest): Promise<AggregatePlan> {
  return (await prepareAggregate(deps, req)).plan
}

export type { PreparedAggregate }
