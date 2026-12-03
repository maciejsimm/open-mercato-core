# Reports: Exports at Scale & PDF

> **Status:** Draft (2026-12-02). Spec 4 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`. Depends on specs 2 and 3.
> **Decisions applied:** D5 (extract the Chromium renderer into a shared `pdfRenderer` service), D8 (per-recipient schedule runs, from spec 1).

## TLDR

- Exports (CSV, XLSX, JSON, PDF) of more than one page run in a background worker with a `ProgressJob`, read rows with keyset pages, write through streaming writers and store the file in the `attachments` module. 1M-row CSV in ≤ 2 min with bounded memory.
- PDF for reports and dashboards: server-side HTML rendered by a shared `pdfRenderer` service (Chromium, extracted from `packages/documents`), charts as static SVG, tables capped with a pointer to XLSX for full data.
- Scheduled emails attach PDF/CSV/XLSX within a correctly computed size limit and link to the stored file above it.

## Overview

PR #1 builds export files in memory inside the request (sync cap 25k rows) or stores async results as one encrypted jsonb value (cap 100k). XLSX is an uncompressed zip. `reports-export-build` exists but nothing enqueues it. There is no PDF.

## Problem Statement

- 1M rows cannot be exported: request timeouts, ~3x data size in memory, jsonb values of hundreds of MB.
- No PDF, which is the most requested format for management reporting and scheduled emails.
- Email attachment size counts raw bytes, not base64; oversized attachments are dropped without a stored file to link to.

## Proposed Solution

### Design Decisions

| Decision | Rationale |
|---|---|
| All exports beyond one page are async | Request threads never hold large files |
| Keyset reads + streaming writers | Constant memory per row; no `OFFSET` |
| Files in `attachments` (private, requester-owned, reports access resolver) | Streaming download, storage backends, pruning, no DB bloat |
| `pdfRenderer` in `@open-mercato/shared` as a DI service (D5) | Reuse the hardened Chromium renderer from `documents` without core depending on `documents` |
| Charts as server-rendered SVG | Renderer runs with JS disabled; deterministic output |

### Alternatives Considered

| Alternative | Why rejected |
|---|---|
| Print the live app page with a logged-in headless browser | Needs JS and an auth token, slow, fragile |
| `@react-pdf/renderer` | No reuse of existing infra; chart support weaker than SVG in HTML |
| Client-side PDF (`jspdf`) | Not usable for schedules; inconsistent output |

## Architecture

### Export pipeline

```
POST /api/reports/reports/:id/export { format, params }
  -> ACL (reports.export + folder + field ACL)
  -> reports_executions (tier async) + ProgressJob
  -> enqueue reports-export-build
worker:
  flat list:  keyset pages (100) -> writer.stream(rows)   progress = rows / estimate
  aggregate:  runAggregate (spec 2) -> writer.write(rows)
  pdf:        render HTML -> pdfRenderer -> buffer (bounded, see limits)
  -> attachments.store(private, owner = requester, resolver = reports)
  -> execution.result_attachment_id, ProgressJob completed, notification reports.export_ready
GET /api/reports/executions/:id/download  (streams from storage; re-checks ACL)
```

Small exports (≤ 1 page and ≤ 1 MB) may still return synchronously to keep one-click CSV snappy.

### Writers

- **CSV:** UTF-8 with BOM, RFC 4180 quoting, header from column labels in the requester's locale, values formatted by kind (dates ISO in report timezone, money as plain decimal plus a currency column). Formula-injection guard prefixes `'` only for cells that start with `= + - @ \t \r` **and** are not valid numbers (fixes corruption of `-12.50`).
- **XLSX:** streaming writer with DEFLATE (replaces the STORED zip in `lib/xlsx.ts`), typed cells (numbers, dates in report timezone, booleans), money number format with precision from the column format, bold frozen header row, auto filter. Above 1 048 575 rows the writer starts a new sheet (`Data (2)`, ...).
- **JSON:** NDJSON stream for flat lists; JSON for aggregates.
- **PDF:** see below.

### `pdfRenderer` service (D5)

- Move `packages/documents/src/modules/documents/lib/pdfRenderer.ts` to `@open-mercato/shared/lib/pdf/renderer.ts` with the same hardening: JS disabled, request interception (no network), 2 concurrent renders with a small queue, 20 s timeout (configurable for reports: `OM_REPORTS_PDF_TIMEOUT_MS`, 60 s), 25 MB output cap, Chromium path from `DOCUMENTS_PDF_CHROMIUM_PATH` (alias `OM_PDF_CHROMIUM_PATH`).
- Registered in DI as `pdfRenderer`; `documents` keeps working through the shared implementation. Reports resolves it soft-optionally; when Chromium is unavailable, reports falls back to a table-only PDF built with `pdf-lib` (already a core dependency) and marks the file "charts unavailable".

### Report PDF template

