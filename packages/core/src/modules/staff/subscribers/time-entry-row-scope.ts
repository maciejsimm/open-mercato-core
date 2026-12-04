import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import type { SyncQueryEventPayload, SyncQueryEventResult } from '@open-mercato/shared/lib/query/sync-query-event-types'
import { resolveListProjectAccess } from '../lib/time-tracking/listProjectAccess'
import { buildTimeEntryRowScopeFilters, mergeTimeEntryRowScope } from '../lib/timesheets/timeEntryRowScope'

/**
 * Row-level RBAC of time entries for every query-engine read that carries a user
 * (`QueryOptions.extensions`), i.e. reports (run, preview, export, drill, tiles,
 * embeds, snapshots, schedules) over `staff.time_entries`. Applies the same rule
 * as the time-entries list route: a caller without `staff.timesheets.projects.manage`
 * sees entries of the projects they belong to plus their own project-less entries.
 * Fails closed: no user, or an access lookup that cannot resolve, yields no rows.
 */
export const metadata = {
  event: 'staff.staff_time_entry.querying',
  sync: true,
  id: 'staff:time-entry-row-scope',
  priority: 10,
}

type ResolverContext = { resolve: <T = unknown>(name: string) => T }

export default async function handle(
  payload: SyncQueryEventPayload,
  ctx: ResolverContext,
): Promise<SyncQueryEventResult | void> {
  const tenantId = payload.tenantId || null
  const organizationId = payload.organizationId ?? payload.query.organizationId ?? null
  const userId = payload.userId ?? null
  const access = userId && tenantId && organizationId
    ? await resolveListProjectAccess({
        container: { resolve: (name: string) => ctx.resolve(name) },
        auth: { sub: userId, tenantId, orgId: organizationId },
        selectedOrganizationId: organizationId,
      } as unknown as Pick<CrudCtx, 'container' | 'auth' | 'selectedOrganizationId' | 'request'>)
    : { canManageAll: false, projectIds: [], staffMemberId: null }
  const scope = buildTimeEntryRowScopeFilters(access)
  if (!scope) return
  const filters = mergeTimeEntryRowScope(payload.query.filters, scope)
  if (!filters) return { ok: false, status: 422, message: 'Time entry queries cannot combine OR groups with the row scope' }
  return { modifiedQuery: { filters } }
}
