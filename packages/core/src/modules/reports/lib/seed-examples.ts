import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { SortDir } from '@open-mercato/shared/lib/query/types'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { E } from '#generated/entities.ids.generated'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Report, ReportDashboard, ReportFolder } from '../data/entities'
import type { DashboardLayoutInput } from '../data/validators'
import { listAllDatasets, isDatasetVisible } from './datasets-registry'
import { resolveAccessForUser } from './access'

const logger = createLogger('reports').child({ component: 'seed-examples' })

export type SeedTranslate = (key: string, fallback: string) => string

export type SeedScope = { tenantId: string; organizationId: string }

export type ExampleReportKey = 'openPipeline' | 'pipelineFunnel' | 'weeklyOrders' | 'topCustomers'

export type ExampleReport = {
  key: ExampleReportKey
  datasetId: string
  name: string
  description: string
  definition: ReportDefinition
  /** Dashboard tile mode: `inline` renders the table, or the chart of a chart report. */
  tileMode: 'inline'
}

/** Deal statuses of the default `deal_status` dictionary that mean "still in the pipeline". */
export const OPEN_DEAL_STATUSES = ['open', 'in_progress'] as const

/** Report tiles of the seeded dashboard: 6 × 4 cells, two per row of the 12-column grid. */
export const EXAMPLE_TILE_SIZE = { w: 6, h: 4 } as const

const OWNER_FEATURES = ['reports.admin']
const OWNER_CANDIDATES_PAGE_SIZE = 50

/**
 * The four starter reports (spec `2026-12-11-reports-review-feedback-round-2.md`, #16).
 * Names, descriptions and measure aliases (the column headers) are written in
 * the tenant locale, like other seeded demo content.
 */
export function buildExampleReports(translate: SeedTranslate): ExampleReport[] {
  const tr = (key: string, fallback: string) => translate(`reports.examples.${key}`, fallback)
  const deals = tr('measures.deals', 'Deals')
  const totalValue = tr('measures.totalValue', 'Total value')
  const weightedValue = tr('measures.weightedValue', 'Weighted value')
  const orders = tr('measures.orders', 'Orders')
  const netRevenue = tr('measures.netRevenue', 'Net revenue')
  const openDeals = { kind: 'literal' as const, field: 'status', op: 'in' as const, value: [...OPEN_DEAL_STATUSES] }

  return [
    {
      key: 'openPipeline',
      datasetId: 'customers.deals',
      name: tr('openPipeline.name', 'Open sales pipeline'),
      description: tr('openPipeline.description', 'Open deals by pipeline stage: deal count, total value and value weighted by probability.'),
      tileMode: 'inline',
      definition: {
        type: 'grouped',
        fields: [],
        groupBy: ['pipeline_stage'],
        formulas: [{ alias: 'weighted_value', label: weightedValue, kind: 'money', expr: 'value_amount * probability / 100' }],
        measures: [
          { field: 'id', aggregation: 'count', alias: deals },
          { field: 'value_amount', aggregation: 'sum', alias: totalValue },
          { field: 'weighted_value', aggregation: 'sum', alias: weightedValue },
        ],
        filters: [openDeals],
        sort: [],
      },
    },
    {
      key: 'pipelineFunnel',
      datasetId: 'customers.deals',
      name: tr('pipelineFunnel.name', 'Sales pipeline funnel'),
      description: tr('pipelineFunnel.description', 'Value of open deals at each pipeline stage, in pipeline order.'),
      tileMode: 'inline',
      definition: {
        type: 'chart',
        groupBy: ['pipeline_stage'],
        measures: [{ field: 'value_amount', aggregation: 'sum', alias: totalValue }],
        filters: [openDeals],
        chart: { type: 'funnel', xField: 'pipeline_stage', yFields: [totalValue] },
      },
    },
    {
      key: 'weeklyOrders',
      datasetId: 'sales.orders',
      name: tr('weeklyOrders.name', 'Weekly orders by status'),
      description: tr('weeklyOrders.description', 'Orders placed in the last 12 weeks, per week, stacked by status.'),
      tileMode: 'inline',
      definition: {
        type: 'chart',
        groupBy: ['placed_at', 'status'],
        granularity: { placed_at: 'week' },
        measures: [{ field: 'id', aggregation: 'count', alias: orders }],
        filters: [{ kind: 'relative_date', field: 'placed_at', op: 'within', anchor: 'start_of_week', offset: -11, unit: 'week' }],
        chart: { type: 'bar', xField: 'placed_at', yFields: [orders], seriesField: 'status', stacked: true },
      },
    },
    {
      key: 'topCustomers',
      datasetId: 'sales.orders',
      name: tr('topCustomers.name', 'Top customers'),
      description: tr('topCustomers.description', 'The ten customers with the highest net order total.'),
      tileMode: 'inline',
      definition: {
        type: 'grouped',
        fields: [],
        groupBy: ['customer_entity_id'],
        measures: [{ field: 'grand_total_net_amount', aggregation: 'sum', alias: netRevenue }],
        filters: [{ kind: 'literal', field: 'customer_entity_id', op: 'is_not_null', value: null }],
        sort: [{ field: netRevenue, dir: 'desc' }],
        limit: 10,
      },
    },
  ]
}

