import type { EntityManager } from '@mikro-orm/postgresql'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { ReportExecution } from '../data/entities'
import type { ReportsAccess } from './access'
import { loadDataset } from './datasets-registry'
import { FieldAclDeniedError, validateDefinitionAgainstAcl } from './field-redact'
import { canRunReport, canViewDashboard, loadScopedDashboard, loadScopedReport } from './report-access'

/** Users a scheduled delivery's stored file was produced for (link fallback in emails). */
export function executionRecipientUserIds(execution: Pick<ReportExecution, 'resultMetaJson'>): string[] {
  const meta = execution.resultMetaJson as { recipientUserIds?: unknown } | null | undefined
  return Array.isArray(meta?.recipientUserIds) ? meta.recipientUserIds.filter((id): id is string => typeof id === 'string') : []
}

/** Reports whose data a dashboard PDF contains (tiles that rendered; failed / forbidden tiles carry no data). */
export function renderedReportIds(execution: Pick<ReportExecution, 'resultMetaJson'>): string[] {
  const meta = execution.resultMetaJson as { renderedReportIds?: unknown } | null | undefined
  return Array.isArray(meta?.renderedReportIds) ? meta.renderedReportIds.filter((id): id is string => typeof id === 'string') : []
}

/** Is `userId` the owner of this execution's file (requester, or a recipient of the scheduled run it served)? */
export function isExecutionFileOwner(execution: Pick<ReportExecution, 'requestedByUserId' | 'scheduleId' | 'resultMetaJson'>, userId: string): boolean {
  if (execution.requestedByUserId && execution.requestedByUserId === userId) return true
  return Boolean(execution.scheduleId) && executionRecipientUserIds(execution).includes(userId)
}

async function canStillSeeReport(em: EntityManager, reportId: string, access: ReportsAccess, definition?: ReportDefinition): Promise<boolean> {
  const report = await loadScopedReport(em, reportId, access)
  if (!report || !(await canRunReport(em, report, access))) return false
  const dataset = await loadDataset(report.datasetId, access.userFeatures, { em, access })
  if (!dataset) return false
  try {
    validateDefinitionAgainstAcl(definition ?? (report.definitionJson as ReportDefinition), dataset, access.userFeatures)
    return true
  } catch (err) {
    if (err instanceof FieldAclDeniedError) return false
    throw err
  }
}

/**
 * Live download check for a stored export file: the caller owns the file
 * and can still see what it contains right now — folder ACL on the report
 * (or the dashboard and every tile's report) and field ACL on the
 * definition. A revoked share or field permission stops the download.
 */
export async function canDownloadExecutionFile(
  em: EntityManager,
  execution: Pick<ReportExecution, 'requestedByUserId' | 'scheduleId' | 'resultMetaJson' | 'reportId' | 'dashboardId'>,
  access: ReportsAccess,
): Promise<boolean> {
  if (!isExecutionFileOwner(execution, access.userId)) return false
  if (execution.reportId) {
    const meta = execution.resultMetaJson as { definition?: ReportDefinition } | null | undefined
    return canStillSeeReport(em, execution.reportId, access, meta?.definition)
  }
  if (execution.dashboardId) {
    const dashboard = await loadScopedDashboard(em, execution.dashboardId, access)
    if (!dashboard || !(await canViewDashboard(em, dashboard, access))) return false
    for (const reportId of renderedReportIds(execution)) {
      if (!(await canStillSeeReport(em, reportId, access))) return false
    }
    return true
  }
  return false
}
