import type { EntityManager } from '@mikro-orm/postgresql'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { Report, type ReportSchedule } from '../data/entities'
import type { ReportsAccess } from './access'
import { alertMeasuresOf, type AlertMeasureInfo } from './alert-condition'
import { loadDataset } from './datasets-registry'

type Translate = (key: string, fallback: string) => string

/** Display name of an alert measure: the author's alias, else "aggregation · field label". */
export function alertMeasureDisplayName(measure: AlertMeasureInfo, fieldLabel: string | null, translate: Translate): string {
  if (measure.customAlias || !measure.field || !measure.aggregation) return measure.alias
  return translate('reports.detail.result.measureLabel', '{aggregation} · {field}')
    .replace('{aggregation}', translate(`reports.detail.aggregation.${measure.aggregation}`, measure.aggregation))
    .replace('{field}', fieldLabel ?? measure.field)
}

/**
 * Measure names for the alert conditions of `schedules`, keyed by schedule id.
 * Reads the referenced reports in one query and each dataset once.
 */
export async function scheduleConditionMeasureNames(
  em: EntityManager,
  schedules: ReadonlyArray<Pick<ReportSchedule, 'id' | 'reportId' | 'conditionJson'>>,
  access: ReportsAccess,
  translate: Translate,
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const withCondition = schedules.filter((schedule) => {
    const measure = (schedule.conditionJson as { measure?: unknown } | null | undefined)?.measure
    return typeof measure === 'string' && measure.length > 0
  })
  if (!withCondition.length) return out
  const reportIds = Array.from(new Set(withCondition.map((schedule) => schedule.reportId)))
  const reports = await em.find(
    Report,
    { tenantId: access.tenantId, organizationId: access.organizationId, id: { $in: reportIds }, deletedAt: null } as Record<string, unknown>,
  )
  const reportById = new Map(reports.map((report) => [report.id, report]))
  const fieldLabelsByDataset = new Map<string, Map<string, string>>()
  for (const schedule of withCondition) {
    const report = reportById.get(schedule.reportId)
    if (!report) continue
    const alias = (schedule.conditionJson as { measure: string }).measure
    const measure = alertMeasuresOf(report.definitionJson as ReportDefinition).find((entry) => entry.alias === alias)
    if (!measure) continue
    let fieldLabels = fieldLabelsByDataset.get(report.datasetId)
    if (!fieldLabels) {
      const dataset = await loadDataset(report.datasetId, access.userFeatures, { em, access })
      fieldLabels = new Map((dataset?.fields ?? []).map((field) => [field.key, translate(field.labelKey, field.key)]))
      fieldLabelsByDataset.set(report.datasetId, fieldLabels)
    }
    out.set(schedule.id, alertMeasureDisplayName(measure, measure.field ? fieldLabels.get(measure.field) ?? null : null, translate))
  }
  return out
}
