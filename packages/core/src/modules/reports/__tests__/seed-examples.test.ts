import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { Dataset, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'

jest.mock('../lib/access', () => ({
  resolveAccessForUser: jest.fn(async (_container: unknown, _em: unknown, userId: string, scope: { tenantId: string; organizationId: string }) => ({
    userId,
    ...scope,
    userFeatures: new Set(['*']),
    roleIds: new Set<string>(),
  })),
}))

import { __setDatasetSource } from '../lib/datasets-registry'
import { buildExampleReports, OPEN_DEAL_STATUSES, seedReportExamples, type SeedExamplesInput } from '../lib/seed-examples'
import { dashboardCreateSchema, folderCreateSchema, reportCreateSchema } from '../data/validators'
import { assertDefinitionSavable } from '../commands/shared'
import { Report, ReportDashboard } from '../data/entities'
import { datasets as customerDatasets } from '../../customers/reports'
import { datasets as salesDatasets } from '../../sales/reports'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ROOT = '33333333-3333-4333-8333-333333333333'
const ADMIN = '44444444-4444-4444-8444-444444444444'
const EMPLOYEE = '55555555-5555-4555-8555-555555555555'

const allDatasets: Dataset[] = [...customerDatasets, ...salesDatasets] as Dataset[]

function useDatasets(list: readonly Dataset[]) {
  const byId = new Map(list.map((dataset) => [dataset.id, dataset]))
  __setDatasetSource({ list: () => [...list], get: (id) => byId.get(id), ids: () => Array.from(byId.keys()) })
}

const translate = (key: string, fallback: string) => fallback

type Call = { id: string; input: Record<string, unknown>; ctx: Record<string, unknown> }

function harness(options: { users?: string[]; admins?: string[]; existing?: { reports?: number; dashboards?: number }; root?: boolean } = {}) {
  const state = { reports: options.existing?.reports ?? 0, dashboards: options.existing?.dashboards ?? 0, ids: 0 }
  const calls: Call[] = []
  const nextId = () => `00000000-0000-4000-8000-${String(++state.ids).padStart(12, '0')}`
  const em = {
    count: jest.fn(async (entity: unknown) => (entity === Report ? state.reports : entity === ReportDashboard ? state.dashboards : 0)),
    findOne: jest.fn(async () => (options.root === false ? null : { id: ROOT, kind: 'public', parentFolderId: null })),
  }
  const commandBus = {
    execute: jest.fn(async (id: string, { input, ctx }: { input: Record<string, unknown>; ctx: Record<string, unknown> }) => {
      calls.push({ id, input, ctx })
      if (id === 'reports.folder.create') return { result: { folderId: nextId() }, logEntry: null }
      if (id === 'reports.report.create') {
        state.reports += 1
        return { result: { reportId: nextId() }, logEntry: null }
      }
      if (id === 'reports.dashboard.create') {
        state.dashboards += 1
        return { result: { dashboardId: nextId() }, logEntry: null }
      }
      throw new Error(`[internal] unexpected command ${id}`)
    }),
  }
  const users = options.users ?? [EMPLOYEE, ADMIN]
  const admins = new Set(options.admins ?? [ADMIN])
  const queryEngine = { query: jest.fn(async () => ({ items: users.map((id) => ({ id })), total: users.length, page: 1, pageSize: 50 })) }
  const rbacService = { userHasAllFeatures: jest.fn(async (userId: string, required: string[]) => admins.has(userId) && required.includes('reports.admin')) }
  const services: Record<string, unknown> = { commandBus, queryEngine, rbacService, em }
  const container = { resolve: (name: string) => services[name] } as unknown as AwilixContainer
  const input: SeedExamplesInput = { em: em as unknown as EntityManager, container, tenantId: TENANT, organizationId: ORG, translate }
  return { input, calls, em, queryEngine, rbacService, commandBus }
}

describe('reports seedExamples', () => {
  beforeEach(() => useDatasets(allDatasets))
  afterAll(() => __setDatasetSource(null))

  it('creates the Examples folder, four reports and the Company Dashboard as the first admin', async () => {
    const { input, calls, queryEngine } = harness()
    const result = await seedReportExamples(input)

    expect(result.status).toBe('seeded')
    expect(calls.map((call) => call.id)).toEqual([
      'reports.folder.create',
      'reports.report.create',
      'reports.report.create',
      'reports.report.create',
      'reports.report.create',
      'reports.dashboard.create',
    ])
    for (const call of calls) {
      expect(call.ctx).toMatchObject({ systemActor: true, selectedOrganizationId: ORG, auth: { sub: ADMIN, tenantId: TENANT, orgId: ORG } })
    }
    expect(queryEngine.query).toHaveBeenCalledWith('auth:user', expect.objectContaining({ tenantId: TENANT, organizationId: ORG }))

    const folder = folderCreateSchema.parse(calls[0].input)
    expect(folder).toMatchObject({ parentFolderId: ROOT, kind: 'public', name: 'Examples' })

    const reports = calls.filter((call) => call.id === 'reports.report.create').map((call) => reportCreateSchema.parse(call.input))
    expect(reports.map((report) => [report.name, report.type, report.datasetId])).toEqual([
      ['Open sales pipeline', 'grouped', 'customers.deals'],
      ['Sales pipeline funnel', 'chart', 'customers.deals'],
      ['Weekly orders by status', 'chart', 'sales.orders'],
      ['Top customers', 'grouped', 'sales.orders'],
    ])
    for (const report of reports) {
      await expect(assertDefinitionSavable(report.datasetId, report.definition as ReportDefinition, new Set(['*']))).resolves.toBeUndefined()
    }

    const dashboard = dashboardCreateSchema.parse(calls[5].input)
    expect(dashboard.name).toBe('Company Dashboard')
    const reportIds = result.status === 'seeded' ? Object.values(result.reportIds) : []
    expect(dashboard.layout.tiles.map((tile) => [tile.kind, tile.reportId, tile.x, tile.y, tile.w, tile.h, tile.mode])).toEqual([
      ['report', reportIds[0], 0, 0, 6, 4, 'inline'],
      ['report', reportIds[1], 6, 0, 6, 4, 'inline'],
      ['report', reportIds[2], 0, 4, 6, 4, 'inline'],
      ['report', reportIds[3], 6, 4, 6, 4, 'inline'],
    ])
  })

  it('writes definitions with the planned shape', () => {
    const [pipeline, funnel, weekly, top] = buildExampleReports(translate).map((example) => example.definition)
    expect(pipeline).toMatchObject({
      type: 'grouped',
      groupBy: ['pipeline_stage'],
      sort: [],
      filters: [{ kind: 'literal', field: 'status', op: 'in', value: [...OPEN_DEAL_STATUSES] }],
      formulas: [{ alias: 'weighted_value', kind: 'money', expr: 'value_amount * probability / 100' }],
      measures: [
        { field: 'id', aggregation: 'count' },
        { field: 'value_amount', aggregation: 'sum' },
        { field: 'weighted_value', aggregation: 'sum', alias: 'Weighted value' },
      ],
    })
    expect(funnel).toMatchObject({ type: 'chart', chart: { type: 'funnel', xField: 'pipeline_stage', yFields: ['Total value'] } })
    expect(weekly).toMatchObject({
      type: 'chart',
      granularity: { placed_at: 'week' },
      filters: [{ kind: 'relative_date', field: 'placed_at', op: 'within', anchor: 'start_of_week', offset: -11, unit: 'week' }],
      chart: { type: 'bar', xField: 'placed_at', seriesField: 'status', stacked: true, yFields: ['Orders'] },
    })
    expect(top).toMatchObject({ type: 'grouped', groupBy: ['customer_entity_id'], sort: [{ field: 'Net revenue', dir: 'desc' }], limit: 10 })
  })

  it('uses the tenant-locale translations for names and column headers', async () => {
    const { input, calls } = harness()
    input.translate = (key, fallback) => (key.startsWith('reports.examples.') ? `pl:${key.slice('reports.examples.'.length)}` : fallback)
    await seedReportExamples(input)
    const pipeline = reportCreateSchema.parse(calls[1].input)
    expect(pipeline.name).toBe('pl:openPipeline.name')
    expect(calls[0].input.name).toBe('pl:folder')
    expect((pipeline.definition as { measures: Array<{ alias?: string }> }).measures.map((measure) => measure.alias)).toEqual([
      'pl:measures.deals',
      'pl:measures.totalValue',
      'pl:measures.weightedValue',
    ])
    await expect(assertDefinitionSavable(pipeline.datasetId, pipeline.definition as ReportDefinition, new Set(['*']))).resolves.toBeUndefined()
  })

  it('skips everything when the organization already has reports', async () => {
    const { input, calls, queryEngine } = harness({ existing: { reports: 1 } })
    await expect(seedReportExamples(input)).resolves.toEqual({ status: 'skipped', reason: 'content_exists' })
    expect(calls).toEqual([])
    expect(queryEngine.query).not.toHaveBeenCalled()
  })

  it('skips everything when the organization already has a dashboard', async () => {
    const { input, calls } = harness({ existing: { dashboards: 1 } })
    await expect(seedReportExamples(input)).resolves.toEqual({ status: 'skipped', reason: 'content_exists' })
    expect(calls).toEqual([])
  })

  it('is idempotent: a second call creates nothing', async () => {
    const { input, calls } = harness()
    await seedReportExamples(input)
    const created = calls.length
    await expect(seedReportExamples(input)).resolves.toEqual({ status: 'skipped', reason: 'content_exists' })
    expect(calls).toHaveLength(created)
  })

  it('creates only the reports whose dataset is registered', async () => {
    useDatasets(customerDatasets as Dataset[])
    const { input, calls } = harness()
    const result = await seedReportExamples(input)
    expect(result.status === 'seeded' ? Object.keys(result.reportIds) : []).toEqual(['openPipeline', 'pipelineFunnel'])
    const dashboard = dashboardCreateSchema.parse(calls.find((call) => call.id === 'reports.dashboard.create')!.input)
    expect(dashboard.layout.tiles.map((tile) => [tile.x, tile.y])).toEqual([[0, 0], [6, 0]])
  })

  it('skips when no example dataset is registered', async () => {
    useDatasets([])
    const { input, calls } = harness()
    await expect(seedReportExamples(input)).resolves.toEqual({ status: 'skipped', reason: 'no_datasets' })
    expect(calls).toEqual([])
  })

  it('skips without an admin or super admin owner', async () => {
    const { input, calls, rbacService } = harness({ admins: [] })
    await expect(seedReportExamples(input)).resolves.toEqual({ status: 'skipped', reason: 'no_owner' })
    expect(calls).toEqual([])
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(EMPLOYEE, ['reports.admin'], { tenantId: TENANT, organizationId: ORG })
  })

  it('skips when the public root folder is missing', async () => {
    const { input, calls } = harness({ root: false })
    await expect(seedReportExamples(input)).resolves.toEqual({ status: 'skipped', reason: 'no_public_root' })
    expect(calls).toEqual([])
  })

  it('keeps seeding when one report fails and still builds the dashboard from the rest', async () => {
    const { input, calls, commandBus } = harness()
    const original = commandBus.execute.getMockImplementation()!
    let reportCalls = 0
    commandBus.execute.mockImplementation(async (id, options) => {
      if (id === 'reports.report.create' && ++reportCalls === 2) throw new Error('[internal] boom')
      return original(id, options)
    })
    const result = await seedReportExamples(input)
    expect(result.status === 'seeded' ? Object.keys(result.reportIds) : []).toEqual(['openPipeline', 'weeklyOrders', 'topCustomers'])
    const dashboard = dashboardCreateSchema.parse(calls.find((call) => call.id === 'reports.dashboard.create')!.input)
    expect(dashboard.layout.tiles).toHaveLength(3)
  })
})
