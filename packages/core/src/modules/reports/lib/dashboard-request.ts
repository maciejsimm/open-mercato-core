import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import type { ReportDashboard } from '../data/entities'
import { dashboardLayoutSchema, type DashboardLayoutInput } from '../data/validators'
import { resolveAccessForUser, type ReportsAccess, type ReportsRequestAccess } from './access'
import { canViewDashboard, loadScopedDashboard, loadScopedEmbed } from './report-access'
import { embedBindingMissingResponse } from './run-errors'
import { embedVisibleToUser } from './embed-access'
import { findMissingBoundParams, readParameterDefs, type EmbedBindings } from './embed-spots'
import { parseDashboardFilters } from './dashboard-filters'
import { isUserBelowInOrgTree, loadRunAsCandidate, resolveTileIdentity, type ResolvedTileIdentity } from './dashboard-run-as'
import { resolveReportsCache } from './result-cache'
import type { TileRunContext } from './dashboard-tile-run'
import { reportTimeZone } from './report-timezone'

type Resolved = Extract<ReportsRequestAccess, { ok: true }>

export type DashboardRunRequest = {
  params?: Record<string, unknown>
  filters?: Record<string, unknown>
  viewAsUserId?: string
  embedId?: string
  tier?: 'interactive' | 'run'
  refresh?: boolean
  /** Report timezone for every tile (default UTC). */
  timeZone?: string
}

export type PreparedDashboardRun = {
  dashboard: ReportDashboard
  layout: DashboardLayoutInput
  identity: Extract<ResolvedTileIdentity, { ok: true }>
  context: TileRunContext
}

/**
 * Shared prologue of the dashboard run endpoints: load the dashboard in scope,
 * check the viewer's folder ACL (run-as never changes who may open it), parse
 * the layout and filters, resolve the running identity (viewer, run-as user
 * or view-as user, evaluated live) and build the tile run context.
 */
export async function prepareDashboardRun(
  resolved: Resolved,
  dashboardId: string,
  body: DashboardRunRequest,
  signal?: AbortSignal,
): Promise<PreparedDashboardRun | Response> {
  const { access, container, em } = resolved
  const dashboard = await loadScopedDashboard(em, dashboardId, access)
  if (!dashboard) {
    return NextResponse.json({ error: { code: 'DASHBOARD_NOT_FOUND', message: 'Dashboard not found' } }, { status: 404 })
  }
  if (!(await canViewDashboard(em, dashboard, access))) {
    return NextResponse.json({ error: { code: 'REPORT_FOLDER_FORBIDDEN', message: 'You do not have access to this dashboard' } }, { status: 403 })
  }
  const parsedLayout = dashboardLayoutSchema.safeParse(dashboard.layoutJson ?? { tiles: [] })
  if (!parsedLayout.success) {
    return NextResponse.json({ error: { code: 'DASHBOARD_LAYOUT_INVALID', message: 'Stored dashboard layout failed validation' } }, { status: 500 })
  }
  const dashboardParams = body.params ?? {}
  if (body.embedId) {
    const embed = await loadScopedEmbed(em, body.embedId, { type: 'dashboard', id: dashboard.id }, access)
    if (!embed || !embedVisibleToUser(embed, access.userFeatures)) {
      return NextResponse.json({ error: { code: 'REPORT_EMBED_NOT_FOUND', message: 'Embed not found' } }, { status: 404 })
    }
    const missing = findMissingBoundParams(embed.paramBindingsJson as EmbedBindings, dashboardParams)
    if (missing.length) return embedBindingMissingResponse(missing)
  }

  const identityOrError = await resolveDashboardIdentity(container, em, dashboard, access, body.viewAsUserId ?? null)
  if (identityOrError instanceof Response) return identityOrError
  const { identity, runAccess } = identityOrError

  const cacheService = resolveReportsCache(container)
  return {
    dashboard,
    layout: parsedLayout.data,
    identity,
    context: {
      em,
      container,
      queryEngine: container.resolve('queryEngine') as QueryEngine,
      cacheService,
      now: new Date(),
      dashboardId: dashboard.id,
      runAccess,
      viewerAccess: access,
      dashboardParams,
      dashboardParameterDefs: readParameterDefs(dashboard.parametersJson),
      filterConfig: parseDashboardFilters(dashboard.filtersJson),
      filterValues: body.filters,
      tier: body.tier ?? 'run',
      refresh: body.refresh === true,
      signal,
      timezone: reportTimeZone(body.timeZone),
    },
  }
}

async function resolveDashboardIdentity(
  container: Resolved['container'],
  em: EntityManager,
  dashboard: ReportDashboard,
  viewer: ReportsAccess,
  viewAsUserId: string | null,
): Promise<{ identity: Extract<ResolvedTileIdentity, { ok: true }>; runAccess: ReportsAccess } | Response> {
  const scope = { tenantId: viewer.tenantId, organizationId: viewer.organizationId }
  const viewAsAllowed =
    viewAsUserId && viewAsUserId !== viewer.userId && dashboard.allowViewAs
      ? await isUserBelowInOrgTree(em, viewer.userId, viewAsUserId, scope)
      : false
  const identity = resolveTileIdentity({
    dashboard: { runAsMode: dashboard.runAsMode, runAsUserId: dashboard.runAsUserId ?? null, allowViewAs: dashboard.allowViewAs },
    viewer,
    viewAsUserId,
    viewAsAllowed,
  })
  if (!identity.ok) {
    const status = identity.code === 'view_as_forbidden' ? 403 : 409
    return NextResponse.json({ error: { code: identity.code, message: identity.code === 'view_as_forbidden' ? 'You cannot view this dashboard as that user' : 'The dashboard run-as user is not set' } }, { status })
  }
  if (identity.userId === viewer.userId) return { identity, runAccess: viewer }
  // The running user is evaluated live: deleted or moved users stop the dashboard instead of widening access.
  const candidate = await loadRunAsCandidate(em, identity.userId, scope, { includeDescendantOrganizations: identity.kind === 'view_as' })
  if (!candidate) {
    return NextResponse.json({ error: { code: 'run_as_user_invalid', message: 'The user this dashboard runs as is no longer available' } }, { status: 409 })
  }
  const runAccess = await resolveAccessForUser(container, em, identity.userId, scope)
  return { identity, runAccess }
}