/** 2 × 2 grid of report tiles, in the order the reports were created. */
export function buildExampleDashboardLayout(tiles: ReadonlyArray<{ reportId: string; mode: ExampleReport['tileMode'] }>): DashboardLayoutInput {
  return {
    grid: { cols: 12, rowHeight: 80, gap: 8 },
    tiles: tiles.map((tile, index) => ({
      id: `tile_${index + 1}`,
      kind: 'report',
      reportId: tile.reportId,
      x: (index % 2) * EXAMPLE_TILE_SIZE.w,
      y: Math.floor(index / 2) * EXAMPLE_TILE_SIZE.h,
      w: EXAMPLE_TILE_SIZE.w,
      h: EXAMPLE_TILE_SIZE.h,
      mode: tile.mode,
    })),
  }
}

/** Re-run guard: any report or dashboard in the organization means content exists. */
export async function hasReportsContent(em: EntityManager, scope: SeedScope): Promise<boolean> {
  const where = { tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null } as Record<string, unknown>
  const [reports, dashboards] = await Promise.all([em.count(Report, where), em.count(ReportDashboard, where)])
  return reports > 0 || dashboards > 0
}

/**
 * Owner of the seeded content: the organization's earliest user whose live
 * ACL grants `reports.admin` (the admin role, or a super admin through the
 * immutable `isSuperAdmin` flag). Read through the QueryEngine and the auth
 * module's `rbacService`; role names are never compared.
 */
export async function resolveSeedOwner(container: AwilixContainer, scope: SeedScope): Promise<string | null> {
  const queryEngine = container.resolve<QueryEngine>('queryEngine')
  const rbac = container.resolve<RbacService>('rbacService')
  const result = await queryEngine.query<Record<string, unknown>>(E.auth.user, {
    fields: ['id', 'created_at'],
    sort: [{ field: 'created_at', dir: SortDir.Asc }, { field: 'id', dir: SortDir.Asc }],
    page: { page: 1, pageSize: OWNER_CANDIDATES_PAGE_SIZE },
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  })
  for (const item of result.items) {
    const userId = item.id
    if (typeof userId !== 'string' || !userId) continue
    if (await rbac.userHasAllFeatures(userId, OWNER_FEATURES, scope)) return userId
  }
  return null
}

function buildSeedCommandContext(container: AwilixContainer, scope: SeedScope, ownerUserId: string): CommandRuntimeContext {
  return {
    container,
    auth: { sub: ownerUserId, userId: ownerUserId, tenantId: scope.tenantId, orgId: scope.organizationId },
    organizationScope: null,
    selectedOrganizationId: scope.organizationId,
    organizationIds: [scope.organizationId],
    systemActor: true,
  }
}

async function findPublicRoot(em: EntityManager, scope: SeedScope): Promise<ReportFolder | null> {
  return em.findOne(ReportFolder, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    parentFolderId: null,
    kind: 'public',
    deletedAt: null,
  } as Record<string, unknown>)
}

export type SeedExamplesResult =
  | { status: 'skipped'; reason: 'content_exists' | 'no_datasets' | 'no_owner' | 'no_public_root' }
  | { status: 'seeded'; folderId: string; reportIds: Partial<Record<ExampleReportKey, string>>; dashboardId: string | null }

