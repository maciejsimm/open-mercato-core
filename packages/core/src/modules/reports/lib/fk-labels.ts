import type { Dataset, DatasetJoin, ReportColumnDescriptor } from '@open-mercato/shared/modules/reports/dsl'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { loadDataset } from './datasets-registry'
import { hasAnyReportFeature } from './feature-access'

const MAX_VALUES_PER_TARGET = 1000
const LOOKUP_PAGE_SIZE = 100

export type FkLabelContext = {
  dataset: Dataset
  columns: readonly ReportColumnDescriptor[] | undefined
  rows: readonly Record<string, unknown>[]
  userFeatures: ReadonlySet<string>
  userId?: string
  tenantId: string
  organizationId: string
}

type LabelTarget = { join: DatasetJoin & { labelField: string }; target: Dataset; columnKeys: string[] }

/** The join a fk field resolves its labels through, when the dataset declares one with a `labelField`. */
export function findLabelJoin(dataset: Dataset, fieldKey: string): (DatasetJoin & { labelField: string }) | null {
  const field = dataset.fields.find((entry) => entry.key === fieldKey)
  if (!field || field.kind !== 'fk') return null
  const joinTo = (field as { joinTo?: unknown }).joinTo
  if (typeof joinTo !== 'string') return null
  const join = dataset.joins?.find((entry) => entry.id === joinTo)
  if (!join || typeof join.labelField !== 'string' || !join.labelField) return null
  return join as DatasetJoin & { labelField: string }
}

/** Distinct non-empty string values of the given keys, capped. */
export function collectFkValues(rows: readonly Record<string, unknown>[], keys: readonly string[], cap = MAX_VALUES_PER_TARGET): string[] {
  const out = new Set<string>()
  for (const row of rows) {
    for (const key of keys) {
      const value = row[key]
      if (typeof value === 'string' && value.length > 0) out.add(value)
      if (out.size >= cap) return Array.from(out)
    }
  }
  return Array.from(out)
}

/**
 * Resolve display labels for fk columns of a result (F-A11). One batched
 * lookup per fk target dataset, over the returned values only, in the
 * caller's tenant/organization scope with the caller's features and user id
 * (row-level RBAC applies). Targets the viewer cannot see, or whose label
 * field is ACL-protected from the viewer, are skipped — those values keep
 * showing the raw id. Returns a flat `id → label` map. Never throws: a
 * failed lookup only means ids are shown.
 */
export async function resolveFkLabels(queryEngine: QueryEngine, ctx: FkLabelContext): Promise<Record<string, string>> {
  const fkKeys = (ctx.columns ?? []).filter((column) => column.kind === 'fk').map((column) => column.key)
  if (!fkKeys.length || !ctx.rows.length) return {}
  const targets = new Map<string, LabelTarget>()
  for (const key of fkKeys) {
    const join = findLabelJoin(ctx.dataset, key)
    if (!join) continue
    const cacheKey = `${join.dataset}:${join.on.remote}:${join.labelField}`
    const existing = targets.get(cacheKey)
    if (existing) {
      existing.columnKeys.push(key)
      continue
    }
    const target = await loadDataset(join.dataset, ctx.userFeatures)
    if (!target) continue
    const labelAcl = target.fieldAcl?.[join.labelField]
    if (labelAcl?.length && !hasAnyReportFeature(ctx.userFeatures, labelAcl)) continue
    targets.set(cacheKey, { join, target, columnKeys: [key] })
  }
  const labels: Record<string, string> = {}
  for (const { join, target, columnKeys } of targets.values()) {
    const values = collectFkValues(ctx.rows, columnKeys)
    for (let index = 0; index < values.length; index += LOOKUP_PAGE_SIZE) {
      const chunk = values.slice(index, index + LOOKUP_PAGE_SIZE)
      try {
        const result = await queryEngine.query(target.entityType, {
          fields: [join.on.remote, join.labelField],
          filters: [{ field: join.on.remote, op: 'in', value: chunk }],
          page: { page: 1, pageSize: LOOKUP_PAGE_SIZE },
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
          extensions: {
            ...(ctx.userId ? { userId: ctx.userId } : {}),
            userFeatures: [...ctx.userFeatures],
          },
        })
        for (const item of result.items as Record<string, unknown>[]) {
          const id = item[join.on.remote]
          const label = item[join.labelField]
          if (typeof id === 'string' && label !== null && label !== undefined && String(label).length > 0) {
            labels[id] = String(label)
          }
        }
      } catch {
        break
      }
    }
  }
  return labels
}
