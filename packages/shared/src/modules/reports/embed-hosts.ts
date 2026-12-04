/**
 * Report embed host contract (spec `2026-12-02-reports-record-page-embeds.md` §1).
 *
 * A module that renders a record page declares, in its `extension-points.ts`,
 * which of its injection spots can host report / dashboard embeds:
 *
 * ```ts
 * export const reportEmbedHosts = defineReportEmbedHosts([{ spotId: ..., hostEntityId: ..., placements: {...}, bindableFields: [...] }])
 * ```
 *
 * The reports generator collects every module's `reportEmbedHosts` into
 * `reports-embed-hosts.generated.ts`; the reports module reads that registry
 * and never imports the host module. Declarations are plain data so they can
 * travel to the browser through `GET /api/reports/embeds/hosts`.
 */

export const REPORT_EMBED_PLACEMENTS = ['after-header', 'tab', 'sidebar'] as const

export type ReportEmbedPlacement = (typeof REPORT_EMBED_PLACEMENTS)[number]

export type ReportEmbedBindableFieldKind = 'id' | 'text' | 'fk' | 'custom_field'

export type ReportEmbedBindableField = {
  /**
   * Dotted path into the `data` object the host page passes to its
   * `InjectionSpot` (e.g. `company.id`). `customFields.*` declares that any
   * `customFields.<key>` path is bindable.
   */
  path: string
  labelKey?: string
  /** English fallback label. */
  label?: string
  kind: ReportEmbedBindableFieldKind
  /** Target of an `fk` / `id` field (informational, e.g. `auth.users`). */
  target?: string
}

export type ReportEmbedHostDeclaration = {
  /**
   * Canonical host id stored on embeds (`reports_embeds.host_spot_id`). By
   * convention the id of the host's after-header injection spot.
   */
  spotId: string
  /** Older ids stored embeds may still carry; resolved to this host. */
  aliases?: readonly string[]
  /** Resource kind the host page puts in its injection context (`customers.company`). */
  hostEntityId: string
  /** Optional query-engine entity id of the record (`customers:customer_entity`). */
  entityId?: string
  labelKey?: string
  label?: string
  /** Injection spot per supported placement. `after-header` is required. */
  placements: Partial<Record<ReportEmbedPlacement, string>> & { 'after-header': string }
  bindableFields: readonly ReportEmbedBindableField[]
  /** List endpoint used to pick a sample record for the admin configurator preview. */
  sampleListPath?: string
  /** Detail endpoint returning the same `data` shape the host page injects; `{id}` is replaced. */
  sampleDetailPath?: string
  /** `list-item` when the detail endpoint is a list filtered by id (`{ items: [record] }`). */
  sampleDetailShape?: 'record' | 'list-item'
  /** Path of the record's display name inside the host payload. */
  displayNamePath?: string
}

export function defineReportEmbedHosts<const T extends readonly ReportEmbedHostDeclaration[]>(hosts: T): T {
  for (const host of hosts) {
    if (!host.spotId || !host.hostEntityId) {
      throw new Error('[internal] report embed hosts require spotId and hostEntityId')
    }
    if (!host.placements?.['after-header']) {
      throw new Error(`[internal] report embed host '${host.spotId}' must declare an after-header placement`)
    }
  }
  return hosts
}
