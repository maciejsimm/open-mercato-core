/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { DashboardGrid } from '../backend/reports/dashboards/[id]/DashboardGrid'

const tiles = [
  { id: 'a', x: 0, y: 0, w: 4, h: 2 },
  { id: 'b', x: 4, y: 0, w: 4, h: 3 },
]
const grid = { cols: 12, rowHeight: 40, gap: 8 }

function renderGrid(editing: boolean, onLayoutChange = jest.fn()) {
  return renderWithProviders(
    <DashboardGrid
      tiles={tiles}
      grid={grid}
      editing={editing}
      onLayoutChange={onLayoutChange}
      renderTile={(tile, { moveHandle }) => <div>{moveHandle}{tile.id}</div>}
    />,
  )
}

describe('DashboardGrid editor (reports feedback: grid tiles, resize)', () => {
  it('draws the grid cells behind the tiles in edit mode only, with two spare rows', () => {
    expect(renderGrid(true).getAllByTestId('dashboard-grid-guide')).toHaveLength(12 * (3 + 2))
  })

  it('draws no grid cells and no resize handle when viewing', () => {
    const view = renderGrid(false)
    expect(view.queryAllByTestId('dashboard-grid-guide')).toHaveLength(0)
    expect(view.queryAllByTestId('dashboard-tile-resize')).toHaveLength(0)
  })

  it('resizes a tile with the arrow keys on its resize handle', () => {
    const onLayoutChange = jest.fn()
    const view = renderGrid(true, onLayoutChange)
    const handle = view.getAllByTestId('dashboard-tile-resize')[0]
    expect(handle.getAttribute('title')).toBeTruthy()
    fireEvent.keyDown(handle, { key: 'ArrowRight' })
    const next = onLayoutChange.mock.calls[0][0] as typeof tiles
    expect(next.find((tile) => tile.id === 'a')).toMatchObject({ x: 0, y: 0, w: 5, h: 2 })
  })
})
