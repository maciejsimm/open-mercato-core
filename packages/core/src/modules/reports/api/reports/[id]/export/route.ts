import { NextResponse } from 'next/server'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { Report, ReportFolder, ReportFolderShare } from '../../../../data/entities'
import { loadDataset } from '../../../../lib/datasets-registry'
import type { Dataset } from '@open-mercato/shared/modules/reports/dsl'
import { detectLocale, loadDictionary } from '@open-mercato/shared/lib/i18n/server'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import {
  REPORT_EXPORT_FORMATS,
  REPORT_FILE_FORMATS,
  normalizeReportExportFormat,
  normalizeReportFileFormat,
  reportExportFilename,
  runReportExport,
  serializeReportResult,
  type ExportTranslate,
  type ReportFileFormat,
  type ReportSerializedExport,
} from '../../../../lib/export'
import { EXPORT_PAGE_SIZE } from '../../../../lib/export-build'
import { dispatchExport, SYNC_EXPORT_MAX_BYTES } from '../../../../lib/export-dispatch'
import { executeReport } from '../../../../lib/execute'
import type { ReportsAccess } from '../../../../lib/access'
import type { AggregateDeps } from '../../../../lib/sql/aggregate'
import { isAggregateUserError } from '../../../../lib/sql/errors'
import { FieldAclDeniedError, validateDefinitionAgainstAcl } from '../../../../lib/field-redact'
import { runErrorResponse } from '../../../../lib/run-errors'
import { canRunReport, loadScopedReport, markArtifactExecuted } from '../../../../lib/report-access'
import { canViewFolder, resolveArtifactPermission, type FolderAclContext } from '../../../../lib/folder-acl'
import { reportsTag, reportsErrorSchema } from '../../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.view', 'reports.export'] },
  POST: { requireAuth: true, requireFeatures: ['reports.view', 'reports.export'] },
}

const exportBodySchema = z.object({
  format: z.string().trim().min(1).max(20),
  params: z.record(z.string(), z.unknown()).optional(),
  /** `async` forces a background export even when the result is small. */
  mode: z.enum(['auto', 'async']).optional(),
  /** IANA timezone for "As of" and dates in the PDF. */
  timeZone: z.string().trim().max(64).optional(),
})

function isValidTimeZone(value: string | undefined): value is string {
  if (!value) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return true
  } catch {
    return false
  }
}

/**
 * Primary export route. Small CSV / XLSX / JSON results (one page, ≤ 1 MB)
 * return the file at once; everything else — and every PDF — runs in the
 * `reports-export-build` worker: 202 `{ executionId, progressJobId }`, a
 * `ProgressJob` in the top bar, and a `reports.export_ready` notification
 * linking to `GET /api/reports/executions/:id/download`.
 */
