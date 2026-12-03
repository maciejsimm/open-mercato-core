# Reports: SQL Aggregation Engine

> **Status:** Draft (2026-12-02). Spec 2 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`. Depends on `2026-12-02-reports-pr1-fix-forward.md`.
> **Decisions applied:** D2 (aggregation lives in the `reports` module for now, shaped for a later upstream `QueryEngine.aggregate()`), D3 (refuse, no in-memory fallback).

## TLDR

- Replace in-memory aggregation (`lib/aggregator.ts` over paged `QueryEngine.query()`) with a reports-local SQL aggregation builder in `reports/lib/sql/` that runs one `GROUP BY` statement in Postgres.
- Supports date bucketing in the report timezone, `ROLLUP` subtotals and grand total, top-N with an "Other" row, `HAVING`, many-to-one joins, custom fields from `entity_indexes`, per-statement timeout, cancellation and an `EXPLAIN` estimate mode.
- Keeps one security contract with the query engine by reusing its exported building blocks (`resolveEntityTableName`, `runBeforeQueryEvent`, `reapplyScopeGuards`, `resolveEncryptedLikeFieldSet`, `collectQuerySubscribers`) and refusing what it cannot guarantee.
- Gate: a 1M-record benchmark must meet the roadmap budgets before this spec is Implemented.

## Overview

The query engine has no aggregation API. The parent spec chose in-memory aggregation as an MVP and planned `QueryEngine.aggregate()` for later. At 1M records the MVP cannot work (roadmap scale analysis). Building `aggregate()` in the platform first would block reports on a platform review; D2 builds it inside `reports` with the same interface, so moving it to `@open-mercato/shared` later is a relocation, not a redesign.

## Problem Statement

- Aggregates over more than 25 000 rows are impossible today and over 10 000 are wrong (fixed only partially by spec 1).
- No date bucketing, no subtotals, no top-N "Other", no executed joins.
- Every aggregate run costs O(rows) memory and O(rows / 100) round trips.

## Proposed Solution

### Design Decisions

| Decision | Rationale |
|---|---|
| Builder in `reports/lib/sql/`, interface = future `QueryEngine.aggregate()` | Ships now (D2), upstreamable without changing callers |
| Kysely, same as the hybrid engine | Parameter binding and identifier quoting already used in core |
| Reuse engine exports for scope, RBAC events, encryption, table names | No second, divergent security boundary |
| Refuse instead of fall back (D3) | A partial or unsafe aggregate is worse than a clear error |
| Money as `numeric` and string transport | No JS float sums |

### Alternatives Considered

| Alternative | Why rejected |
|---|---|
| `QueryEngine.aggregate()` in shared now | Blocks on platform review (D2); planned as the upstream step after this lands |
| Aggregate over `entity_indexes.doc` for all fields | 3-10x slower than base-table columns with real indexes |
| Keep JS aggregation with larger caps | Cannot reach 1M (memory, round trips, `OFFSET` cost) |

## Architecture

### Interface (`reports/lib/sql/aggregate.ts`)

```ts
export type DateGranularity = 'day' | 'week' | 'month' | 'quarter' | 'year'
export type AggregateFunction = 'count' | 'count_distinct' | 'sum' | 'avg' | 'min' | 'max'

export type AggregateDimension = {
  field: string                  // dataset field key, 'cf:<key>', or '<joinId>.<field>'
  granularity?: DateGranularity  // date / datetime fields only
  alias: string
}
export type AggregateMeasure = { fn: AggregateFunction; field?: string; alias: string }

export type AggregateRequest = {
  dataset: Dataset
  tenantId: string
  organizationId: string
  userId?: string
  userFeatures: readonly string[]
  filters: FilterExpr[]          // already parameter-bound
  dimensions: AggregateDimension[]
  measures: AggregateMeasure[]
  rollup?: boolean
  having?: FilterExpr[]          // on measure aliases
  sort?: { alias: string; dir: 'asc' | 'desc' }[]
  limit?: number                 // groups; hard cap OM_REPORTS_MAX_GROUPS
  otherBucket?: boolean          // additive measures only (count, sum)
  timezone: string               // IANA
  sampleRows?: number            // aggregate over the first N filtered rows (preview sample mode, spec 3)
  timeoutMs: number
  signal?: AbortSignal
  explainOnly?: boolean
}

export type AggregateResponse = {
  rows: Record<string, unknown>[]   // rollup rows carry `_level` (0 = detail, n = subtotal depth, -1 = grand total)
  groupCount: number
  truncatedGroups: boolean
  otherRow?: Record<string, unknown>
  estimate?: { rows: number; cost: number; seqScans: { table: string; rows: number }[] }
  mode: 'full' | 'sample'
}

