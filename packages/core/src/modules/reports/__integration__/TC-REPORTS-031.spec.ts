import { test, expect, type APIRequestContext, type Locator, type Page, type Request } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { createProductFixture, deleteCatalogProductIfExists } from '@open-mercato/core/modules/core/__integration__/helpers/catalogFixtures'
import {
  createSalesOrderFixture,
  createSalesQuoteFixture,
  deleteSalesEntityIfExists,
} from '@open-mercato/core/modules/core/__integration__/helpers/salesFixtures'
import { undoByToken, extractOperation } from '@open-mercato/core/helpers/integration/undoHarness'

/**
 * TC-REPORTS-031: record-page embeds in the browser (spec `2026-12-02-reports-record-page-embeds.md`).
 *
 *  1. Company page: a `tab` embed shows in the Analytics tab and runs only once the tab opens; a
 *     `sidebar` embed shows in the sidebar; neither shows after the header.
 *  2. Lazy cards: on a short viewport only the cards near the viewport run; the rest run when the
 *     page scrolls to them.
 *  3. A collapsed card does not run until it is expanded.
 *  4. "Customise analytics": pick a report, the parameter is pre-bound to the record, the preview
 *     shows the record-scoped value; Cmd/Ctrl+Enter saves; edit the title; remove; undo the removal.
 *  5. Every other host renders its record-scoped embed: person, deal, sales order (after header,
 *     Analytics tab and details sidebar), sales quote, catalog product.
 *  6. A second user without access to the report's folder never sees the card.
 */

type FolderItem = { id: string; kind: string; parentFolderId?: string | null; ownedByViewer?: boolean }

const COMPANY = 'detail:customers.company:after-header'
const PERSON = 'detail:customers.person:after-header'
const DEAL = 'detail:customers.deal:after-header'
const ORDER = 'detail:sales.order:after-header'
const QUOTE = 'detail:sales.quote:after-header'
const PRODUCT = 'crud-form:catalog.product'

/** Embed ids of every `POST .../run` the page sends. */
function trackRuns(page: Page): Set<string> {
  const embedIds = new Set<string>()
  page.on('request', (request: Request) => {
    if (request.method() !== 'POST' || !/\/api\/reports\/(reports|dashboards)\/[^/]+\/run$/.test(request.url())) return
    try {
      const body = JSON.parse(request.postData() ?? '{}') as { embedId?: string }
      if (body.embedId) embedIds.add(body.embedId)
    } catch {
      // not JSON
    }
  })
  return embedIds
}

const card = (page: Page, title: string) =>
  page.getByTestId('reports-embed-card').filter({ has: page.getByRole('heading', { name: title, exact: true }) })

/** Open the Analytics tab: a tab, a section button (sales documents) or an overflow menu item. */
async function openAnalyticsTab(page: Page) {
  const tab = page.getByRole('tab', { name: 'Analytics', exact: true })
  const section = page.getByRole('button', { name: 'Analytics', exact: true })
  const more = page.getByRole('button', { name: 'More', exact: true })
  await expect(tab.or(section).or(more).first()).toBeVisible({ timeout: 30_000 })
  await expect(async () => {
    if (await tab.count()) await tab.first().click({ timeout: 2_000 })
    else if (await section.count()) await section.first().click({ timeout: 2_000 })
    else {
      await more.click({ timeout: 2_000 })
      await page.getByRole('menuitem', { name: 'Analytics' }).click({ timeout: 2_000 })
    }
  }).toPass({ timeout: 30_000 })
}

/** Cards are lazy: scroll the card into view, then expect its single summary value. */
async function expectValue(target: Locator, value = '1') {
  await expect(target).toBeVisible({ timeout: 30_000 })
  await target.scrollIntoViewIfNeeded()
  await expect(target.locator('dd')).toHaveText(value, { timeout: 30_000 })
}

