import { NextResponse } from 'next/server'
import { resolveReportsRequestAccess } from '../../lib/access'
import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { deleteByIdAction } from '../../lib/crud-delete'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Report, ReportSchedule } from '../../data/entities'
import { isReportsAdmin } from '../../lib/folder-acl'
import { canRunReport } from '../../lib/report-access'
import type { ReportsAccess } from '../../lib/access'
import { reportsTag, reportsErrorSchema } from '../openapi'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { scheduleConditionMeasureNames } from '../../lib/alert-measure-labels'

const listQuerySchema = z
  .object({
    page: z.coerce.number().min(1).default(1),
    pageSize: z.coerce.number().min(1).max(100).default(50),
    id: z.string().uuid().optional(),
    reportId: z.string().uuid().optional(),
    enabledOnly: z.coerce.boolean().optional(),
  })
  .passthrough()

const routeMetadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.schedule'] },
  POST: { requireAuth: true, requireFeatures: ['reports.schedule', 'reports.export'] },
  PUT: { requireAuth: true, requireFeatures: ['reports.schedule', 'reports.export'] },
  DELETE: { requireAuth: true, requireFeatures: ['reports.schedule'] },
}

export const metadata = routeMetadata

const rawBodySchema = z.object({}).passthrough()
type CrudInput = Record<string, unknown>

const crud = makeCrudRoute<CrudInput, CrudInput, Record<string, unknown>>({
  metadata: routeMetadata,
  orm: {
    entity: ReportSchedule,
    idField: 'id',
    orgField: 'organizationId',
    tenantField: 'tenantId',
    softDeleteField: 'deletedAt',
  },
  indexer: { entityType: 'reports:schedule' },
  actions: {
    create: {
      commandId: 'reports.schedule.create',
      schema: rawBodySchema,
      mapInput: ({ parsed }) => parsed,
      response: ({ result }) => ({ id: String((result as { scheduleId: string }).scheduleId) }),
      status: 201,
    },
    update: {
      commandId: 'reports.schedule.update',
      schema: rawBodySchema,
      mapInput: ({ parsed }) => parsed,
      response: () => ({ ok: true }),
    },
    delete: deleteByIdAction('reports.schedule.delete'),
  },
})

export async function GET(req: Request) {
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { auth, access, container, em } = resolved
  const organizationId = access.organizationId

  const url = new URL(req.url)
  const parsed = listQuerySchema.safeParse({
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
    id: url.searchParams.get('id') ?? undefined,
    reportId: url.searchParams.get('reportId') ?? undefined,
    enabledOnly: url.searchParams.get('enabledOnly') ?? undefined,
  })
  if (!parsed.success) {
    return NextResponse.json(
      { items: [], total: 0, page: 1, pageSize: 50, totalPages: 1 },
      { status: 400 },
    )
  }


  const where: Record<string, unknown> = {
    tenantId: access.tenantId,
    organizationId,
    deletedAt: null,
  }
  if (parsed.data.id) where.id = parsed.data.id
  if (parsed.data.reportId) where.reportId = parsed.data.reportId
  if (parsed.data.enabledOnly) where.enabled = true

  const { pageSize, page } = parsed.data
  let all: ReportSchedule[]
  let total: number
  if (isReportsAdmin(access.userFeatures)) {
    all = await em.find(ReportSchedule, where, {
      orderBy: { createdAt: 'DESC' },
      limit: pageSize,
      offset: (page - 1) * pageSize,
    })
    total = await em.count(ReportSchedule, where)
  } else {
    const visible = await listVisibleOwnSchedules(em, where, access)
    total = visible.length
    all = visible.slice((page - 1) * pageSize, page * pageSize)
  }

  const { translate } = await resolveTranslations()
  const measureNames = await scheduleConditionMeasureNames(em, all, access, translate)
  const items = all.map((s) => ({
    id: s.id,
    reportId: s.reportId,
    name: s.name,
    cadence: s.cadence,
    timezone: s.timezone,
    recipients: s.recipientsJson ?? [],
    params: s.paramsJson ?? {},
    formats: s.formatsJson ?? ['csv'],
    runAs: s.runAs ?? 'recipient',
    condition: s.conditionJson ?? null,
    /** Display name of the condition's measure (author alias, else "aggregation · field"). */
    conditionMeasureLabel: measureNames.get(s.id) ?? null,
    enabled: s.enabled,
    lastRunAt: s.lastRunAt?.toISOString() ?? null,
    nextRunAt: s.nextRunAt?.toISOString() ?? null,
    failureCount: s.failureCount,
    createdAt: s.createdAt?.toISOString() ?? null,
    updatedAt: s.updatedAt?.toISOString() ?? null,
  }))

  return NextResponse.json({
    items,
    total,
    page: parsed.data.page,
    pageSize: parsed.data.pageSize,
    totalPages: Math.max(1, Math.ceil(total / parsed.data.pageSize)),
  })
}

const OWN_SCHEDULES_SCAN_LIMIT = 500

/**
 * Non-admin listing (F-A6): only schedules the caller owns (legacy rows
 * without an owner belong to the report owner) whose report the caller can
 * still view. Owner-scoped sets are small, so paging happens in memory.
 */
async function listVisibleOwnSchedules(
  em: EntityManager,
  where: Record<string, unknown>,
  access: ReportsAccess,
): Promise<ReportSchedule[]> {
  const scope = { tenantId: access.tenantId, organizationId: access.organizationId }
  const ownedReports = await em.find(
    Report,
    { ...scope, ownerUserId: access.userId, deletedAt: null } as Record<string, unknown>,
    { fields: ['id'] as never },
  )
  const ownedReportIds = ownedReports.map((report) => report.id)
  const ownerFilter: Record<string, unknown>[] = [{ ownerUserId: access.userId }]
  if (ownedReportIds.length) ownerFilter.push({ ownerUserId: null, reportId: { $in: ownedReportIds } })
  const candidates = await em.find(
    ReportSchedule,
    { ...where, $or: ownerFilter } as Record<string, unknown>,
    { orderBy: { createdAt: 'DESC' }, limit: OWN_SCHEDULES_SCAN_LIMIT },
  )
  const reportIds = Array.from(new Set(candidates.map((schedule) => schedule.reportId)))
  const reports = reportIds.length
    ? await em.find(Report, { ...scope, id: { $in: reportIds }, deletedAt: null } as Record<string, unknown>)
    : []
  const viewable = new Set<string>()
  for (const report of reports) {
    if (await canRunReport(em, report, access)) viewable.add(report.id)
  }
  return candidates.filter((schedule) => viewable.has(schedule.reportId))
}

export const POST = crud.POST
export const PUT = crud.PUT
export const DELETE = crud.DELETE

export const openApi = {
  tag: reportsTag,
  summary: 'Manage report schedules',
  methods: {
    GET: { summary: 'List schedules', description: 'Owner-scoped: callers see their own schedules whose report they can still view; reports.admin sees all schedules of the organization. Items with an alert condition carry `conditionMeasureLabel`, the display name of the watched measure.', tags: [reportsTag], query: listQuerySchema, responses: [{ status: 200, description: 'Schedules (paged)' }], errors: [{ status: 401, description: 'Authentication required', schema: reportsErrorSchema }] },
    POST: { summary: 'Create a schedule', tags: [reportsTag], responses: [{ status: 201, description: 'Schedule created' }] },
    PUT: { summary: 'Update a schedule', tags: [reportsTag], responses: [{ status: 200, description: 'Schedule updated' }] },
    DELETE: { summary: 'Delete a schedule', tags: [reportsTag], responses: [{ status: 200, description: 'Schedule deleted' }] },
  },
}