export async function POST(req: Request, ctx: { params?: { id?: string } }) {
  const reportId = ctx.params?.id
  if (!reportId || !z.string().uuid().safeParse(reportId).success) {
    return NextResponse.json({ error: { code: 'REPORT_NOT_FOUND', message: 'Report not found' } }, { status: 404 })
  }
  let raw: unknown = {}
  try {
    raw = await req.json()
  } catch {
    raw = {}
  }
  const parsed = exportBodySchema.safeParse(raw ?? {})
  if (!parsed.success) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'Invalid export body' } }, { status: 400 })
  }
  const format = normalizeReportFileFormat(parsed.data.format)
  if (!format) {
    return NextResponse.json(
      {
        error: {
          code: 'REPORT_EXPORT_FORMAT_UNSUPPORTED',
          message: `Format '${parsed.data.format}' is not supported. Supported: ${REPORT_FILE_FORMATS.join(', ')}.`,
        },
      },
      { status: 400 },
    )
  }
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, container, em } = resolved
  const report = await loadScopedReport(em, reportId, access)
  if (!report) {
    return NextResponse.json({ error: { code: 'REPORT_NOT_FOUND', message: 'Report not found' } }, { status: 404 })
  }
  if (!(await canRunReport(em, report, access))) {
    return NextResponse.json(
      { error: { code: 'REPORT_FOLDER_FORBIDDEN', message: 'You do not have access to this report' } },
      { status: 403 },
    )
  }
  const dataset = await loadDataset(report.datasetId, access.userFeatures, { em, access })
  if (!dataset) {
    return NextResponse.json(
      { error: { code: 'REPORT_DATASET_NOT_FOUND', message: `Dataset '${report.datasetId}' not found or not visible` } },
      { status: 404 },
    )
  }
  const definition = report.definitionJson as ReportDefinition
  const parameterDefs = (report.parametersJson as ParameterDef[] | undefined) ?? undefined
  const params = parsed.data.params ?? {}
  const locale = await detectLocale()
  const timeZone = isValidTimeZone(parsed.data.timeZone) ? parsed.data.timeZone : 'UTC'

  try {
    validateDefinitionAgainstAcl(definition, dataset, access.userFeatures)
    if (format !== 'pdf' && parsed.data.mode !== 'async') {
      const small = await trySmallSyncExport({
        queryEngine: container.resolve('queryEngine') as QueryEngine,
        dataset,
        definition,
        parameterDefs,
        params,
        access,
        em,
        container,
        format,
        sheetName: report.name,
        translate: createFallbackTranslator(await loadDictionary(locale)),
        timeZone,
      })
      if (small) {
        await markArtifactExecuted(em, 'report', report.id, access)
        const filename = reportExportFilename(report.name || `report_${report.id.slice(0, 8)}`, format)
        return new NextResponse(typeof small.body === 'string' ? small.body : new Uint8Array(small.body), {
          status: 200,
          headers: {
            'content-type': small.contentType,
            'content-disposition': `attachment; filename="${filename}"`,
            'cache-control': 'no-store',
            'x-om-report-mode': 'sync',
          },
        })
      }
    }
  } catch (err) {
    if (err instanceof FieldAclDeniedError) {
      return NextResponse.json(
        {
          error: {
            code: err.code,
            message: 'You cannot export this report because it references fields you may not see',
            fields: err.fields,
          },
        },
        { status: 403 },
      )
    }
    const tooSlowForRequest = isAggregateUserError(err) && err.code === 'report_timeout'
    if (!tooSlowForRequest) {
      const userError = runErrorResponse(err)
      if (userError) return userError
      throw err
    }
  }

  const dispatched = await dispatchExport({
    em,
    access,
    target: { kind: 'report', id: report.id, name: report.name },
    format,
    params,
    locale,
    timeZone,
    container,
  })
  await markArtifactExecuted(em, 'report', report.id, access)
  return NextResponse.json({ mode: 'async', format, ...dispatched }, { status: 202 })
}

/**
 * The small sync path: a flat list that fits one page, or an aggregate of at
 * most one page of rows, serialized to at most `SYNC_EXPORT_MAX_BYTES`.
 * `null` means "too big — export in the background".
 */
async function trySmallSyncExport(input: {
  queryEngine: QueryEngine
  dataset: Dataset
  definition: ReportDefinition
  parameterDefs?: ParameterDef[]
  params: Record<string, unknown>
  access: ReportsAccess
  em: EntityManager
  container: AggregateDeps['container']
  format: Exclude<ReportFileFormat, 'pdf'>
  sheetName: string
  translate: ExportTranslate
  timeZone: string
}): Promise<ReportSerializedExport | null> {
  const result = await executeReport(input.queryEngine, {
    dataset: input.dataset,
    definition: input.definition,
    userFeatures: input.access.userFeatures,
    userId: input.access.userId,
    tenantId: input.access.tenantId,
    organizationId: input.access.organizationId,
    params: input.params,
    parameterDefs: input.parameterDefs,
    pageSize: EXPORT_PAGE_SIZE,
    resolveFkLabels: false,
    readAllPages: input.definition.type !== 'flat_list',
    aggregateDeps: { em: input.em, container: input.container },
    timezone: input.timeZone,
  })
  if (result.meta.nextCursor || result.meta.truncated || result.rows.length > EXPORT_PAGE_SIZE) return null
  const serialized = serializeReportResult(input.definition, result, input.format, {
    sheetName: input.sheetName,
    translate: input.translate,
    timeZone: input.timeZone,
  })
  const size = typeof serialized.body === 'string' ? Buffer.byteLength(serialized.body, 'utf8') : serialized.body.length
  return size <= SYNC_EXPORT_MAX_BYTES ? serialized : null
}


