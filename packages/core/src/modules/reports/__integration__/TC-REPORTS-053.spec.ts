import { test, expect } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'

/**
 * TC-REPORTS-053: starter content (spec `2026-12-11-reports-review-feedback-round-2.md` #16, P4b).
 *
 * The ephemeral app is initialized with `mercato init` (examples on), so the reports module seeds a
 * public "Examples" folder with four reports and a "Company Dashboard".
 *
 *  1. The Examples folder sits under the public root and holds the four reports and the dashboard.
 *  2. Each report runs synchronously without an error.
 *  3. The dashboard run returns its four tiles, one per seeded report, all `ok`.
 *
 * Exception to the self-contained rule (spec, Phase P4b): the test asserts the seed of a fresh init
 * and creates or deletes nothing. It skips when the app was initialized without example data
 * (`--no-examples`: the customers demo company is absent too).
 */

type FolderItem = { id: string; kind: string; name: string; parentFolderId?: string | null }
type ReportItem = { id: string; name: string; type: string; datasetId: string; folderId: string }
type DashboardItem = { id: string; name: string; folderId: string }
type TileResult = { tileId: string; reportId: string | null; status: string; error?: { code?: string; message?: string } | null }

const EXAMPLES_FOLDER_NAMES = ['Examples', 'Przykłady', 'Beispiele', 'Ejemplos', '예제']
const COMPANY_DASHBOARD_NAMES = ['Company Dashboard', 'Pulpit firmy', 'Unternehmens-Dashboard', 'Panel de la empresa', '회사 대시보드']
const EXAMPLE_DEMO_COMPANY = 'Brightside Solar'

test.describe('TC-REPORTS-053: starter reports and Company Dashboard', () => {
  test.describe.configure({ timeout: 180_000, retries: 0, mode: 'serial' })
  let token = ''
  let folderId = ''
  let reports: ReportItem[] = []
  let dashboard: DashboardItem | null = null

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const foldersResponse = await apiRequest(request, 'GET', '/api/reports/folders?kind=public&pageSize=100', { token })
    expect(foldersResponse.status(), await foldersResponse.text()).toBe(200)
    const folders = ((await foldersResponse.json()) as { items: FolderItem[] }).items
    const root = folders.find((folder) => folder.kind === 'public' && !folder.parentFolderId)
    const examples = folders.find((folder) => folder.kind === 'public' && folder.parentFolderId === root?.id && EXAMPLES_FOLDER_NAMES.includes(folder.name))
    if (!examples) {
      const companies = await apiRequest(request, 'GET', `/api/customers/companies?search=${encodeURIComponent(EXAMPLE_DEMO_COMPANY)}&pageSize=5`, { token })
      const demoTotal = companies.ok() ? ((await companies.json()) as { total?: number }).total ?? 0 : 0
      test.skip(demoTotal === 0, 'The app was initialized without example data (mercato init --no-examples), so no starter reports were seeded.')
    }
    expect(examples, 'the Examples folder exists under the public root').toBeTruthy()
    folderId = examples!.id

    const reportsResponse = await apiRequest(request, 'GET', `/api/reports/reports?folderId=${folderId}&pageSize=100`, { token })
    expect(reportsResponse.status(), await reportsResponse.text()).toBe(200)
    reports = ((await reportsResponse.json()) as { items: ReportItem[] }).items.filter((report) => report.folderId === folderId)

    const dashboardsResponse = await apiRequest(request, 'GET', `/api/reports/dashboards?folderId=${folderId}&pageSize=100`, { token })
    expect(dashboardsResponse.status(), await dashboardsResponse.text()).toBe(200)
    const dashboards = ((await dashboardsResponse.json()) as { items: DashboardItem[] }).items.filter((item) => item.folderId === folderId)
    dashboard = dashboards.find((item) => COMPANY_DASHBOARD_NAMES.includes(item.name)) ?? null
  })

  test('the Examples folder holds the four reports and the Company Dashboard', async () => {
    expect(reports.map((report) => [report.type, report.datasetId]).sort()).toEqual([
      ['chart', 'customers.deals'],
      ['chart', 'sales.orders'],
      ['grouped', 'customers.deals'],
      ['grouped', 'sales.orders'],
    ])
    expect(dashboard, 'the Company Dashboard exists in the Examples folder').toBeTruthy()
  })

  test('every seeded report runs without an error', async ({ request }) => {
    expect(reports).toHaveLength(4)
    for (const report of reports) {
      const run = await apiRequest(request, 'POST', `/api/reports/reports/${report.id}/run`, { token, data: { mode: 'sync' } })
      const body = await run.text()
      expect(run.status(), `${report.name}: ${body}`).toBe(200)
      const parsed = JSON.parse(body) as { rows?: unknown; error?: unknown }
      expect(Array.isArray(parsed.rows), `${report.name} returns rows`).toBe(true)
      expect(parsed.error ?? null, `${report.name} has no error`).toBeNull()
    }
  })

  test('the Company Dashboard runs its four tiles without errors', async ({ request }) => {
    expect(dashboard).toBeTruthy()
    const run = await apiRequest(request, 'POST', `/api/reports/dashboards/${dashboard!.id}/run`, { token, data: {} })
    expect(run.status(), await run.text()).toBe(200)
    const tiles = ((await run.json()) as { tiles: TileResult[] }).tiles
    expect(tiles).toHaveLength(4)
    for (const tile of tiles) {
      expect(tile.status, `${tile.tileId}: ${JSON.stringify(tile.error ?? null)}`).toBe('ok')
    }
    expect(tiles.map((tile) => tile.reportId).sort()).toEqual(reports.map((report) => report.id).sort())
  })
})
