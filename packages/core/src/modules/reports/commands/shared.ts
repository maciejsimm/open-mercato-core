import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ReportFolder, ReportFolderShare } from '../data/entities'
import type { Dataset, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { FolderAclContext, ReportFolderRecord, ReportFolderShareRecord } from '../lib/folder-acl'
import { buildFolderAclContext, resolveAccessForUser, type ReportsAccess } from '../lib/access'
import { loadDataset, type DatasetScope } from '../lib/datasets-registry'
import { canRunReport, loadScopedReport } from '../lib/report-access'
import { FieldAclDeniedError, validateDefinitionAgainstAcl } from '../lib/field-redact'
import { AuthoringError, assertAuthoringValid } from '../lib/authoring'
import { resolveCrossFilters } from '../lib/execute'
import { UnsupportedFilterError } from '../lib/query-translator'

export function requireTenant(ctx: CommandRuntimeContext): { tenantId: string; organizationId: string; userId: string } {
  const tenantId = ctx.auth?.tenantId
  const organizationId = ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null
  const userId = ctx.auth?.sub ?? null
  if (!tenantId) throw new CrudHttpError(401, { error: 'Tenant scope required' })
  if (!organizationId) throw new CrudHttpError(400, { error: 'Organization scope required' })
  if (!userId) throw new CrudHttpError(401, { error: 'User scope required' })
  return { tenantId, organizationId, userId }
}

export async function loadFolderRecord(
  em: EntityManager,
  folderId: string,
  tenantId: string,
  organizationId: string,
): Promise<ReportFolderRecord | null> {
  const folder = await em.findOne(ReportFolder, {
    id: folderId,
    tenantId,
    organizationId,
    deletedAt: null,
  } as Record<string, unknown>)
  if (!folder) return null
  return {
    id: folder.id,
    kind: folder.kind,
    ownerUserId: folder.ownerUserId ?? null,
    organizationId: folder.organizationId,
    tenantId: folder.tenantId,
  }
}

export async function loadFolderShares(
  em: EntityManager,
  folderId: string,
): Promise<ReportFolderShareRecord[]> {
  const shares = await em.find(ReportFolderShare, { folderId } as Record<string, unknown>)
  return shares.map((s) => ({
    id: s.id,
    folderId: s.folderId,
    principalType: s.principalType,
    principalId: s.principalId,
    permission: s.permission,
  }))
}

export async function loadAclContext(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  folderId: string,
  tenantId: string,
  organizationId: string,
): Promise<{ folder: ReportFolderRecord; acl: FolderAclContext; access: ReportsAccess }> {
  const folder = await loadFolderRecord(em, folderId, tenantId, organizationId)
  if (!folder) throw new CrudHttpError(404, { error: 'Folder not found' })
  const shares = await loadFolderShares(em, folderId)
  const access = await loadCommandAccess(ctx, em, tenantId, organizationId)
  return { folder, acl: buildFolderAclContext(access, shares), access }
}

/**
 * Live ACL + role ids of the command's actor. Never trusts JWT `features` /
 * `roles` claims: role shares store role UUIDs and grants can change after
 * the token was issued.
 */
export async function loadCommandAccess(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  tenantId: string,
  organizationId: string,
): Promise<ReportsAccess> {
  const userId = ctx.auth?.sub
  if (!userId) throw new CrudHttpError(401, { error: 'User scope required' })
  return resolveAccessForUser(ctx.container, em, userId, { tenantId, organizationId })
}

export function readTileReportIds(layout: unknown): string[] {
  const tiles = (layout as { tiles?: Array<{ reportId?: unknown }> } | null | undefined)?.tiles ?? []
  return Array.from(
    new Set(tiles.map((tile) => tile.reportId).filter((id): id is string => typeof id === 'string' && id.length > 0)),
  )
}

/**
 * Dashboard save guard: every tile must reference a report the author can
 * view right now (folder ACL), so a dashboard can never surface a report
 * its author could not open. Unknown ids are rejected the same way. On
 * update only tiles added by this save are checked, so a co-editor is not
 * blocked by tiles someone else placed (those stay ACL-checked at run time).
 */
export async function assertTileReportsViewable(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  layout: unknown,
  scope: { tenantId: string; organizationId: string },
  previousLayout?: unknown,
): Promise<void> {
  const existing = new Set(readTileReportIds(previousLayout))
  const reportIds = readTileReportIds(layout).filter((id) => !existing.has(id))
  if (!reportIds.length) return
  const access = await loadCommandAccess(ctx, em, scope.tenantId, scope.organizationId)
  const denied: string[] = []
  for (const reportId of reportIds) {
    const report = await loadScopedReport(em, reportId, scope)
    if (!report || !(await canRunReport(em, report, access))) denied.push(reportId)
  }
  if (denied.length) {
    throw new CrudHttpError(403, { error: 'Forbidden — tile report not viewable', code: 'tile_report_forbidden', reportIds: denied })
  }
}

/**
 * Save-time field-ACL enforcement (point 2 of the three-point contract):
 * the saving user must be able to see the dataset and every field the
 * definition references.
 */
export async function assertDefinitionSavable(
  datasetId: string,
  definition: ReportDefinition,
  userFeatures: ReadonlySet<string>,
  scope?: DatasetScope,
): Promise<void> {
  const dataset = await loadDataset(datasetId, userFeatures, scope)
  if (!dataset) throw new CrudHttpError(400, { error: 'Dataset not found or not visible', code: 'REPORT_DATASET_NOT_FOUND' })
  try {
    validateDefinitionAgainstAcl(definition, dataset, userFeatures)
    const joinedDatasets: Record<string, Dataset> = {}
    for (const join of dataset.joins ?? []) {
      const target = await loadDataset(join.dataset, userFeatures)
      if (target) joinedDatasets[join.dataset] = target
    }
    assertAuthoringValid(definition, dataset, joinedDatasets)
    await resolveCrossFilters({ definition, dataset, userFeatures })
  } catch (err) {
    if (err instanceof FieldAclDeniedError) {
      throw new CrudHttpError(403, { error: 'The report references fields you may not see', code: err.code, fields: err.fields })
    }
    if (err instanceof AuthoringError) {
      throw new CrudHttpError(400, { error: err.message, code: err.code, reason: err.reason, path: err.path })
    }
    if (err instanceof UnsupportedFilterError) {
      throw new CrudHttpError(400, { error: err.message, code: err.code })
    }
    throw err
  }
}

/**
 * Record-list tiles (dashboards v2) read a dataset directly: on save, the
 * author must see the dataset and every column / filter field of each
 * record-list tile (field ACL), like a report definition.
 */
export async function assertRecordListTilesVisible(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  layout: unknown,
  scope: { tenantId: string; organizationId: string },
): Promise<void> {
  const tiles = ((layout as { tiles?: Array<{ id?: string; kind?: string; recordList?: { datasetId: string; columns: string[]; filters?: unknown[]; sort?: Array<{ field: string; dir: 'asc' | 'desc' }> } }> } | null)?.tiles ?? [])
    .filter((tile) => tile.kind === 'record_list' && tile.recordList)
  if (!tiles.length) return
  const access = await loadCommandAccess(ctx, em, scope.tenantId, scope.organizationId)
  for (const tile of tiles) {
    const config = tile.recordList!
    const dataset = await loadDataset(config.datasetId, access.userFeatures, { em, access })
    if (!dataset) throw new CrudHttpError(403, { error: 'Forbidden — dataset not visible', code: 'tile_dataset_forbidden', tileId: tile.id })
    const definition = { type: 'flat_list', fields: config.columns, filters: config.filters ?? [], sort: config.sort ?? [] } as ReportDefinition
    try {
      validateDefinitionAgainstAcl(definition, dataset, access.userFeatures)
    } catch (err) {
      if (err instanceof FieldAclDeniedError) {
        throw new CrudHttpError(403, { error: 'Forbidden — field not visible', code: err.code, fields: err.fields, tileId: tile.id })
      }
      throw err
    }
  }
}