const paramsQuerySchema = z.record(z.string(), z.string()).optional()

export async function GET(req: Request, ctx: { params?: { id?: string } }) {
  const reportId = ctx.params?.id
  if (!reportId) {
    return NextResponse.json(
      { error: { code: 'BAD_REQUEST', message: 'report id is required' } },
      { status: 400 },
    )
  }

  const url = new URL(req.url)
  const rawFormat = url.searchParams.get('format')
  const format = rawFormat ? normalizeReportExportFormat(rawFormat) : 'csv'
  if (!format) {
    return NextResponse.json(
      {
        error: {
          code: 'REPORT_EXPORT_FORMAT_UNSUPPORTED',
          message: `Format '${rawFormat}' is not supported. Supported: ${REPORT_EXPORT_FORMATS.join(', ')}.`,
        },
      },
      { status: 400 },
    )
  }

  // Collect parameter values from the query string (everything that is not
  // `format`). The convention matches the run route's body-shaped params map.
  const params: Record<string, unknown> = {}
  for (const [key, value] of url.searchParams.entries()) {
    if (key === 'format') continue
    params[key] = value
  }
  // Validate shape — schema is opt-in, this stays best-effort tolerant.
  paramsQuerySchema.safeParse(params)

  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { auth, access, container, em } = resolved
  const organizationId = access.organizationId


  const userFeatures = access.userFeatures

  const report = await em.findOne(Report, {
    id: reportId,
    tenantId: access.tenantId,
    organizationId,
    deletedAt: null,
  } as Record<string, unknown>)
  if (!report) {
    return NextResponse.json(
      { error: { code: 'REPORT_NOT_FOUND', message: 'Report not found' } },
      { status: 404 },
    )
  }

  const folder = await em.findOne(ReportFolder, {
    id: report.folderId,
    tenantId: access.tenantId,
    organizationId,
    deletedAt: null,
  } as Record<string, unknown>)
  if (!folder) {
    return NextResponse.json(
      { error: { code: 'REPORT_FOLDER_FORBIDDEN', message: 'Folder not found' } },
      { status: 403 },
    )
  }
  const shares = await em.find(ReportFolderShare, { folderId: folder.id } as Record<string, unknown>)
  const aclCtx: FolderAclContext = {
    userId: access.userId,
    roleIds: access.roleIds,
    userFeatures,
    shares: shares.map((s) => ({
      id: s.id,
      folderId: s.folderId,
      principalType: s.principalType,
      principalId: s.principalId,
      permission: s.permission,
    })),
  }
  const folderRec = {
    id: folder.id,
    kind: folder.kind,
    ownerUserId: folder.ownerUserId ?? null,
    organizationId: folder.organizationId,
    tenantId: folder.tenantId,
  }
  if (
    !canViewFolder(folderRec, aclCtx) ||
    !resolveArtifactPermission({ folder: folderRec, artifactOwnerUserId: report.ownerUserId, ctx: aclCtx })
  ) {
    return NextResponse.json(
      { error: { code: 'REPORT_FOLDER_FORBIDDEN', message: 'You do not have access to this report' } },
      { status: 403 },
    )
  }

  const dataset = await loadDataset(report.datasetId, userFeatures, { em, access })
  if (!dataset) {
    return NextResponse.json(
      { error: { code: 'REPORT_DATASET_NOT_FOUND', message: `Dataset '${report.datasetId}' not found or not visible` } },
      { status: 404 },
    )
  }

  const definition = report.definitionJson as ReportDefinition
  const parameterDefs = (report.parametersJson as ParameterDef[] | undefined) ?? undefined

  const queryEngine = container.resolve('queryEngine') as QueryEngine
  try {
    const artifact = await runReportExport(
      queryEngine,
      {
        dataset,
        definition,
        userFeatures,
        userId: access.userId,
        tenantId: access.tenantId,
        organizationId,
        params,
        parameterDefs,
        aggregateDeps: { em, container },
      },
      format,
    )
    await markArtifactExecuted(em, 'report', report.id, access)
    const filename = reportExportFilename(report.name || `report_${report.id.slice(0, 8)}`, format)
    return new NextResponse(typeof artifact.body === 'string' ? artifact.body : new Uint8Array(artifact.body), {
      status: 200,
      headers: {
        'content-type': artifact.contentType,
        'content-disposition': `attachment; filename="${filename}"`,
        'cache-control': 'no-store',
        'x-om-report-total': String(artifact.total),
        'x-om-report-cap': String(artifact.cap),
        'x-om-report-truncated': artifact.truncated ? '1' : '0',
      },
    })
  } catch (err) {
    if (err instanceof FieldAclDeniedError) {
      return NextResponse.json(
        {
          error: {
            code: err.code,
            message: 'You cannot export this report because it references fields you may not see',
            fields: err.fields,
          },
        },
        { status: 403 },
      )
    }
    const userError = runErrorResponse(err)
    if (userError) return userError
    throw err
  }
}

