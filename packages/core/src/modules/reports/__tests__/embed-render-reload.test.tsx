/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from '@testing-library/react'
import { TextEncoder as NodeTextEncoder } from 'util'

if (typeof globalThis.TextEncoder === 'undefined') {
  Object.assign(globalThis, { TextEncoder: NodeTextEncoder })
}

const apiCallMock = jest.fn(async () => ({ ok: true, status: 200, result: { host: null, canManage: true, embeds: [] } }))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...(args as [])),
  apiCallOrThrow: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('next/link', () => ({ __esModule: true, default: () => null }))

import { notifyEmbedsChanged, useEmbedRender } from '../widgets/injection/record-embed-host/widget.client'

const renderCalls = (placement: string) =>
  apiCallMock.mock.calls.filter(([url]) => String(url).includes(`placement=${placement}`)).length

describe('embed spots reload together', () => {
  beforeEach(() => apiCallMock.mockClear())

  it('a save in one placement re-renders every placement of the same record, not other records', async () => {
    renderHook(() => useEmbedRender('customers:company', 'after-header', 'rec-1'))
    renderHook(() => useEmbedRender('customers:company', 'sidebar', 'rec-1'))
    renderHook(() => useEmbedRender('customers:company', 'sidebar', 'rec-2'))
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledTimes(3))

    act(() => notifyEmbedsChanged('customers:company', 'rec-1'))

    await waitFor(() => expect(renderCalls('sidebar')).toBe(3))
    expect(renderCalls('after-header')).toBe(2)
    expect(apiCallMock.mock.calls.filter(([url]) => String(url).includes('recordId=rec-2'))).toHaveLength(1)
  })
})
