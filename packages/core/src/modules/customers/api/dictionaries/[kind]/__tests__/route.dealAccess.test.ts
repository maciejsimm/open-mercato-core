/** @jest-environment node */

import { hasAllFeatures } from '@open-mercato/shared/lib/auth/featureMatch'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

const DEALS_ONLY = ['customers.deals.view', 'customers.deals.manage', 'reports.view']
const PEOPLE_VIEWER = ['customers.people.view']

let granted: string[] = []
const userHasAllFeaturesMock = jest.fn(async (_userId: string, required: string[]) => hasAllFeatures(required, granted))
const resolveFeatureCheckContextMock = jest.fn(async (_input: Record<string, unknown>) => ({
  organizationId,
  scope: { selectedId: organizationId, filterIds: [organizationId], allowedIds: null, tenantId },
  allowedOrganizationIds: null,
}))

const em = { find: jest.fn(async () => []) }
const currencyDictionary = { id: '44444444-4444-4444-8444-444444444444', organizationId }
const currencyEm = {
  find: jest.fn(async (entity: { name?: string }) => (entity?.name === 'Dictionary' ? [currencyDictionary] : [])),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'rbacService') return { userHasAllFeatures: userHasAllFeaturesMock }
      throw new Error(`Unexpected container resolve: ${token}`)
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: userId, tenantId, orgId: organizationId })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: (input: Record<string, unknown>) => resolveFeatureCheckContextMock(input),
}))

jest.mock('../../context', () => ({
  mapDictionaryKind: jest.fn((kind?: string) => ({
    kind,
    mappedKind: kind === 'deal-statuses' ? 'deal_status' : kind === 'pipeline-stages' ? 'pipeline_stage' : kind,
  })),
  resolveDictionaryRouteContext: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? 'error',
    em,
    organizationId,
    tenantId,
    readableOrganizationIds: [organizationId],
    cache: undefined,
    container: { resolve: () => undefined },
  })),
}))

jest.mock('@open-mercato/core/modules/dictionaries/api/context', () => ({
  resolveDictionariesRouteContext: jest.fn(async () => ({
    em: currencyEm,
    tenantId,
    organizationId,
    readableOrganizationIds: [organizationId],
    translate: (_key: string, fallback?: string) => fallback ?? 'error',
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('../../../../commands/settings', () => ({
  loadCustomerSettings: jest.fn(async () => null),
}))

import { GET as getDictionary, metadata as dictionaryMetadata } from '../route'
import { GET as getCurrency, metadata as currencyMetadata } from '../../currency/route'
import { resolveDictionaryReadFeatureAlternatives } from '../../../../lib/featureAccess'

const dictionaryRequest = (kind: string) =>
  getDictionary(new Request(`http://localhost/api/customers/dictionaries/${kind}?labels=base`), { params: { kind } })

describe('customer dictionary read access (any-of guard)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    granted = []
  })

  it('lets a deals-only user read the deal kinds', async () => {
    granted = DEALS_ONLY
    for (const kind of ['deal-statuses', 'pipeline-stages']) {
      const response = await dictionaryRequest(kind)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ sortMode: expect.any(String), items: [] })
    }
  })

  it('binds the feature-narrowed scope for the granted set, as the API dispatcher does', async () => {
    granted = DEALS_ONLY
    await dictionaryRequest('deal-statuses')
    expect(resolveFeatureCheckContextMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ requiredFeatures: ['customers.deals.view'] }),
    )
    // The set the caller does not hold is never bound.
    expect(resolveFeatureCheckContextMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ requiredFeatures: ['customers.people.view'] }),
    )
  })

  it('refuses a deals-only user on a dictionary kind that is not a deal kind', async () => {
    granted = DEALS_ONLY
    for (const kind of ['statuses', 'sources', 'industries', 'person-company-roles']) {
      const response = await dictionaryRequest(kind)
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'Forbidden', requiredFeatures: ['customers.people.view'] })
    }
    expect(em.find).not.toHaveBeenCalled()
  })

  it('keeps `customers.people.view` as enough for every kind', async () => {
    granted = PEOPLE_VIEWER
    for (const kind of ['statuses', 'deal-statuses']) {
      expect((await dictionaryRequest(kind)).status).toBe(200)
    }
  })

  it('refuses a user with neither feature, also on a deal kind', async () => {
    granted = ['reports.view']
    const response = await dictionaryRequest('deal-statuses')
    expect(response.status).toBe(403)
  })

  it('honours wildcard grants', async () => {
    granted = ['customers.*']
    expect((await dictionaryRequest('statuses')).status).toBe(200)
  })

  it('opens only the deal kinds to `customers.deals.view`', () => {
    expect(resolveDictionaryReadFeatureAlternatives('deal-statuses')).toEqual([['customers.people.view'], ['customers.deals.view']])
    expect(resolveDictionaryReadFeatureAlternatives('pipeline-stages')).toEqual([['customers.people.view'], ['customers.deals.view']])
    expect(resolveDictionaryReadFeatureAlternatives('statuses')).toEqual([['customers.people.view']])
    expect(resolveDictionaryReadFeatureAlternatives(undefined)).toEqual([['customers.people.view']])
  })

  it('leaves writes unchanged', () => {
    expect(dictionaryMetadata.GET).toEqual({ requireAuth: true })
    expect(dictionaryMetadata.POST).toEqual({ requireAuth: true, requireFeatures: ['customers.settings.manage'] })
  })
})

describe('customer currency dictionary read access', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    granted = []
  })

  it('lets a deals-only user read the currency dictionary', async () => {
    granted = DEALS_ONLY
    const response = await getCurrency(new Request('http://localhost/api/customers/dictionaries/currency'))
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ id: currencyDictionary.id, entries: [] })
  })

  it('still lets a people viewer read it', async () => {
    granted = PEOPLE_VIEWER
    const response = await getCurrency(new Request('http://localhost/api/customers/dictionaries/currency'))
    expect(response.status).toBe(200)
  })

  it('refuses a user with neither feature', async () => {
    granted = ['reports.view']
    const response = await getCurrency(new Request('http://localhost/api/customers/dictionaries/currency'))
    expect(response.status).toBe(403)
    expect(currencyEm.find).not.toHaveBeenCalled()
    expect(currencyMetadata.GET).toEqual({ requireAuth: true })
  })
})
