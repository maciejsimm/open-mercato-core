# Reports: Record-Page Embeds

> **Status:** Draft (2026-12-02). Spec 6 of the roadmap `.ai/specs/2026-12-02-reports-scale-and-salesforce-parity.md`. Depends on spec 3 (tiers, cache).

## TLDR

- Record pages discover embed spots from module extension points instead of a hard-coded list.
- Admins add a report or dashboard to a record page **from that page** (edit-layout mode), map its parameters to record fields, and pick placement: after the header, an "Analytics" tab, or a sidebar card.
- Visibility rules per embed: required features and a condition on record fields.
- One batched request per spot; each card runs lazily when it scrolls into view or its tab opens, in the `interactive` tier; an empty bound value never widens the query (spec 1, F-A4).

## Overview

PR #1 supports embeds on person, company, deal, sales order, sales quote (`after-header`) and the catalog product form, configured only on `/backend/reports/embeds` by `reports.embed.manage`. Spots are hard-coded in `lib/embed-spots.ts:66` and mirrored in `widgets/injection-table.ts`. Each card fires 2 eager requests on every record open. Embedded dashboards render tiles without charts.

## Problem Statement

- New record pages (or customer modules) cannot host embeds without editing `reports`.
- Admins configure embeds away from the page they affect.
- No per-role or per-record-condition visibility; one fixed slot per page.
- 2N eager requests per record open; heavy embeds slow every record page.
- Embedded dashboards lose charts and layout.

## Proposed Solution

### 1. Spot discovery

- Host modules declare report embed hosts in their `extension-points.ts` (customers already exposes `extensionPoints.hosts.*`):

```ts
reportEmbedHosts: [{
  spotId: 'customers.company.detail',
  entityId: 'customers:customer_company_profile',
  placements: ['after-header', 'tab', 'sidebar'],
  bindableFields: [
    { path: 'id', labelKey: 'customers.fields.id', kind: 'fk', target: 'customers.companies' },
    { path: 'ownerUserId', labelKey: 'customers.fields.owner', kind: 'fk', target: 'auth.users' },
    { path: 'customFields.*', kind: 'custom_field' },
  ],
}]
```

- The generator collects hosts into a generated registry; `lib/embed-spots.ts` reads it. The reports module injects one host widget per declared placement through the standard injection runtime.
- Existing spot ids remain valid (aliases), so stored embeds keep working.

### 2. Placement from the record page

- Users with `reports.embed.manage` see "Customise analytics" on record pages with a declared host.
- Flow: choose report or dashboard (searchable picker with names), map each report parameter to a bindable record field or a fixed value, choose placement, size (compact / normal / tall), collapsed by default yes/no, title.
- Preview renders immediately against the current record.
- Saved through the existing embed commands (undoable). The admin list page stays as an overview with filters by spot.

### 3. Visibility rules

- `visibility_json`: `requiredFeatures[]` and an optional `condition` (filter tree over bindable record fields, e.g. `status in ('active','won') AND customFields.segment = 'enterprise'`).
- The client evaluates the condition on the loaded record to avoid a request; the render endpoint re-evaluates it on the server.
- Users who cannot view the embedded artifact (folder ACL) do not get the embed at all (no error cards).

### 4. Rendering and performance

- `GET /api/reports/embeds/render?spot=&recordId=` returns, in one call, the visible embeds for the spot: id, title, placement, size, artifact type, artifact name, report definition summary needed to render (type, chart config, column descriptors), and resolved parameter values (server-side resolution of bindings from the record).
- Each card runs `POST /api/reports/reports/:id/run` (or the dashboard tile endpoint) in the `interactive` tier when visible (`IntersectionObserver`) or when its tab opens. Collapsed cards do not run until expanded.
- Results are cached (spec 3); materialised reports serve instantly.
- **Empty binding:** if a bound value is empty, the card shows "No data for this record" and does not run.
- **Index guard:** the configurator warns when a binding filters a field not in the dataset's `indexedFields` on a dataset marked `large: true`; such embeds default to collapsed.
- Embedded dashboards use the read-only dashboard grid with tile titles and charts (spec 5 per-tile endpoint).

### 5. Related-list style chart

- Size `compact` renders a small chart with the total and a "View report" link that drills down with the record filter applied, similar to Salesforce report charts on record pages.

## Data Models

### ReportEmbed (`reports_embeds`), changed
- `placement` text (`after-header` | `tab` | `sidebar`), `size` text, `collapsed` boolean, `sort_order` int, `visibility_json` jsonb, `title` text null.
- Index `(tenant_id, organization_id, spot_id) where deleted_at is null`.

## API Contracts

| Method & path | Change |
|---|---|
| `GET /api/reports/embeds/render` | new; batched, ACL- and visibility-filtered |
| `GET /api/reports/embeds` | filters by artifact ACL (no error cards); `z.coerce.boolean` bug fixed |
| `POST/PUT /api/reports/embeds` | placement, size, visibility, title; spot validated against the generated registry |
| `GET /api/reports/embeds/hosts` | new; declared hosts with bindable fields (for the configurator) |

AI/MCP tools: `reports.list_record_embeds`, `reports.create_record_embed` (approval required as a write).

## UI/UX

- Record page: "Customise analytics" (pencil) in the analytics area; Analytics tab when any tab embed exists.
- Cards: `SectionHeader` with title, "As of", refresh, open report; collapsible.
- Configurator as a dialog (Cmd/Ctrl+Enter save, Escape cancel).

## Migration & Compatibility

- Existing embeds migrate to `placement = 'after-header'`, `collapsed = false`.
- Hard-coded spots become generated entries declared by customers, sales and catalog in their `extension-points.ts`.

## Implementation Plan

1. Extension-point host contract + generator + registry; declare hosts in customers, sales, catalog.
2. Render endpoint + lazy cards + empty-binding behaviour + tab and sidebar placements.
3. In-page configurator with preview; visibility rules.
4. Embedded dashboards with charts; compact related-list chart; index guard.

### Testing Strategy
- Unit: binding resolution, condition evaluation, host registry generation.
- Integration: company page loads embeds lazily (no run request until scrolled), empty binding shows empty state, visibility by feature and by condition, user without folder access sees no card, embed created from the record page appears for other users.
- Performance: record page with 5 embeds issues 1 render request on load; first visible card ≤ 300 ms on the 1M dataset with an indexed FK.

## Risks & Impact Review

#### Embed widens data scope
- **Scenario:** binding resolves empty or to a wrong field.
- **Severity:** High
- **Mitigation:** empty binding never runs; server-side binding resolution; integration test.

#### Record page slowdown
- **Severity:** Medium
- **Mitigation:** lazy runs, collapsed by default on large datasets, interactive tier timeout, cache.

## Changelog

### 2026-12-02
- Draft created.