export type SeedExamplesInput = SeedScope & {
  em: EntityManager
  container: AwilixContainer
  translate: SeedTranslate
}

/**
 * Starter content for `mercato init` (skipped with `--no-examples`): a public
 * "Examples" folder with the four example reports whose datasets are
 * registered, and a "Company Dashboard" showing them. Everything is written
 * through the same commands as the UI, as the owner resolved above.
 */
export async function seedReportExamples(input: SeedExamplesInput): Promise<SeedExamplesResult> {
  const scope: SeedScope = { tenantId: input.tenantId, organizationId: input.organizationId }
  if (await hasReportsContent(input.em, scope)) {
    logger.info('Reports examples skipped: the organization already has reports or dashboards', scope)
    return { status: 'skipped', reason: 'content_exists' }
  }

  const datasets = new Map((await listAllDatasets()).map((dataset) => [dataset.id, dataset]))
  const candidates = buildExampleReports(input.translate).filter((example) => datasets.has(example.datasetId))
  if (!candidates.length) {
    logger.info('Reports examples skipped: none of their datasets is registered', scope)
    return { status: 'skipped', reason: 'no_datasets' }
  }

  const ownerUserId = await resolveSeedOwner(input.container, scope)
  if (!ownerUserId) {
    logger.info('Reports examples skipped: no admin or super admin user in the organization', scope)
    return { status: 'skipped', reason: 'no_owner' }
  }

  const root = await findPublicRoot(input.em, scope)
  if (!root) {
    logger.info('Reports examples skipped: the public root folder is missing', scope)
    return { status: 'skipped', reason: 'no_public_root' }
  }

  const access = await resolveAccessForUser(input.container, input.em, ownerUserId, scope)
  const visible = candidates.filter((example) => {
    const dataset = datasets.get(example.datasetId)
    const ok = Boolean(dataset && isDatasetVisible(dataset, access.userFeatures))
    if (!ok) logger.info('Reports example skipped: the owner cannot see its dataset', { ...scope, report: example.key, datasetId: example.datasetId })
    return ok
  })
  if (!visible.length) return { status: 'skipped', reason: 'no_datasets' }

  const commandBus = input.container.resolve<CommandBus>('commandBus')
  const ctx = buildSeedCommandContext(input.container, scope, ownerUserId)
  const { result: folder } = await commandBus.execute<Record<string, unknown>, { folderId: string }>('reports.folder.create', {
    input: { parentFolderId: root.id, kind: 'public', name: input.translate('reports.examples.folder', 'Examples') },
    ctx,
  })

  const reportIds: Partial<Record<ExampleReportKey, string>> = {}
  const tiles: Array<{ reportId: string; mode: ExampleReport['tileMode'] }> = []
  for (const example of visible) {
    try {
      const { result } = await commandBus.execute<Record<string, unknown>, { reportId: string }>('reports.report.create', {
        input: {
          folderId: folder.folderId,
          name: example.name,
          description: example.description,
          type: example.definition.type,
          datasetId: example.datasetId,
          definition: example.definition,
        },
        ctx,
      })
      reportIds[example.key] = result.reportId
      tiles.push({ reportId: result.reportId, mode: example.tileMode })
    } catch (error) {
      logger.warn('Reports example could not be created', { ...scope, report: example.key, err: error })
      getTelemetryRuntime()?.reportError(error, { module: 'reports', code: 'reports.seed_example_failed' })
    }
  }

  let dashboardId: string | null = null
  if (tiles.length) {
    const { result } = await commandBus.execute<Record<string, unknown>, { dashboardId: string }>('reports.dashboard.create', {
      input: {
        folderId: folder.folderId,
        name: input.translate('reports.examples.dashboard.name', 'Company Dashboard'),
        description: input.translate('reports.examples.dashboard.description', 'Sales pipeline and order activity at a glance.'),
        layout: buildExampleDashboardLayout(tiles),
      },
      ctx,
    })
    dashboardId = result.dashboardId
  }
  logger.info('Reports examples seeded', { ...scope, reports: Object.keys(reportIds).length, dashboard: Boolean(dashboardId) })
  return { status: 'seeded', folderId: folder.folderId, reportIds, dashboardId }
}
