# Reports: PR #1 Fix-Forward

> **Status:** Draft (2026-12-02). Spec 1 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`.
> **Applies to:** PR maciejsimm/open-mercato-core#1 (`feat/reports-analytics-functional-reqs`). Must land before that PR merges.

## TLDR

The 2026-12-02 review of PR #1 found defects that make the module unsafe or non-functional regardless of scale: schedules never fire, dashboard tiles bypass folder ACL, `reports.export` is never enforced, an empty embed binding widens the query to the whole tenant, schedule recipients receive the owner's data, aggregates are silently truncated at 10 000 rows, several user errors surface as 500, async runs render as "no rows", and FK values show as UUIDs. This spec fixes them in place without the larger redesigns of specs 2-8.

## Overview

Every item below was verified in the code on 2026-12-02. Paths are relative to `packages/core/src/modules/reports/`.

## Problem Statement & Proposed Fixes

### F-A1 Schedules and prune never run (High)
- **Problem:** nothing enqueues `reports-schedule-runner` or registers it with the scheduler (`setup.ts:34` seeds only the public root folder). `reports-executions-prune` has the same gap. `OM_REPORTS_SCHEDULE_TICK_S` is documented in the parent spec but not read anywhere.
- **Fix:** in `setup.ts` `seedDefaults`, register both through `schedulerService.register` with stable ids (pattern: `push_notifications/setup.ts`). Runner every minute, prune daily. On first registration, set `next_run_at` of existing enabled schedules to their next future occurrence (no catch-up burst).

### F-A2 Dashboard tiles bypass folder ACL (High)
- **Problem:** `api/dashboards/[id]/run/route.ts:167` loads each tile report by tenant/org only. A viewer of a dashboard (or of an embedded dashboard) sees results of reports in folders they cannot open. `commands/dashboard.ts:107` accepts any `reportId` on save.
- **Fix:** per tile, resolve the report folder and apply `canViewFolder` / `resolveArtifactPermission` for the viewer; return a per-tile `forbidden` error. On dashboard create/update, reject tile report ids the author cannot view.

### F-A3 `reports.export` never enforced (High)
- **Problem:** declared in `acl.ts:6`, granted in `setup.ts:41,49`, checked nowhere. Export and download require only `reports.view`.
- **Fix:** require `reports.export` on `api/reports/[id]/export`, `api/executions/[id]/download`, and schedule create/update.

### F-A4 Empty embed binding drops the filter (High)
- **Problem:** `lib/embed-spots.ts:243` omits a parameter whose record field is empty; `lib/parameters.ts:94,135` then drops the optional filter, so the record page shows tenant-wide data.
- **Fix:** an embed whose bound field resolves empty renders an empty state and does not run. The server rejects a run for an embed context with a missing bound parameter (`400 embed_binding_missing`).

### F-A5 Recipients receive the owner's view (High)
- **Problem:** `lib/recipients.ts:34-84` resolves users and roles to addresses without checking `reports.view`, folder access or field ACL; attachments carry the owner's data.
- **Fix (decision D8):** the schedule runs once per recipient identity with that user's live ACL (role recipients expand to users). Recipients without access are skipped and listed in the owner's delivery notification. External email recipients are allowed only for `reports.admin` with an explicit `runAs: 'owner'` flag on the schedule; new column `run_as text not null default 'recipient'`.

### F-A6 Schedule list exposes every schedule (Medium)
- **Problem:** `api/schedules/route.ts:84-115` returns all schedules of the organization (incl. recipient emails, private reports) to any `reports.schedule` holder.
- **Fix:** list only schedules the caller owns, plus all for `reports.admin`; filter out schedules whose report the caller cannot view.

### F-A7 Aggregates silently truncated at 10 000 rows (High, interim)
- **Problem:** `lib/execute.ts:255-276` stops when `page * pageSize >= total`, and `total` is capped at `OM_LIST_COUNT_CAP` (10 000) with `meta.listCountCapWarning`. `truncated` stays `false`; the row probe never exceeds 10 000, so async never triggers.
- **Fix (interim until spec 2):** ignore `total` when `meta.listCountCapWarning` is present and page until a short page or the cap; set `truncated` when the cap is hit; show a truncation banner in builder, dashboards and embeds ("Totals cover the first 25 000 records"). Spec 2 replaces this path.

### F-A8 User errors return 500 (Medium)
- **Problem:** OR filter groups pass the validator (`data/validators.ts:133-137`) but `lib/query-translator.ts:64-69` throws `UnsupportedFilterError`; a missing required parameter throws `ParameterError` (`lib/parameters.ts:91-93`); neither is caught in preview/run/export. The builder's Run sends no params (`backend/reports/[id]/page.tsx:856`).
- **Fix:** reject OR groups in the validator until spec 7; map `ParameterError` to `400 parameter_required`; add a parameter bar to Run.

### F-A9 Async run renders as "no rows" (Medium)
- **Problem:** `page.tsx:3333-3374` treats a 202 body as an empty result; there is no polling and no way to see async results in the UI.
- **Fix:** handle `mode: 'async'`: poll `GET /api/reports/executions/:id` with backoff (2 s rising to 10 s), show progress, load the stored result when done. (Spec 3 moves this to `ProgressJob`.)

### F-A10 Viewers get a preview error on open (Medium)
- **Problem:** the report page opens in edit mode for everyone (`page.tsx:576`) and fires preview, which needs `reports.author`.
- **Fix:** open in run mode when the user cannot edit; never call preview without `reports.author`.

### F-A11 FK values shown as UUIDs (Medium)
- **Problem:** `lib/format.ts:189` reads `ctx.fkLabels`, which nothing sets. The parent spec marks this done (spec drift).
- **Fix:** datasets declare `labelField` on joins (`customers.people` -> `display_name`). After execution, resolve labels in one batched lookup per FK target over the returned values only, with tenant/org scope and the viewer's ACL; return `meta.fkLabels`. Correct the parent spec status.

### F-A12 flat_list Run ignores `limit` (Low)
- **Problem:** `ctx.pageSize` (100) wins over `definition.limit` (`execute.ts:150`, `query-translator.ts:150-152`).
- **Fix:** `pageSize = min(100, limit)` and stop paging at `limit`.

### F-A13 Data model hygiene (Low)
- Add `(tenant_id, organization_id)` indexes on `reports_reports`, `reports_dashboards`, `reports_folder_shares`, `reports_schedules`.
- Freeze the encryption map inline in `Migration20261123120000` instead of importing the live `encryption.ts`.
- Write `last_executed_at` on dashboards without bumping `updated_at` (`entities.ts:122`).
- Edit-share holders must not add or remove shares made by the owner (`lib/folder-acl.ts:110-117`); validate `principalId` belongs to the tenant (`commands/folder.ts:198`).
- Base64 overhead counted in the email attachment limit (`lib/email-attachments.ts:33-41`).
- CSV export: do not prefix numeric strings such as `-12.50`; add a UTF-8 BOM.

### F-A14 Verification gap
- Run TC-REPORTS-001..003 against a live app with a database and fix failures; add Playwright coverage for F-A2, F-A3, F-A4, F-A5.

## Data Models

- `reports_schedules.run_as` text not null default `'recipient'` (`'recipient' | 'owner'`).
- New indexes from F-A13. Migration hand-written with snapshot update.

## API Contracts

| Route | Change |
|---|---|
| `POST /api/reports/dashboards/:id/run` | per-tile `forbidden` result |
| `GET /api/reports/reports/:id/export`, `GET /api/reports/executions/:id/download` | require `reports.export` |
| `POST/PUT /api/reports/schedules` | require `reports.export`; `runAs` field; external emails need `reports.admin` + `runAs: 'owner'` |
| `GET /api/reports/schedules` | owner-scoped unless `reports.admin` |
| run / preview / export | `400 parameter_required`, `400 embed_binding_missing`, `400 unsupported_filter` instead of 500 |

## Migration & Compatibility

- Roles without `reports.export` lose export; default author/admin roles already have it.
- Existing schedules default to `run_as = 'recipient'`; schedules with external emails created by non-admins are disabled with an owner notification.
- Reports totals above 10 000 rows change (they become correct up to the cap, and flagged above it).

## Implementation Plan

1. F-A1 scheduler registration + test that a due schedule fires once.
2. F-A2, F-A3, F-A6 ACL fixes + route tests.
3. F-A4 embed binding + test.
4. F-A5 per-recipient execution + `run_as` migration + tests.
5. F-A7 interim truncation fix + banner.
6. F-A8, F-A9, F-A10, F-A12 UX and error mapping.
7. F-A11 FK labels.
8. F-A13 hygiene, F-A14 live verification.

## Risks & Impact Review

#### Per-recipient execution multiplies load
- **Scenario:** a schedule to a role with 200 users runs 200 times.
- **Severity:** Medium
- **Affected area:** schedule worker, DB
- **Mitigation:** group recipients by visibility fingerprint (same features, `rowScope: 'organization'` dataset) and run once per group; cap recipients at 200 (existing).
- **Residual risk:** datasets with `rowScope: 'user'` still run per user.

#### Disabling schedules surprises owners
- **Scenario:** external-email schedules of non-admins get disabled at deploy.
- **Severity:** Low
- **Mitigation:** owner notification with the reason and a link.

## Changelog

### 2026-12-02
- Draft created from the PR #1 review.