export const openApi = {
  tag: reportsTag,
  summary: 'Export a report',
  methods: {
    POST: {
      summary: 'Export a report to CSV / XLSX / JSON / PDF',
      description:
        'Primary export route. Body `{ format: "csv" | "xlsx" | "json" | "pdf", params?, mode?: "auto" | "async", timeZone? }`. Small CSV / XLSX / JSON results (one page and ≤ 1 MB) return the file (200, `x-om-report-mode: sync`). Everything else — and every PDF — returns 202 `{ mode: "async", executionId, progressJobId }`: the `reports-export-build` worker reads flat lists with keyset pages, writes the file with a streaming writer (CSV with BOM, DEFLATE XLSX split into sheets above 1 048 575 rows, NDJSON for flat-list JSON), stores it in attachments and notifies `reports.export_ready`. Download with `GET /api/reports/executions/:id/download`.',
      tags: [reportsTag],
      responses: [
        { status: 200, description: 'Small export served synchronously (Content-Disposition: attachment)' },
        { status: 202, description: 'Background export accepted: `{ mode, format, executionId, progressJobId }`' },
      ],
      errors: [
        { status: 400, description: 'Invalid body, unsupported format or parameter error', schema: reportsErrorSchema },
        { status: 401, description: 'Auth required', schema: reportsErrorSchema },
        { status: 403, description: 'Field-ACL or folder ACL denied', schema: reportsErrorSchema },
        { status: 404, description: 'Report or dataset not found', schema: reportsErrorSchema },
      ],
    },
    GET: {
      summary: 'Run a report and return the result as a file (deprecated for large exports)',
      description:
        'Deprecated for large exports — use `POST` (background export with progress and a stored file). Resolves parameters, applies field-level ACL against the **running** user, runs the report in the request (flat lists up to `OM_REPORTS_INMEMORY_CAP` rows) and serializes the rows. Supports csv / xlsx / json / xml / markdown. CSV/JSON carry raw typed values plus a currency column for money columns; XLSX writes typed cells.',
      tags: [reportsTag],
      responses: [
        { status: 200, description: 'Serialized report (Content-Disposition: attachment)' },
      ],
      errors: [
        { status: 400, description: 'Missing report id or unsupported format', schema: reportsErrorSchema },
        { status: 401, description: 'Auth required', schema: reportsErrorSchema },
        { status: 403, description: 'Field-ACL or folder ACL denied', schema: reportsErrorSchema },
        { status: 404, description: 'Report or dataset not found', schema: reportsErrorSchema },
      ],
    },
  },
}