export async function runAggregate(deps: { em: EntityManager; container: AwilixContainer }, req: AggregateRequest): Promise<AggregateResponse>
```

### SQL shape

```sql
SET LOCAL statement_timeout = :timeoutMs;
WITH src AS (
  SELECT b.placed_at, b.status, b.grand_total_gross_amount, b.currency_code
       , ei.doc AS _doc                                   -- only when a cf:* field is referenced
  FROM sales_orders b
  LEFT JOIN entity_indexes ei
         ON ei.entity_type = :entityType AND ei.entity_id = b.id::text
        AND ei.organization_id = b.organization_id AND ei.deleted_at IS NULL
  LEFT JOIN customer_entities j_customer                  -- many-to-one join, own scope guard
         ON j_customer.id = b.customer_entity_id
        AND j_customer.tenant_id = :t AND j_customer.organization_id = :o
  WHERE b.tenant_id = :t AND b.organization_id = :o AND b.deleted_at IS NULL
    AND <filters, incl. those added by *.querying subscribers>
  -- LIMIT :sampleRows                                    -- sample mode only
)
SELECT date_trunc('month', placed_at AT TIME ZONE :tz) AS d0,
       status                                          AS d1,
       SUM(grand_total_gross_amount)                   AS m0,
       COUNT(*)                                        AS m1,
       COUNT(DISTINCT currency_code)                   AS _ccy_m0,
       GROUPING(date_trunc('month', placed_at AT TIME ZONE :tz), status) AS _grouping
