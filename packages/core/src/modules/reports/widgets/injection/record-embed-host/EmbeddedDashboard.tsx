"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Skeleton } from '@open-mercato/ui/primitives/skeleton'
import type { EmbedRenderDashboard, EmbedRenderDashboardTile } from '../../../lib/embed-render'
import { useDashboardTiles, type TileState } from '../../../backend/reports/dashboards/[id]/useDashboardTiles'
import { GaugeTileView, MarkdownView, MetricTileView, type GaugeView, type MetricView } from '../../../backend/reports/dashboards/[id]/TileKinds'
import { ReportResultView, readRunMeta } from './ReportResultView'

/** Embedded grids are narrow: rows are a fixed fraction of the dashboard row height. */
const EMBED_ROW_HEIGHT = 36

/** Tiles in reading order, spans clamped to the dashboard's column count. */
export function orderEmbeddedTiles(tiles: readonly EmbedRenderDashboardTile[], cols: number): Array<EmbedRenderDashboardTile & { span: number }> {
  return [...tiles]
    .sort((left, right) => left.y - right.y || left.x - right.x)
    .map((tile) => ({ ...tile, span: Math.max(1, Math.min(tile.w, cols)) }))
}

/**
 * Read-only dashboard grid inside a record-page card (record-page embeds spec
 * §4): tile titles and charts, each tile fetched through the spec-5 per-tile
 * endpoint (visible tiles first, three in flight) with the embed's bound
 * parameters and `embedId`, in the `interactive` tier.
 */
export function EmbeddedDashboard({
  dashboard,
  embedId,
  params,
  refreshToken = 0,
}: {
  dashboard: EmbedRenderDashboard
  embedId?: string
  params: Record<string, unknown>
  refreshToken?: number
}) {
  const t = useT()
  const runTiles = React.useMemo(() => dashboard.tiles.filter((tile) => tile.kind !== 'text'), [dashboard.tiles])
  const tileIds = React.useMemo(() => runTiles.map((tile) => tile.id), [runTiles])
  const run = React.useMemo(() => ({ params, filters: {}, viewAsUserId: null, embedId: embedId ?? null }), [params, embedId])
  const tiles = useDashboardTiles({ dashboardId: dashboard.id, tileIds, run, refreshIntervalMinutes: null })
  const lastRefresh = React.useRef(refreshToken)
  React.useEffect(() => {
    if (refreshToken === lastRefresh.current) return
    lastRefresh.current = refreshToken
    tiles.refresh()
  }, [refreshToken, tiles])

  const cols = Math.max(1, dashboard.grid.cols)
  const ordered = orderEmbeddedTiles(dashboard.tiles, cols)
  if (ordered.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('reports.embed.empty', 'No data.')}</p>
  }
  return (
    <div
      className="grid gap-2"
      style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridAutoRows: `${EMBED_ROW_HEIGHT}px` }}
      data-testid="reports-embed-dashboard"
    >
      {ordered.map((tile) => (
        <section
          key={tile.id}
          ref={tile.kind === 'text' ? undefined : tiles.registerTile(tile.id)}
          className="flex min-h-0 flex-col overflow-hidden rounded-md border border-border bg-background"
          style={{ gridColumn: `span ${tile.span} / span ${tile.span}`, gridRow: `span ${tile.h} / span ${tile.h}` }}
          data-testid="reports-embed-dashboard-tile"
        >
          {tile.title || (tile.reportId && dashboard.reports[tile.reportId]) ? (
            <h4 className="truncate border-b border-border px-2 py-1 text-xs font-medium text-foreground">
              {tile.title || dashboard.reports[tile.reportId ?? '']?.name}
            </h4>
          ) : null}
          <div className="min-h-0 flex-1 overflow-auto px-2 py-1">
            <EmbeddedTileBody tile={tile} state={tiles.states.get(tile.id)} dashboard={dashboard} />
          </div>
        </section>
      ))}
    </div>
  )
}

function EmbeddedTileBody({
  tile,
  state,
  dashboard,
}: {
  tile: EmbedRenderDashboardTile
  state: TileState | undefined
  dashboard: EmbedRenderDashboard
}) {
  const t = useT()
  if (tile.kind === 'text') {
    return tile.text?.markdown ? <MarkdownView source={tile.text.markdown} /> : null
  }
  const result = state?.result ?? null
  if (!result) {
    return (
      <div className="flex h-full flex-col gap-2 py-1" aria-busy="true">
        <Skeleton className="h-3 w-1/3" />
        <Skeleton className="h-full min-h-8 w-full" />
      </div>
    )
  }
  if (result.status === 'forbidden') {
    return <p className="text-xs text-muted-foreground">{t('reports.run.errors.forbidden', 'You do not have access to this report.')}</p>
  }
  if (result.status === 'too_heavy') {
    return <p className="text-xs text-muted-foreground">{t('reports.tiers.tooHeavy', 'This report is too heavy to show here.')}</p>
  }
  if (result.status === 'error') {
    return <p className="text-xs text-status-error-text">{result.error?.message ?? t('reports.dashboards.detail.tiles.error', 'Failed to render tile.')}</p>
  }
  if (tile.kind === 'metric' && result.metric) return <MetricTileView metric={result.metric as MetricView} />
  if (tile.kind === 'gauge' && result.gauge) return <GaugeTileView gauge={result.gauge as GaugeView} />
  const definition = tile.reportId ? dashboard.reports[tile.reportId]?.definition ?? null : null
  const summaryMode = tile.mode === 'summary' || tile.kind === 'record_list'
  return (
    <ReportResultView
      rows={result.rows ?? []}
      meta={readRunMeta(result.meta)}
      definition={summaryMode && definition?.type === 'chart' ? null : definition}
      preferTable={summaryMode}
      maxRows={10}
    />
  )
}

export default EmbeddedDashboard
