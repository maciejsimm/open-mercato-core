import { NextResponse } from 'next/server'
import { z } from 'zod'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ReportExecution } from '../../../data/entities'
import { resolveReportsRequestAccess } from '../../../lib/access'
import { isReportsAdmin } from '../../../lib/folder-acl'
import { reportsTag, reportsErrorSchema } from '../../openapi'

export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['reports.view'] },
}

const executionStatusSchema = z.object({
  id: z.string().uuid(),
  reportId: z.string().uuid(),
  status: z.enum(['running', 'completed', 'failed', 'cancelled']),
  rowCount: z.number().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  error: z.string().nullable(),
  rows: z.array(z.record(z.string(), z.unknown())).optional(),
})

/** Status of an async execution. Visible to its requester (or reports.admin). */
export async function GET(req: Request, ctx: { params?: { id?: string } }) {
  const executionId = ctx.params?.id
  if (!executionId || !z.string().uuid().safeParse(executionId).success) {
    return NextResponse.json({ error: { code: 'BAD_REQUEST', message: 'execution id is required' } }, { status: 400 })
  }
  const resolved = await resolveReportsRequestAccess(req)
  if (!resolved.ok) return resolved.response
  const { access, em } = resolved
  const execution = await findOneWithDecryption(
    em,
    ReportExecution,
    { id: executionId, tenantId: access.tenantId, organizationId: access.organizationId } as Record<string, unknown>,
    {},
    { tenantId: access.tenantId, organizationId: access.organizationId },
  )
  if (!execution || (execution.requestedByUserId !== access.userId && !isReportsAdmin(access.userFeatures))) {
    return NextResponse.json({ error: { code: 'REPORT_EXECUTION_NOT_FOUND', message: 'Execution not found' } }, { status: 404 })
  }
  const includeRows = new URL(req.url).searchParams.get('include') === 'rows'
  const rows =
    includeRows && execution.status === 'completed' && Array.isArray(execution.resultJson)
      ? execution.resultJson
      : undefined
  return NextResponse.json({
    ...(rows ? { rows } : {}),
    id: execution.id,
    reportId: execution.reportId,
    status: execution.status,
    rowCount: execution.rowCount ?? null,
    startedAt: execution.startedAt?.toISOString() ?? null,
    completedAt: execution.completedAt?.toISOString() ?? null,
    error: execution.errorText ?? null,
  })
}

export const openApi = {
  tag: reportsTag,
  summary: 'Async report execution status',
  methods: {
    GET: {
      summary: 'Get an async execution status',
      tags: [reportsTag],
      responses: [{ status: 200, description: 'Execution status', schema: executionStatusSchema }],
      errors: [
        { status: 400, description: 'Invalid execution id', schema: reportsErrorSchema },
        { status: 404, description: 'Execution not found or not owned by the caller', schema: reportsErrorSchema },
      ],
    },
  },
}
