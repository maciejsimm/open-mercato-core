/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, render, screen } from '@testing-library/react'
import { useElementWidth } from '../backend/reports/dashboards/[id]/DashboardGrid'

type Callback = (entries: Array<{ contentRect: { width: number } }>) => void

const observers: Array<{ callback: Callback; nodes: Element[]; disconnected: boolean }> = []

class FakeResizeObserver {
  private readonly entry: { callback: Callback; nodes: Element[]; disconnected: boolean }
  constructor(callback: Callback) {
    this.entry = { callback, nodes: [], disconnected: false }
    observers.push(this.entry)
  }
  observe(node: Element) { this.entry.nodes.push(node) }
  disconnect() { this.entry.disconnected = true }
  unobserve() {}
}

function Probe({ ready }: { ready: boolean }) {
  const [ref, width] = useElementWidth<HTMLDivElement>()
  if (!ready) return <p>loading</p>
  return <div ref={ref} data-testid="grid">{width}</div>
}

describe('useElementWidth (DASH-03)', () => {
  const original = (globalThis as { ResizeObserver?: unknown }).ResizeObserver
  beforeEach(() => {
    observers.length = 0
    Object.assign(globalThis, { ResizeObserver: FakeResizeObserver })
  })
  afterEach(() => {
    Object.assign(globalThis, { ResizeObserver: original })
  })

  it('measures an element that mounts after a loading state', () => {
    const { rerender } = render(<Probe ready={false} />)
    expect(observers).toHaveLength(0)
    rerender(<Probe ready />)
    const grid = screen.getByTestId('grid')
    const live = observers.find((entry) => entry.nodes.includes(grid) && !entry.disconnected)
    expect(live).toBeDefined()
    act(() => live!.callback([{ contentRect: { width: 420 } }]))
    expect(grid.textContent).toBe('420')
  })

  it('disconnects the observer when the element unmounts', () => {
    const { unmount } = render(<Probe ready />)
    expect(observers).toHaveLength(1)
    unmount()
    expect(observers[0].disconnected).toBe(true)
  })
})
