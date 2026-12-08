import { NextResponse } from 'next/server'
import { z } from 'zod'
import { detectLocale } from '@open-mercato/shared/lib/i18n/server'
import { resolveReportsRequestAccess } from '../../../../lib/access'
import { dispatchExport } from '../../../../lib/export-dispatch'
import { canViewDashboard, loadScopedDashboard, markArtifactExecuted } from '../../../../lib/report-access'
import { dashboardFilterValuesSchema } from '../../../../data/validators'
import { reportsTag, reportsErrorSchema } from '../../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['reports.view', 'reports.export'] },
}

const bodySchema = z.object({
  format: z.literal('pdf'),
  params: z.record(z.string(), z.unknown()).optional(),
  /** Filter-bar selection as on screen; unset filters use their defaults. */
  filters: dashboardFilterValuesSchema.optional(),
  timeZone: z.string().trim().max(64).optional(),
})

function validTimeZone(value: string | undefined): string {
  if (!value) return 'UTC'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return value
  } catch {
    return 'UTC'
  }
}

/**
 * Export a dashboard to PDF in the background: every tile runs as the
 * requester in the `async` tier (4 at a time), tiles are laid out on a
 * print grid following the stored 12-column layout. 202 with the
 * execution and progress job; the file arrives via `reports.export_ready`.
 */
export async function POST(req: Request, ctx: { params?: { id?: string } }) {
  const dashboardId = ctx.params?.id
  if (!dashboardId || !z.string().uuid().safeParse(dashboardId).success) {
    return NextResponse.json({ error: { code: 'DASHBOARD_NOT_FOUND', message: 'Dashboard not found' } }, { status: 404 })
  }
  let raw: unknown = {}
  try {
    raw = await req.json()
  } catch {
    raw = {}
  }
  const parsed = bodySchema.safeParse(raw ?? {})
  if (!parsed.success) {
    return NextResponse.json(
      { error: { code: 'REPORT_EXPORT_FORMAT_UNSUPPORTED', message: "Dashboards export to 'pdf' only" } },
      { status: 400 },
    )
  }
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, container, em } = resolved
  const dashboard = await loadScopedDashboard(em, dashboardId, access)
  if (!dashboard) {
    return NextResponse.json({ error: { code: 'DASHBOARD_NOT_FOUND', message: 'Dashboard not found' } }, { status: 404 })
  }
  if (!(await canViewDashboard(em, dashboard, access))) {
    return NextResponse.json(
      { error: { code: 'REPORT_FOLDER_FORBIDDEN', message: 'You do not have access to this dashboard' } },
      { status: 403 },
    )
  }
  const dispatched = await dispatchExport({
    em,
    access,
    target: { kind: 'dashboard', id: dashboard.id, name: dashboard.name },
    format: 'pdf',
    params: parsed.data.params ?? {},
    filters: parsed.data.filters,
    locale: await detectLocale(),
    timeZone: validTimeZone(parsed.data.timeZone),
    container,
  })
  await markArtifactExecuted(em, 'dashboard', dashboard.id, access)
  return NextResponse.json({ mode: 'async', format: 'pdf', ...dispatched }, { status: 202 })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Export a dashboard to PDF',
  methods: {
    POST: {
      summary: 'Export a dashboard to PDF in the background',
      description:
        'Body `{ format: "pdf", params?, filters?, timeZone? }`. `filters` is the filter-bar selection keyed by filter id (as the tile run takes it); filters left out use their defaults, so the PDF matches the screen, and the PDF lists the applied filters under its title. Runs every tile as the requester (live folder + field ACL, 4 tiles at a time in the `async` tier), prints them on a grid following the stored 12-column layout with charts as static SVG, stores the PDF in attachments and notifies `reports.export_ready`. Returns 202 `{ mode, format, executionId, progressJobId }`; download with `GET /api/reports/executions/:id/download`.',
      tags: [reportsTag],
      requestBody: { contentType: 'application/json', schema: bodySchema },
      responses: [{ status: 202, description: 'Export accepted' }],
      errors: [
        { status: 400, description: 'Unsupported format', schema: reportsErrorSchema },
        { status: 401, description: 'Auth required', schema: reportsErrorSchema },
        { status: 403, description: 'Folder ACL denied', schema: reportsErrorSchema },
        { status: 404, description: 'Dashboard not found', schema: reportsErrorSchema },
      ],
    },
  },
}
