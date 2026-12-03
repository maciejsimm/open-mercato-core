# Reports: Dashboards v2

> **Status:** Draft (2026-12-02). Spec 5 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`. Depends on spec 3 (tiers, cache, materialisation).
> **Decisions applied:** D6 (add "run as specified user"), D7 (materialised tiles).

## TLDR

- Tiles run one by one through a per-tile endpoint with progressive loading, per-tile states and concurrency limits, instead of one request that waits for the slowest tile.
- New tile kinds: `metric` (value, target, thresholds, delta vs previous period), `gauge`, `text` (markdown), `record_list`.
- Dashboard filters with value pickers mapped to fields in each tile's dataset; drill-down from any tile to its report with the clicked values as filters.
- "As of", manual and auto refresh, breakpoint layouts for tablet and phone.
- Dashboard identity like Salesforce: **run as viewer** (default) or **run as specified user** (D6), optionally "let viewers with `reports.dashboard.view_as` choose the user".

## Overview

PR #1 has a 12-column `@dnd-kit` grid with move/resize, report-only tiles, dashboard parameters with per-tile bindings, and one `POST /dashboards/:id/run` that executes every tile through `Promise.all` without limits or timeouts. Tile ACL is fixed in spec 1.

## Problem Statement

- The slowest tile blocks the whole dashboard; N heavy tiles run in parallel per viewer.
- Only report tiles; no KPI with targets, no text.
- No dashboard filters with value lists, no drill-down with filters, no refresh policy or "as of".
- Mobile stacks tiles in insertion order.
- Teams cannot share one consistent view (for example a manager's pipeline) with members who individually see less.

## Proposed Solution

### 1. Per-tile execution

- `POST /api/reports/dashboards/:id/tiles/:tileId/run { params, filters }` runs one tile in the `interactive` tier on first paint and the `run` tier on refresh.
- The page renders the layout immediately, then requests visible tiles first (`IntersectionObserver`), at most 3 in flight per page.
- Per-tile states: loading skeleton, result, `too_heavy` ("Run in background"), `forbidden`, error with retry. Materialised tiles (spec 3) return in one read with `asOf`.
- The all-tiles endpoint stays for PDF and schedules only (concurrency 4, `async` tier).

### 2. Tile kinds

| Kind | Config | Execution |
|---|---|---|
| `report` | existing (`inline`, `summary`, `chart-only` become real render variants) | report run |
| `metric` | report + measure alias, label, target (number or parameter), thresholds `[{ upTo, tone }]`, comparison `previous_period | same_period_last_year | none` | one aggregate; comparison runs a second aggregate with the date filter shifted (the date filter must be a `date_range` parameter or filter) |
| `gauge` | report + measure, min, max, bands | one aggregate |
| `text` | markdown (sanitised, no HTML, links only http/https and internal) | none |
| `record_list` | dataset + filters + up to 5 columns + sort + limit (≤ 20), row links to record pages | flat list first page |

Tones use DS semantic status tokens (`success`, `warning`, `error`, `neutral`).

### 3. Dashboard filters

- Up to 5 filters per dashboard. Each filter: label, value source (`dataset.field` for distinct values, or a static list), selection mode (single, multi, date range), default.
- Per tile mapping: `filterId -> field` in the tile's dataset (for example "Owner" maps to `sales.orders.owner_user_id` and `customers.deals.owner_user_id`). Unmapped tiles ignore the filter and show an icon with a tooltip.
- Distinct values: `GET /api/reports/datasets/:id/values?field=&search=&limit=` (spec 2 aggregate with one dimension, limit ≤ 200, FK labels resolved).
- Filters coexist with dashboard parameters; filters are appended as AND conditions to each mapped tile's definition at run time.

### 4. Drill-down

- Clicking a bar, slice, point, table group or metric opens `/backend/reports/:reportId?drill=<base64 filters>&params=...`, which runs the report with the extra filters (not saved). Grouped and chart reports drill to the next grouping level or to the flat list of records (spec 7).

### 5. Refresh and "as of"

- Dashboard header: "As of <oldest tile asOf>", Refresh (all tiles, `run` tier), auto-refresh off / 5 / 15 / 60 min (minimum 5 min, paused when the tab is hidden).
- Each tile shows its own "as of" on hover.

### 6. Layout

- Keep the 12-column grid and `@dnd-kit` interactions.
- Store breakpoint layouts: `lg` (12 cols), `md` (6 cols), `sm` (1 col). When `md`/`sm` are not edited, derive them by reflowing in `(y, x)` order.
- Edit mode adds tile kind picker, duplicate tile, and keyboard move/resize (arrow keys) for accessibility.

### 7. Dashboard identity (D6)

| Mode | Who sees what | Who can set it |
|---|---|---|
| `viewer` (default) | Each viewer sees data per their own ACL | any editor |
| `specified_user` | Every viewer sees data as `runAsUserId` (feature set, row visibility and field ACL of that user) | `reports.dashboard.run_as` (admins by default) |
| `specified_user` + `allowViewAs` | Viewers with `reports.dashboard.view_as` may switch the running user to themselves or to users below them in the org tree | `reports.dashboard.run_as` |

Rules:
- The running user is evaluated **live**: if they lose access to a report, the tile shows `forbidden`.
- Setting `runAsUserId` requires that the setter can view every tile report and that the run-as user is active in the same tenant/org.
- Viewer access to the dashboard itself still follows folder ACL; run-as only changes whose data the tiles show.
- Field ACL: fields hidden from the run-as user are hidden; fields visible to the run-as user but hidden from the viewer are **still hidden** from the viewer (field ACL is the intersection of the run-as user and the viewer). This prevents a dashboard from becoming a PII bypass.
- Drill-down from a `specified_user` dashboard opens the report as the **viewer** (Salesforce behaviour), with a notice that numbers may differ.
- Every change of mode or run-as user is audited (`reports.dashboard.run_as_changed` event, audit log entry).
- Materialisation (spec 3) of a `specified_user` dashboard is computed once for that user and shared by all viewers.
- Limit `OM_REPORTS_RUN_AS_DASHBOARDS_PER_TENANT` (default 50).

## Data Models

### ReportDashboard (`reports_dashboards`), changed
- `layout_json`: tiles gain `kind` and kind config; `breakpoints` `{ md?: TileLayout[], sm?: TileLayout[] }`.
- `filters_json` jsonb: dashboard filters and per-tile mappings.
- `run_as_mode` text not null default `'viewer'`, `run_as_user_id` uuid null, `allow_view_as` boolean default false.
- `refresh_interval_minutes` int null.
- `last_executed_at` written without bumping `updated_at` (spec 1).

## API Contracts

| Method & path | Change |
|---|---|
| `POST /api/reports/dashboards/:id/tiles/:tileId/run` | new; `{ params, filters, viewAsUserId? }`; per-tile result with `asOf`, `materialized`, `status` |
| `POST /api/reports/dashboards/:id/run` | PDF/schedule use only; concurrency 4 |
| `GET /api/reports/datasets/:id/values` | new; distinct values for filters |
| `PUT /api/reports/dashboards/:id` | validates tile kinds, filters, run-as rules |
| `PUT /api/reports/dashboards/:id/run-as` | new; `reports.dashboard.run_as`; audited |

AI/MCP tools: `reports.run_dashboard_tile`, `reports.list_dashboards`.

## ACL

- New features: `reports.dashboard.run_as` (set running user), `reports.dashboard.view_as` (switch running user when allowed).

## Events

- `reports.dashboard.run_as_changed` (persistent, audited).

## i18n

New keys `reports.dashboard.tile.kind.*`, `reports.dashboard.filters.*`, `reports.dashboard.runAs.*`, `reports.dashboard.refresh.*`, `reports.dashboard.asOf` in all locales.

## Implementation Plan

### Phase 1: Execution
1. Per-tile endpoint + progressive loading + per-tile states + concurrency.
2. Real render variants for `summary` / `chart-only`; mobile order fix.

### Phase 2: Tile kinds
1. `metric` with thresholds and comparison; `gauge`; `text`; `record_list`.

### Phase 3: Filters and drill-down
1. Filter model + mapping UI + values endpoint.
2. Drill-down links from charts, tables and metrics.

### Phase 4: Refresh, layout, identity
1. "As of", refresh, auto-refresh.
2. Breakpoint layouts + keyboard move/resize.
3. Run-as modes, field ACL intersection, audit event, materialisation for run-as dashboards.

### Testing Strategy
- Unit: layout reflow, threshold tone resolution, period shift maths, filter-to-definition merge, run-as permission rules, field ACL intersection.
- Integration: tiles load progressively with one slow tile; run-as dashboard shows the run-as user's rows to a viewer but hides fields the viewer cannot see; drill-down runs as viewer; filters with values.

## Risks & Impact Review

#### Run-as dashboard exposes data beyond the viewer's access
- **Scenario:** a manager's dashboard is shared with a team; members see aggregated data of colleagues.
- **Severity:** High (intended capability, but must be deliberate)
- **Affected area:** row-level visibility
- **Mitigation:** dedicated feature, admins only by default, audit on every change, field ACL intersection, drill-down as viewer, UI banner "Data shown as <user>".
- **Residual risk:** an admin shares too broadly; visible in audit log.

#### Tile fan-out
- **Severity:** Medium
- **Mitigation:** 3 in flight per page, tenant semaphore (spec 3), materialisation for heavy dashboards.

## Changelog

### 2026-12-02
- Draft created (decisions D6, D7).