test.describe('TC-REPORTS-031: record-page embeds in the browser', () => {
  test.describe.configure({ timeout: 240_000, retries: 0, mode: 'serial' })
  const stamp = Date.now().toString(36)
  const source = `qa-031-${stamp}`
  let token = ''
  let publicFolderId = ''
  let privateFolderId = ''
  const reports: Record<string, string> = {}
  const embedIds: string[] = []
  let companyId = ''
  let personId = ''
  let dealId = ''
  let orderId = ''
  let quoteId = ''
  let productId = ''

  const createReport = async (request: APIRequestContext, key: string, datasetId: string, param: string, folderId = publicFolderId) => {
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId,
        name: `TC031 ${key} ${source}`,
        type: 'summary',
        datasetId,
        parameters: [{ key: param, kind: 'fk' }],
        definition: {
          type: 'summary',
          measures: [{ field: 'id', aggregation: 'count', alias: 'records' }],
          filters: [{ kind: 'parameter', field: 'id', op: 'eq', parameter: param }],
        },
      },
    })
    expect(response.status(), `report ${key}: ${await response.text()}`).toBe(201)
    reports[key] = ((await response.json()) as { id: string }).id
    return reports[key]
  }

  const createEmbed = async (request: APIRequestContext, data: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', '/api/reports/embeds', { token, data: { artifactType: 'report', ...data } })
    expect(response.status(), `embed: ${await response.text()}`).toBe(201)
    const id = ((await response.json()) as { id: string }).id
    embedIds.push(id)
    return id
  }

  test.beforeAll(async ({ request }) => {
    test.setTimeout(180_000)
    token = await getAuthToken(request)
    const folders = ((await (await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })).json()) as { items: FolderItem[] }).items
    publicFolderId = folders.find((folder) => folder.kind === 'public' && !folder.parentFolderId)!.id
    privateFolderId = folders.find((folder) => folder.kind === 'private' && folder.ownedByViewer)!.id

    const create = async (path: string, data: Record<string, unknown>) => {
      const response = await apiRequest(request, 'POST', path, { token, data })
      expect(response.ok(), `${path}: ${await response.text()}`).toBe(true)
      const body = (await response.json()) as { id?: string; entityId?: string; dealId?: string }
      return (body.id ?? body.entityId ?? body.dealId) as string
    }
    companyId = await create('/api/customers/companies', { displayName: `TC031 company ${source}` })
    personId = await create('/api/customers/people', { firstName: 'Tc', lastName: `Embed ${stamp}`, displayName: `TC031 person ${source}` })
    dealId = await create('/api/customers/deals', { title: `TC031 deal ${source}`, status: 'open', valueAmount: 10, valueCurrency: 'USD' })
    orderId = await createSalesOrderFixture(request, token)
    quoteId = await createSalesQuoteFixture(request, token)
    productId = await createProductFixture(request, token, { title: `TC031 product ${source}`, sku: `TC031-${stamp}` })

    await createReport(request, 'entity', 'customers.entities', 'recordId')
    await createReport(request, 'deal', 'customers.deals', 'dealId')
    await createReport(request, 'order', 'sales.orders', 'orderId')
    await createReport(request, 'quote', 'sales.quotes', 'quoteId')
    await createReport(request, 'product', 'catalog.products', 'productId')
    await createReport(request, 'private', 'customers.entities', 'recordId', privateFolderId)
  })

  test.afterAll(async ({ request }) => {
    test.setTimeout(180_000)
    for (const id of embedIds) await deleteEntityByBody(request, token, '/api/reports/embeds', id)
    for (const id of Object.values(reports)) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    await deleteEntityByBody(request, token, '/api/customers/deals', dealId)
    await deleteEntityByBody(request, token, '/api/customers/people', personId)
    await deleteEntityByBody(request, token, '/api/customers/companies', companyId)
    await deleteSalesEntityIfExists(request, token, '/api/sales/orders', orderId)
    await deleteSalesEntityIfExists(request, token, '/api/sales/quotes', quoteId)
    await deleteCatalogProductIfExists(request, token, productId)
  })

  test('company page: tab embed runs when the Analytics tab opens, sidebar embed sits in the sidebar', async ({ page, request }) => {
    const binding = { recordId: { source: 'record-field', recordField: 'company.id' } }
    const tabTitle = `TC031 tab ${stamp}`
    const sidebarTitle = `TC031 sidebar ${stamp}`
    const tabEmbed = await createEmbed(request, { hostSpotId: COMPANY, artifactId: reports.entity, paramBindings: binding, placement: 'tab', displayTitle: tabTitle })
    await createEmbed(request, { hostSpotId: COMPANY, artifactId: reports.entity, paramBindings: binding, placement: 'sidebar', displayTitle: sidebarTitle })

    const runs = trackRuns(page)
    await login(page, 'admin')
    await page.goto(`/backend/customers/companies-v2/${companyId}`)

    const sidebarCard = page.getByRole('complementary').getByTestId('reports-embed-card').filter({ has: page.getByRole('heading', { name: sidebarTitle }) })
    await expectValue(sidebarCard)
    await expect(page.getByTestId('reports-embed-host-after-header').getByRole('heading', { name: sidebarTitle })).toHaveCount(0)
    await expect(card(page, tabTitle)).toHaveCount(0)
    expect(runs.has(tabEmbed), 'a tab card must not run before its tab opens').toBe(false)

    // The Analytics tab may sit in the tab overflow menu.
    await openAnalyticsTab(page)
    await expectValue(card(page, tabTitle))
    expect(runs.has(tabEmbed)).toBe(true)
    await expect(page.getByRole('complementary').getByRole('heading', { name: tabTitle })).toHaveCount(0)

    const open = card(page, tabTitle).getByRole('link', { name: 'Open report' })
    await expect(open).toHaveAttribute('href', new RegExp(`/backend/reports/${reports.entity}\\?params=`))
  })

  test('lazy cards run only when they scroll into view', async ({ page, request }) => {
    const binding = { recordId: { source: 'record-field', recordField: 'person.id' } }
    const ids: string[] = []
    for (let index = 0; index < 6; index += 1) {
      ids.push(await createEmbed(request, {
        hostSpotId: PERSON,
        artifactId: reports.entity,
        paramBindings: binding,
        placement: 'after-header',
        size: 'tall',
        displayTitle: `TC031 lazy ${index} ${stamp}`,
      }))
    }
    await page.setViewportSize({ width: 1280, height: 600 })
    const runs = trackRuns(page)
    await login(page, 'admin')
    await page.goto(`/backend/customers/people-v2/${personId}`)
    await expect(card(page, `TC031 lazy 0 ${stamp}`).locator('dd')).toHaveText('1', { timeout: 30_000 })
    await page.waitForTimeout(1_500)
    const initial = ids.filter((id) => runs.has(id)).length
    expect(initial, 'the first card runs').toBeGreaterThanOrEqual(1)
    expect(initial, 'cards far below the viewport wait until scrolled to').toBeLessThan(ids.length)
    const lastCard = card(page, `TC031 lazy 5 ${stamp}`)
    expect(runs.has(ids[5])).toBe(false)
    await expect(lastCard.locator('div[aria-busy="true"]').first()).toBeVisible()

    await lastCard.scrollIntoViewIfNeeded()
    await expect(lastCard.locator('dd')).toHaveText('1', { timeout: 30_000 })
    await page.mouse.wheel(0, -20_000)
    for (let index = 0; index < 6; index += 1) await card(page, `TC031 lazy ${index} ${stamp}`).scrollIntoViewIfNeeded()
    await expect.poll(() => ids.filter((id) => runs.has(id)).length).toBe(ids.length)

    for (const id of ids) {
      await deleteEntityByBody(request, token, '/api/reports/embeds', id)
      embedIds.splice(embedIds.indexOf(id), 1)
    }
  })

  test('a collapsed card runs only after it is expanded', async ({ page, request }) => {
    const title = `TC031 collapsed ${stamp}`
    const id = await createEmbed(request, {
      hostSpotId: PERSON,
      artifactId: reports.entity,
      paramBindings: { recordId: { source: 'record-field', recordField: 'person.id' } },
      placement: 'after-header',
      collapsed: true,
      displayTitle: title,
    })
    const runs = trackRuns(page)
    await login(page, 'admin')
    await page.goto(`/backend/customers/people-v2/${personId}`)
    const collapsed = card(page, title)
    await expect(collapsed).toHaveAttribute('data-collapsed', 'true', { timeout: 30_000 })
    await page.waitForTimeout(1_500)
    expect(runs.has(id), 'a collapsed card must not run').toBe(false)
    await expect(collapsed.locator('dd')).toHaveCount(0)

    await collapsed.getByRole('button', { name: 'Expand' }).click()
    await expect(collapsed).toHaveAttribute('data-collapsed', 'false')
    await expect(collapsed.locator('dd')).toHaveText('1', { timeout: 30_000 })
    expect(runs.has(id)).toBe(true)
  })

  test('"Customise analytics": add with preview, edit, remove and undo the removal', async ({ page, request }) => {
    const title = `TC031 configured ${stamp}`
    await login(page, 'admin')
    await page.goto(`/backend/customers/deals/${dealId}`)
    await page.getByTestId('reports-embed-customise').first().click()
    const dialog = page.getByTestId('reports-embed-configurator')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('heading', { name: 'Add analytics to this page' })).toBeVisible()
    await expect(dialog.getByText(/Pick a report or dashboard/)).toBeVisible()

    await dialog.getByRole('searchbox', { name: 'Search by name' }).fill(`TC031 deal ${source}`)
    await dialog.getByRole('option', { name: `TC031 deal ${source}` }).click()
    // The fk parameter is pre-bound to the deal id.
    await expect(dialog.getByRole('combobox', { name: 'Record field' })).toBeVisible()
    await expect(dialog.getByTestId('reports-embed-card').locator('dd')).toHaveText('1', { timeout: 30_000 })

    await dialog.locator('#reports-embed-title').fill(title)
    await dialog.getByRole('combobox', { name: 'Placement' }).click()
    await page.getByRole('option', { name: 'Sidebar' }).click()
    await dialog.getByRole('radiogroup', { name: 'Size' }).getByRole('radio', { name: 'Compact' }).click()

    const created = page.waitForResponse((response) => response.url().includes('/api/reports/embeds') && response.request().method() === 'POST')
    await dialog.locator('#reports-embed-title').focus()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter')
    const createdResponse = await created
    expect(createdResponse.status()).toBe(201)
    const embedId = ((await createdResponse.json()) as { id: string }).id
    embedIds.push(embedId)
    await expect(dialog).toBeHidden()

    // The new card lives in another placement (sidebar) than the host the dialog was opened
    // from; it appears without a reload (the separate test below covers that on its own).
    const sidebarCard = page.getByRole('complementary').getByTestId('reports-embed-card').filter({ has: page.getByRole('heading', { name: title }) })
    await expect(sidebarCard).toBeVisible({ timeout: 30_000 })
    const stored = ((await (await apiRequest(request, 'GET', `/api/reports/embeds?id=${embedId}&pageSize=1`, { token })).json()) as { items: Array<Record<string, unknown>> }).items[0]
    expect(stored).toMatchObject({ placement: 'sidebar', size: 'compact', hostSpotId: DEAL, artifactId: reports.deal })
    expect(stored.paramBindings).toEqual({ dealId: { source: 'record-field', recordField: 'deal.id' } })

    // Edit: rename the card.
    await sidebarCard.getByRole('button', { name: 'Edit embed' }).click()
    await expect(dialog.getByRole('heading', { name: 'Edit analytics card' })).toBeVisible()
    await dialog.locator('#reports-embed-title').fill(`${title} v2`)
    await dialog.getByTestId('reports-embed-configurator-save').click()
    await expect(dialog).toBeHidden()
    const renamed = page.getByRole('complementary').getByTestId('reports-embed-card').filter({ has: page.getByRole('heading', { name: `${title} v2` }) })
    await expect(renamed).toBeVisible({ timeout: 30_000 })

    // Escape closes without saving.
    await renamed.getByRole('button', { name: 'Edit embed' }).click()
    await dialog.locator('#reports-embed-title').fill(`${title} cancelled`)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await expect(renamed).toBeVisible()

    // Remove, then undo the removal through the command log.
    await renamed.getByRole('button', { name: 'Edit embed' }).click()
    const removed = page.waitForResponse((response) => response.url().includes('/api/reports/embeds') && response.request().method() === 'DELETE')
    await dialog.getByRole('button', { name: 'Remove' }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: /remove|delete|confirm|yes/i }).first().click()
    const removedResponse = await removed
    expect(removedResponse.ok()).toBe(true)
    await expect(renamed).toHaveCount(0, { timeout: 30_000 })

    const operation = extractOperation(removedResponse)
    expect(operation?.undoToken, 'the embed delete is undoable').toBeTruthy()
    const undo = await undoByToken(request, token, operation!.undoToken)
    expect(undo.ok(), await undo.text()).toBe(true)
    await page.reload()
    await expect(page.getByRole('complementary').getByRole('heading', { name: `${title} v2` })).toBeVisible({ timeout: 30_000 })
  })

  test('a card saved to another placement appears without a page reload', async ({ page, request }) => {
    const title = `TC031 refresh ${stamp}`
    await login(page, 'admin')
    await page.goto(`/backend/customers/deals/${dealId}`)
    await page.getByTestId('reports-embed-customise').first().click()
    const dialog = page.getByTestId('reports-embed-configurator')
    await dialog.getByRole('searchbox', { name: 'Search by name' }).fill(`TC031 deal ${source}`)
    await dialog.getByRole('option', { name: `TC031 deal ${source}` }).click()
    await dialog.locator('#reports-embed-title').fill(title)
    await dialog.getByRole('combobox', { name: 'Placement' }).click()
    await page.getByRole('option', { name: 'Sidebar' }).click()
    const created = page.waitForResponse((response) => response.url().includes('/api/reports/embeds') && response.request().method() === 'POST')
    await dialog.getByTestId('reports-embed-configurator-save').click()
    const createdResponse = await created
    expect(createdResponse.status()).toBe(201)
    embedIds.push(((await createdResponse.json()) as { id: string }).id)
    await expect(dialog).toBeHidden()
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible({ timeout: 15_000 })
  })

  test('every host renders its record-scoped embed', async ({ page, request }) => {
    const hosts: Array<{ spot: string; report: string; param: string; field: string; url: string; placement?: string }> = [
      { spot: DEAL, report: reports.deal, param: 'dealId', field: 'deal.id', url: `/backend/customers/deals/${dealId}` },
      { spot: ORDER, report: reports.order, param: 'orderId', field: 'id', url: `/backend/sales/orders/${orderId}` },
      { spot: ORDER, report: reports.order, param: 'orderId', field: 'id', url: `/backend/sales/orders/${orderId}`, placement: 'sidebar' },
      { spot: ORDER, report: reports.order, param: 'orderId', field: 'id', url: `/backend/sales/orders/${orderId}`, placement: 'tab' },
      { spot: QUOTE, report: reports.quote, param: 'quoteId', field: 'id', url: `/backend/sales/quotes/${quoteId}` },
      { spot: PRODUCT, report: reports.product, param: 'productId', field: 'id', url: `/backend/catalog/products/${productId}` },
    ]
    const titles: string[] = []
    for (const [index, host] of hosts.entries()) {
      const title = `TC031 host ${index} ${stamp}`
      titles.push(title)
      await createEmbed(request, {
        hostSpotId: host.spot,
        artifactId: host.report,
        paramBindings: { [host.param]: { source: 'record-field', recordField: host.field } },
        placement: host.placement ?? 'after-header',
        displayTitle: title,
      })
    }
    await login(page, 'admin')
    const failures: string[] = []
    for (const [index, host] of hosts.entries()) {
      await page.goto(host.url)
      if (host.placement === 'tab') await openAnalyticsTab(page)
      try {
        await expectValue(card(page, titles[index]))
      } catch {
        failures.push(`${host.spot} ${host.placement ?? 'after-header'} at ${host.url}`)
      }
    }
    expect(failures, 'hosts whose embed did not render the record-scoped value').toEqual([])
  })

  test('a user without access to the report folder never sees the card', async ({ page, request }) => {
    const visibleTitle = `TC031 visible ${stamp}`
    const hiddenTitle = `TC031 hidden ${stamp}`
    const binding = { recordId: { source: 'record-field', recordField: 'person.id' } }
    await createEmbed(request, { hostSpotId: PERSON, artifactId: reports.entity, paramBindings: binding, placement: 'after-header', displayTitle: visibleTitle })
    const hiddenId = await createEmbed(request, { hostSpotId: PERSON, artifactId: reports.private, paramBindings: binding, placement: 'after-header', displayTitle: hiddenTitle })

    const employee = await getAuthToken(request, 'employee')
    const render = await apiRequest(request, 'GET', `/api/reports/embeds/render?spot=${encodeURIComponent(PERSON)}&placement=after-header&recordId=${personId}`, { token: employee })
    expect(render.status()).toBe(200)
    const rendered = ((await render.json()) as { embeds: Array<{ id: string }> }).embeds.map((embed) => embed.id)
    expect(rendered).not.toContain(hiddenId)
    const forced = await apiRequest(request, 'POST', `/api/reports/reports/${reports.private}/run`, {
      token: employee,
      data: { mode: 'sync', tier: 'interactive', embedId: hiddenId, params: { recordId: personId } },
    })
    expect([403, 404]).toContain(forced.status())

    await login(page, 'employee')
    await page.goto(`/backend/customers/people-v2/${personId}`)
    await expectValue(card(page, visibleTitle))
    await expect(page.getByRole('heading', { name: hiddenTitle })).toHaveCount(0)
    await expect(page.getByTestId('reports-embed-customise')).toHaveCount(0)
  })
})
