# Reports: Authoring Parity with Salesforce

> **Status:** Draft (2026-12-02). Spec 7 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`. Depends on spec 2 (SQL aggregation).

## TLDR

Adds the report-building features that make the module comparable to Salesforce Reports: custom filter logic with OR, relative dates, executed joins (report types), cross filters ("with / without related"), buckets, row-level and summary formulas, subtotals and grand totals with "hide details", conditional formatting and drill-down to records. Everything compiles to SQL through the spec 2 builder; only summary formulas run in JS, over at most `limit` groups.

## Overview

PR #1 supports AND-only filters (OR groups pass validation but throw at runtime), date-range tokens, declared but unexecuted joins, and no formulas, buckets, subtotals or conditional formatting.

## Problem Statement

Users cannot express common business questions: "won or open deals in Q3", "orders placed before today", "revenue by customer segment", "companies without deals this year", "margin % per product", "highlight deals below 10k", "show me the orders behind this bar".

## Proposed Solution

| Feature | Definition shape (additive DSL) | Execution |
|---|---|---|
| Custom filter logic | filters numbered in order; `filterLogic: "1 AND (2 OR 3)"` | parsed to a filter tree (max depth 5, max 20 filters), translated to SQL; `query-translator` gains OR |
| Relative dates | filter kind `relative_date`: `{ field, op: 'before' | 'after' | 'on' | 'within', anchor: 'today' | 'now' | 'start_of_week' | 'start_of_month' | 'start_of_quarter' | 'start_of_year', offset, unit }` | resolved at run time in the report timezone |
| Executed joins (report types) | fields `<joinId>.<field>` from dataset `joins[]` (many-to-one) | `LEFT JOIN` with own scope guard (spec 2) |
| Cross filters | `crossFilters: [{ relation, with: boolean, filters[] }]`; relations declared on datasets (`relations: [{ id, dataset, on }]`, one-to-many) | `EXISTS` / `NOT EXISTS` subquery on the related base table with tenant/org guard and the related dataset's field ACL |
| Buckets | `buckets: [{ alias, field, kind: 'ranges' | 'values', ranges?: [{ upTo, label }], groups?: [{ label, values[] }], otherLabel }]` | `CASE WHEN` expression usable as a dimension or a column |
| Row-level formulas | `formulas: [{ alias, expr, kind: 'number' | 'money' | 'percent' | 'date' | 'text' }]` | expression parsed to an AST; whitelist: `+ - * /`, comparison, `IF`, `ROUND`, `ABS`, `COALESCE`, `DATE_DIFF(unit, a, b)`, `TODAY()`; identifiers = dataset fields; literals bound; compiled to SQL |
| Summary formulas | `summaryFormulas: [{ alias, expr, kind }]` over measure aliases, e.g. `sum_margin / sum_revenue` | evaluated in JS after aggregation (≤ `limit` rows), division by zero -> null |
| Subtotals / grand total | `showSubtotals`, `showGrandTotal` | `ROLLUP` (spec 2) |
| Hide details | `hideDetails` | grouped report renders only group rows |
| Top N | `limit` + `otherBucket` | spec 2 |
| Conditional formatting | `conditionalFormats: [{ column, rules: [{ op, value, tone }] }]`, max 3 rules per column | client-side render with DS status tokens; also applied in PDF and XLSX (cell fill) |
| Drill-down to records | group row action "Show records" | opens a flat list of the same dataset with the group values added as filters (keyset paged) |
| Row count measure | `count` already exists; "Record count" shown by default in grouped reports like Salesforce | n/a |

### Builder UX

- Filters panel: numbered filters, "Add filter logic" input with live validation, relative date picker.
- Fields panel: fields of joined datasets grouped under the join label; "Add bucket", "Add formula" actions with editors that validate on the server (`POST /api/reports/formulas/validate`).
- Cross filters section: "Show <records> with / without <relation>" plus sub-filters.
- Grouped results: subtotal rows collapsible; "Hide details" toggle; "Show records" per group.
- Column menu: conditional formatting rules.

### Validation and ACL

- Every field referenced in formulas, buckets, cross filters and joins goes through the field ACL at builder load, save and run (three-point contract).
- Encrypted fields cannot appear in formulas, buckets, cross-filter conditions except equality where supported.
- Formula parser: hand-written recursive descent or a small grammar; no `eval`, no SQL passthrough; fuzz tests.

## Data Models

No new tables. Report `definition_json` gains the optional fields above; `definition-migrate.ts` bumps `definitionVersion`.

## API Contracts

| Method & path | Change |
|---|---|
| `POST /api/reports/formulas/validate` | new; `{ datasetId, expr, scope: 'row' | 'summary', measures? }` -> type or errors; `reports.author` |
| `GET /api/reports/datasets/:id` | adds `joins` with fields, `relations` for cross filters |
| preview / run / export | accept the new definition fields |

AI/MCP tools: dataset description tool returns joins, relations and formula functions so the AI authoring agent (parent spec Phase 7) can use them.

## Implementation Plan

1. Filter logic with OR + relative dates (validator, translator, UI).
2. Executed many-to-one joins in the builder + field picker groups.
3. Cross filters (dataset `relations`, `EXISTS` translation, UI).
4. Buckets and row-level formulas (parser, compiler, validation endpoint, UI).
5. Summary formulas, subtotals/grand total UI, hide details, conditional formatting, drill-down to records.

### Testing Strategy
- Unit: filter-logic parser (precedence, invalid references), relative date resolution across DST, formula parser and compiler (whitelist, injection attempts, division by zero), bucket SQL, cross-filter SQL with scope guards.
- Integration: "companies without deals in 2026" returns correct counts per tenant; formula column sorts and filters; conditional formatting appears in UI, PDF and XLSX.

## Risks & Impact Review

#### Formula injection
- **Severity:** High
- **Mitigation:** AST whitelist, identifiers resolved from dataset metadata only, all literals bound, fuzz tests.

#### Cross filters leak related data
- **Scenario:** `EXISTS` on a related entity the user cannot see.
- **Severity:** High
- **Mitigation:** the related dataset's `requiredFeatures` and field ACL apply; scope guard on the subquery; row-safety rule (spec 2) applies to the related entity.

#### Complex definitions produce slow SQL
- **Severity:** Medium
- **Mitigation:** cost guard and tiers (spec 3); limits on filters, formulas and buckets per report.

## Changelog

### 2026-12-02
- Draft created.