FROM src
GROUP BY ROLLUP (1, 2)
HAVING <having>
ORDER BY <sort>, 1, 2
LIMIT :limit + 1;
```

(Column names are illustrative; the builder resolves them from the dataset and ORM metadata.)

### Security contract

1. **Scope.** Base table and every joined table get `tenant_id = :t AND organization_id = :o` (or the dataset's declared scope shape) and `deleted_at IS NULL` when the column exists. Scope comes from `reapplyScopeGuards` after events run, so subscribers cannot widen it.
2. **Row-level RBAC.** Call `runBeforeQueryEvent` with `{ entity, mode: 'aggregate', query: { filters } , userId, userFeatures }` and translate the returned `modifiedQuery.filters`. A blocked result (`ok: false`) returns its status/message.
3. **Row-safety check (D3).** `collectQuerySubscribers('<entity>.queried')` and query-level enrichers for the entity: if any exists without `metadata.aggregateSafe: true`, throw `AggregateNotRowSafeError` (HTTP 422 `dataset_not_aggregatable`). The dataset builder marks such datasets "list only" in `GET /api/reports/datasets/:id` so the builder disables aggregated types up front.
4. **Field ACL.** Unchanged three-point enforcement (`lib/field-redact.ts`) runs before the builder; the builder only accepts fields the dataset declares.
5. **Encrypted fields.** `resolveEncryptedLikeFieldSet` for the entity (and joined entities); encrypted fields cannot be dimensions, measures, `having` or range filters (D3). `defineDataset` derives `groupable: false, aggregatable: false` for them; the validator rejects such definitions with `field_not_aggregatable`.
6. **Identifiers and expressions.** Only dataset-declared fields map to SQL identifiers (resolved from ORM metadata, quoted by Kysely). Values are always bound parameters. The safe-identifier and expression helpers in `dashboards/lib/aggregations.ts` are reused, not copied (export them from a shared path inside core).

### Semantics

- **Date buckets** use `date_trunc(unit, col AT TIME ZONE :tz)`; weeks start on Monday (ISO). Labels are formatted on the client with `Intl.DateTimeFormat`.
- **ROLLUP** returns subtotal rows per dimension prefix and one grand-total row; `_level` is derived from `GROUPING()`.
- **Top-N + Other.** With `limit` and `otherBucket`, a second CTE ranks groups by the first sort alias; groups beyond N are summed into one `otherRow` for `count`/`sum`. For `avg`, `min`, `max`, `count_distinct` the "Other" value is omitted (`null`) because it is not derivable from group results.
- **Group cap.** `limit` defaults to `OM_REPORTS_MAX_GROUPS` (10 000); the builder fetches `limit + 1` to set `truncatedGroups`.
- **Money.** `SUM` over `numeric` columns; results transported as strings. Mixed currency: `COUNT(DISTINCT currency)` per money measure; when `> 1` and the currency field is not a dimension, the column goes to `meta.mixedCurrencyColumns` (same contract as PR #1).
- **Custom fields.** Read from `ei.doc` using the same key layout and casts as the hybrid engine's index-doc filters (`buildIndexDocFilterExpression` in `query_index/lib/engine.ts`); numeric casts guarded with `CASE WHEN ... ~ '^-?[0-9.]+$'` to avoid cast errors on bad data.
- **Joins.** Only `cardinality: 'many-to-one'` dataset joins become `LEFT JOIN`s; fields addressed as `<joinId>.<field>`. One-to-many relations are available only as cross filters (`EXISTS`, spec 7).
- **Cancellation.** The builder runs on a dedicated connection from the pool; on `signal.abort` it calls `pg_cancel_backend(pid)` from another connection and throws `ReportCancelledError`.
- **Explain mode.** `EXPLAIN (FORMAT JSON)` of the same statement; returns planner rows, total cost and sequential scans with table row estimates. Used by the cost guard (spec 3).
- **Sample mode.** `LIMIT :sampleRows` inside the source CTE, after filters; response `mode: 'sample'`.

### Executor changes (`lib/execute.ts`)

- `grouped`, `chart`, `summary` map to `runAggregate`; `pivot` runs one aggregate over `rows + cols` dimensions and pivots the (≤ `limit`) groups in JS, with columns capped at `OM_REPORTS_PIVOT_MAX_COLS` (50, rest to "Other").
- `readPagesUntilCap`, `lib/aggregator.ts` and `OM_REPORTS_INMEMORY_CAP` are removed from the run path. `aggregator.ts` stays only if tests still need its measure semantics as a reference oracle.
- FK labels (spec 1, F-A11) resolve over the returned groups only.

### Index guidance

- Datasets may declare `indexedFields` and `large: true`. A definition that groups or range-filters a non-indexed field on a `large` dataset gets a builder warning; the cost guard (spec 3) decides whether it runs interactively.
- Core datasets get indexes that the reference reports need, for example `sales_orders (tenant_id, organization_id, placed_at)` and `(organization_id, customer_entity_id)`; each added index is listed in the owning module's migration and this spec's Changelog.

## Data Models

None in `reports`. Index migrations in modules that own datasets (sales, customers) as found by the benchmark.

## API Contracts

No new routes. `GET /api/reports/datasets/:id` adds `aggregatable: boolean`, per-field `groupable` / `aggregatable`, and `granularities` for date fields. Run/preview/export may return `422 dataset_not_aggregatable` and `400 field_not_aggregatable`.

## Configuration

| Env | Default | Purpose |
|---|---|---|
| `OM_REPORTS_MAX_GROUPS` | 10000 | hard cap on returned groups |
| `OM_REPORTS_PIVOT_MAX_COLS` | 50 | pivot column cap |

`OM_REPORTS_INMEMORY_CAP` is removed (read and ignored with a deprecation warning for one minor).

## Migration & Compatibility

- Results of existing reports change where they were truncated (now complete).
- Stored definitions: `groupBy` entries accept `{ field, granularity }` in addition to strings (`definition-migrate.ts` bump).
- Datasets whose entity has row-dropping `*.queried` subscribers lose aggregated types (D3); the builder explains why. Module owners can mark subscribers `aggregateSafe: true` when they only enrich.
- Upstream path: move `reports/lib/sql/` to `@open-mercato/shared/lib/query/aggregate.ts`, add `aggregate()` to `QueryEngine`, keep `runAggregate` as a thin adapter. Separate spec when ready.

## Implementation Plan

### Phase 1: Builder core
1. Types + Kysely builder for base-table dimensions/measures, scope guard, filters translation (reuse `query-translator` filter mapping).
2. `*.querying` integration, row-safety check, encrypted-field guard.
3. Unit tests: generated SQL snapshots + bound params per option; scope present on every table; injection attempts rejected.

### Phase 2: Features
1. Date granularity with timezone; ROLLUP with `_level`; having; sort; limit + `truncatedGroups`; `otherBucket`.
2. Custom fields via `entity_indexes`; many-to-one joins with scope guards.
3. Timeout, cancellation, explain mode, sample mode.
4. Executor switch for grouped/chart/summary/pivot; remove in-memory path; FK labels over groups.

### Phase 3: Benchmark gate
1. Seed script `yarn mercato reports bench:seed` (1M orders in one org, 9M in others, 5M lines, realistic skew).
2. Bench runner records p50/p95 for the roadmap reference reports and `EXPLAIN ANALYZE` plans.
3. Add missing indexes found by the plans; record results in the Changelog. Spec is Implemented only when budgets hold.

### Testing Strategy
- Unit: SQL snapshots, ROLLUP level mapping, Other maths, money string transport, mixed currency flag, encrypted guard, `aggregateSafe` enforcement.
- Integration (live DB): two tenants with the same data shape return only their own aggregates; a `*.querying` subscriber narrows aggregates; a row-dropping `*.queried` subscriber blocks aggregation; cancel stops the backend (`pg_stat_activity` check); timeout returns a typed error.

## Risks & Impact Review

#### Divergence from the query engine's scope logic
- **Scenario:** the hybrid engine changes how scope or custom fields are applied; the local builder does not follow.
- **Severity:** High
- **Affected area:** tenant isolation of every aggregate
- **Mitigation:** reuse exported engine helpers; shared integration test that runs the same filter through `query()` (count via paging on small data) and `runAggregate` and asserts equal counts; upstream as `QueryEngine.aggregate()` as the next step.
- **Residual risk:** medium until upstreamed.

#### Aggregates leak rows hidden by JS-side RBAC
- **Scenario:** an entity hides rows in `*.queried`; SQL counts them.
- **Severity:** High
- **Mitigation:** row-safety check (D3) + integration test.
- **Residual risk:** a subscriber wrongly flagged `aggregateSafe`.

#### Bad custom-field data breaks casts
- **Scenario:** a text value in a numeric custom field aborts the statement.
- **Severity:** Medium
- **Mitigation:** guarded casts; non-numeric values count as null.

## Changelog

### 2026-12-02
- Draft created (decisions D2, D3).