- Header: report name, description, folder path, run by, "As of" (report timezone), parameters and filters in plain words ("Placed at: last quarter; Status: open, won").
- Body by type: chart (SVG) then table for chart reports; grouped with subtotal rows; pivot with column cap; summary as metric cards; flat list as table.
- Tables capped at `OM_REPORTS_PDF_MAX_ROWS` (2 000) with a footer "Showing 2 000 of 1 000 000 rows. Download XLSX for the full data."
- Page setup: A4 or Letter by locale, landscape for pivots wider than 8 columns, repeated table headers, page numbers.
- Values formatted with `formatReportValue` (locale, timezone, currency, FK labels).

### Charts as SVG

- Render `ReportChart` on the server with `react-dom/server` `renderToStaticMarkup`, fixed width/height (no `ResponsiveContainer`), animations off, DS palette inlined as CSS variables. If a chart kind cannot render server-side, `lib/chart-spec.ts` produces a minimal SVG (bars, lines, pie) as fallback.

### Dashboard PDF

- Runs tiles through the dashboard run path (spec 5) with concurrency 4 in the `async` tier, as the dashboard identity (viewer or specified user, D6).
- Lays tiles on a print CSS grid that follows the stored 12-column layout, page breaks between rows, header with dashboard filters and "As of".

### Schedules

- Formats include `pdf`. Each recipient group (spec 1, F-A5) gets its own files.
- Attachment budget counts base64-encoded size against `OM_REPORTS_EMAIL_ATTACHMENT_MAX_BYTES` (10 MB). Above the budget, the files are stored as attachments and the email links to them (requires `APP_URL`; without it the schedule validation refuses link-only delivery).
- Email preview table uses column labels in the recipient's locale (falls back to default locale).

### Pruning

- `reports-executions-prune` (registered in spec 1) deletes executions older than `OM_REPORTS_EXECUTION_RETENTION_DAYS` (7) together with their attachments.

## Data Models

- `reports_executions.result_attachment_id` (spec 3) is used for every export file; `format` text added.
- No new tables.

## API Contracts

| Method & path | Change |
|---|---|
| `POST /api/reports/reports/:id/export` | new primary export route: `{ format: 'csv' | 'xlsx' | 'json' | 'pdf', params }` -> 202 `{ executionId, progressJobId }` or 200 file for small sync exports; `reports.export` |
| `GET /api/reports/reports/:id/export` | kept for small sync exports (deprecated for large) |
| `POST /api/reports/dashboards/:id/export` | new: `{ format: 'pdf', params }` -> 202; `reports.export` |
| `GET /api/reports/executions/:id/download` | streams from attachments; re-checks ACL |

AI/MCP tools: `reports.export_report` (returns execution id), `reports.get_execution`.

## Configuration

| Env | Default |
|---|---|
| `OM_REPORTS_PDF_MAX_ROWS` | 2000 |
| `OM_REPORTS_PDF_TIMEOUT_MS` | 60000 |
| `OM_REPORTS_EXECUTION_RETENTION_DAYS` | 7 |
| `OM_PDF_CHROMIUM_PATH` | alias of `DOCUMENTS_PDF_CHROMIUM_PATH` |

## Migration & Compatibility

- `documents` imports the renderer from shared; behaviour unchanged (covered by its existing tests).
- `OM_REPORTS_ASYNC_CAP` removed; exports have no row cap except XLSX sheet splitting and the PDF table cap.
- `reports.export_ready` notification links to the execution download (already the case in PR #1).

## Implementation Plan

### Phase 1: Export pipeline
1. Export route -> execution + `ProgressJob` + worker enqueue; small sync path.
2. Keyset reader for flat lists (spec 3), aggregate writer path.
3. Streaming CSV (BOM, numeric-safe guard), NDJSON, XLSX with DEFLATE and sheet split.
4. Attachments storage + streaming download + prune.

### Phase 2: PDF
1. Extract `pdfRenderer` to shared + DI registration; `documents` switch; tests.
2. Report HTML template + SVG charts + `pdf-lib` fallback.
3. Dashboard PDF.

### Phase 3: Schedules
1. PDF in schedule formats; base64-aware budget; link fallback; recipient locale.

### Testing Strategy
- Unit: CSV guard keeps `-12.50` numeric and prefixes `=1+1`; XLSX opens in LibreOffice headless in CI (zip + XML validity), sheet split at boundary; PDF template snapshot (HTML); budget maths.
- Integration: 100k-row CSV export end to end with progress and download; PDF contains the chart `<svg>` text and the row cap footer; dashboard PDF; schedule email with link fallback.
- Performance: 1M-row CSV ≤ 2 min, RSS growth ≤ 256 MB.

## Risks & Impact Review

#### Chromium unavailable or crashing
- **Severity:** Medium
- **Mitigation:** soft-optional service, `pdf-lib` fallback, concurrency 2, timeout, output cap.

#### Export files leak through storage
- **Scenario:** an attachment URL is guessed or shared.
- **Severity:** High
- **Mitigation:** private attachments, download only through the reports route which re-checks requester + folder + field ACL; no public URLs.

#### Storage growth
- **Severity:** Low
- **Mitigation:** retention prune with attachments.

## Changelog

### 2026-12-02
- Draft created (decision D5).
