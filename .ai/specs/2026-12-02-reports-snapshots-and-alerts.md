# Reports: Historical Snapshots & Conditional Alerts

> **Status:** Draft, proposed (2026-12-02). Spec 8 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`. Depends on specs 3 and 4.

## TLDR

- **Reporting snapshots:** store an aggregate result of a report on a schedule, so users can chart history ("open pipeline per week over the last year") even when source records only hold the current state. Equivalent of Salesforce Reporting Snapshots.
- **Conditional alerts:** schedules that send only when a condition on a summary measure is met (threshold or change), as email or in-app notification. Equivalent of Salesforce report subscriptions with conditions.

## Open Questions

- **Q1:** Snapshot retention default: (a) 2 years, (b) unlimited with per-tenant cap. Recommended: (a).
- **Q2:** Alert channels in v1: (a) email + in-app, (b) also webhooks. Recommended: (a).

## Overview

Source tables in Open Mercato hold current state (an order's current status). Trend questions need values as they were at points in time. Alerts turn reports into monitoring without users opening them.

## Proposed Solution

### Snapshots

- A snapshot definition references a grouped or summary report, a cadence (reuses the schedule cadence picker and `lib/schedule-cadence.ts`), an identity (owner, live ACL) and retention.
- The worker runs the report in the `async` tier (spec 3) and writes one row per group into `reports_snapshot_rows` with `snapshot_at`.
- A synthetic dataset per snapshot (`reports.snapshot.<id>`) exposes `snapshot_at` + the report's dimensions and measures, so users build trend charts with the normal builder (date bucketing on `snapshot_at`).
- Snapshot datasets inherit the report's folder ACL and field ACL of the stored columns.

### Conditional alerts

- A schedule gains `condition_json`: `{ measure, op: '>' | '>=' | '<' | '<=' | '=' | 'changed_by_pct', value, compareTo?: 'previous_run' }`, evaluated on the summary row (or on any group row, configurable: `any_group | all_groups | total`).
- When the condition is false, nothing is sent; the run is recorded as `skipped`.
- Channels: email (existing pipeline, spec 4 formats) and in-app notification `reports.alert_triggered` with a link to the report.
- Per-recipient execution (D8) applies; each recipient's condition is evaluated on their own result.

## Data Models

### ReportSnapshot (`reports_snapshots`), new
- `id`, `tenant_id`, `organization_id`, `report_id`, `owner_user_id`, `cadence_json`, `timezone`, `retention_days`, `enabled`, `next_run_at`, `last_run_at`, `last_error`, `created_at`, `updated_at`, `deleted_at`. Index `(next_run_at) where enabled and deleted_at is null`.

### ReportSnapshotRow (`reports_snapshot_rows`), new
- `id`, `tenant_id`, `organization_id`, `snapshot_id`, `snapshot_at`, `row_json` (encrypted with the same map as executions), `created_at`. Index `(tenant_id, organization_id, snapshot_id, snapshot_at)`.

### ReportSchedule (`reports_schedules`), changed
- `condition_json` jsonb null, `last_condition_value` jsonb null.

## API Contracts

| Method & path | Change |
|---|---|
| `GET/POST/PUT/DELETE /api/reports/snapshots` | new; `reports.schedule` |
| `POST/PUT /api/reports/schedules` | `condition` field |

AI/MCP tools: `reports.list_snapshots`, `reports.create_alert` (write, approval).

## Events & Notifications

- `reports.snapshot.captured`, `reports.alert.triggered` (persistent).
- Notification type `reports.alert_triggered`.

## Implementation Plan

1. Snapshot entity, worker, scheduler registration, retention prune.
2. Synthetic snapshot datasets in the registry + ACL inheritance.
3. Schedule conditions + evaluation + skipped runs + notification.

## Risks & Impact Review

#### Snapshot storage growth
- **Severity:** Medium
- **Mitigation:** retention, per-tenant cap on snapshot definitions, group cap (10 000 rows per capture).

#### Alert storms
- **Scenario:** a condition flaps every run.
- **Severity:** Low
- **Mitigation:** optional "notify once until the condition clears" flag.

## Changelog

### 2026-12-02
- Draft created (proposed).
