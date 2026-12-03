"use client"

import * as React from 'react'
import Link from 'next/link'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import type { ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import type { ChartSpec } from '../../../lib/chart-spec'
import {
  EMBED_HOST_SPOTS,
  getEmbedHostSpot,
  getEmbedHostSpotForEntity,
  findMissingEmbedBindings,
  readHostRecordField,
  resolveEmbedParams,
  withHostRecordId,
  type EmbedBinding,
  type EmbedBindings,
} from '../../../lib/embed-spots'
import { GaugeTileView, MetricTileView, type GaugeView, type MetricView } from '../../../backend/reports/dashboards/[id]/TileKinds'
import { ReportResultView, readRunMeta } from './ReportResultView'
import {
  executionResultUrl,
  executionStatusUrl,
  formatEstimate,
  pollExecution,
  readRunError,
  readRunTierMeta,
  runErrorMessage,
  type ExecutionResultPage,
  type ExecutionStatusBody,
} from '../../run-result'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'

/**
 * `record-embed-host` widget — Step 3.11 / F17.
 *
 * Renders the configured `reports_embeds` rows for the host spot. The spot is
 * resolved from the host-spot registry (`lib/embed-spots.ts`): `InjectionSpot`
 * does not pass its spot id to widgets, so the widget matches the host page's
 * `context.resourceKind` (e.g. `customers.person`) to a registered spot.
 * Parameters come from the embed's bindings (record field or fixed value);
 * values render through `formatReportValue`.
 *
 * Field-ACL is enforced server-side by the run routes; an ACL denial shows a
 * localized "Insufficient access" notice on the affected card.
 */

type EmbedRow = {
  id: string
  hostSpotId: string
  hostEntityId: string
  artifactType: 'report' | 'dashboard'
  artifactId: string
  paramBindings: Record<string, EmbedBinding>
  displayTitle: string | null
  position: number
  enabled: boolean
}

type ReportRunResponse = {
  mode?: string
  executionId?: string
  rows?: Array<Record<string, unknown>>
  total?: number
  meta?: unknown
  error?: { code?: string; message?: string }
}

type DashboardTileResult = {
  tileId: string
  kind?: string
  status?: 'ok' | 'too_heavy' | 'forbidden' | 'error'
  rows?: Record<string, unknown>[]
  meta?: unknown
  metric?: unknown
  gauge?: unknown
  text?: { markdown: string } | null
  error?: { code?: string; message?: string } | null
}

type DashboardRunResponse = {
  mode?: string
  tiles?: DashboardTileResult[]
  error?: { code?: string; message?: string }
}

type HostContext = {
  spotId?: string
  resourceKind?: string
  resourceId?: string
  recordId?: string
  pageContext?: { recordId?: string; entityId?: string }
}

type HostData = Record<string, unknown> | null | undefined

/** @deprecated Use the host-spot registry in `lib/embed-spots.ts`. */
const SPOT_TO_ENTITY: Record<string, string> = Object.fromEntries(
  EMBED_HOST_SPOTS.map((spot) => [spot.spotId, spot.hostEntityId]),
)

export function resolveHostSpotId(spotId: string | undefined, context: HostContext | undefined): string | null {
  if (spotId && getEmbedHostSpot(spotId)) return spotId
  if (context?.spotId && getEmbedHostSpot(context.spotId)) return context.spotId
  const entity = context?.resourceKind ?? context?.pageContext?.entityId
  return getEmbedHostSpotForEntity(entity)?.spotId ?? null
}

function inferRecordId(data: HostData, context: HostContext | undefined): string | null {
  for (const fromContext of [context?.pageContext?.recordId, context?.resourceId, context?.recordId]) {
    if (typeof fromContext === 'string' && fromContext.length > 0) return fromContext
  }
  if (!data || typeof data !== 'object') return null
  const obj = data as Record<string, unknown>
  const direct = obj.id ?? obj.recordId
  if (typeof direct === 'string' && direct.length > 0) return direct
  for (const key of ['person', 'company', 'deal', 'record']) {
    const innerId = readHostRecordField(obj, `${key}.id`)
    if (typeof innerId === 'string' && innerId.length > 0) return innerId
  }
  return null
}

/** @deprecated Use `resolveEmbedParams` from `lib/embed-spots.ts`. */
function resolveParams(bindings: EmbedBindings | undefined, data: HostData): Record<string, unknown> {
  return resolveEmbedParams(bindings, data)
}

export type RecordEmbedHostProps = {
  spotId?: string
  context?: HostContext
  data?: HostData
}

export default function RecordEmbedHostWidget({ spotId, context, data }: RecordEmbedHostProps) {
  const t = useT()
  const tRef = React.useRef(t)
  React.useEffect(() => { tRef.current = t }, [t])

  const resolvedSpotId = resolveHostSpotId(spotId, context)
  const recordId = inferRecordId(data, context)
  const hostEntityId = recordId ? getEmbedHostSpot(resolvedSpotId)?.hostEntityId ?? '' : ''
  const hostData = React.useMemo(() => withHostRecordId(data, recordId), [data, recordId])

  const [embeds, setEmbeds] = React.useState<EmbedRow[]>([])
  const [isLoading, setIsLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!hostEntityId || !resolvedSpotId) {
      setEmbeds([])
      setIsLoading(false)
      return
    }
    let cancelled = false
    async function load() {
      setIsLoading(true)
      setLoadError(null)
      try {
        const params = new URLSearchParams({
          spot: resolvedSpotId ?? '',
          hostEntityId,
          enabledOnly: '1',
          pageSize: '20',
        })
        const call = await apiCall<{ items?: EmbedRow[] }>(
          `/api/reports/embeds?${params.toString()}`,
          undefined,
          { fallback: { items: [] } },
        )
        if (cancelled) return
        if (!call.ok) {
          setLoadError(tRef.current('reports.embed.error.load', 'Failed to load embeds.'))
          setEmbeds([])
          return
        }
        setEmbeds(Array.isArray(call.result?.items) ? call.result!.items! : [])
      } catch (err) {
        if (cancelled) return
        setLoadError(err instanceof Error ? err.message : tRef.current('reports.embed.error.load', 'Failed to load embeds.'))
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [hostEntityId, resolvedSpotId])

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-6">
        <Spinner className="size-5" />
      </div>
    )
  }

  if (loadError) {
    return (
      <div className="rounded-md border border-status-error-border bg-status-error-bg px-4 py-3 text-sm text-status-error-text">
        {loadError}
      </div>
    )
  }

  if (embeds.length === 0) return null

  return (
    <section className="space-y-4">
      {embeds.map((embed) => (
        <EmbedCard
          key={embed.id}
          embedId={embed.id}
          artifactType={embed.artifactType}
          artifactId={embed.artifactId}
          paramBindings={embed.paramBindings}
          displayTitle={embed.displayTitle}
          hostData={hostData}
        />
      ))}
    </section>
  )
}

export type EmbedCardProps = {
  /** Saved embed row id; sent with the run so the server validates the record-field bindings. */
  embedId?: string
  artifactType: 'report' | 'dashboard'
  artifactId: string
  paramBindings: EmbedBindings
  displayTitle: string | null
  hostData: unknown
  /** Render without the card frame, for hosts that already frame it (dashboard tiles). */
  bare?: boolean
  /** Re-runs the artifact whenever it changes. */
  refreshToken?: number
  onRunningChange?: (running: boolean) => void
}

/**
 * One embed rendered against a host record. Also used by the configurator
 * preview and the home-dashboard "Report" widget.
 */
export function EmbedCard({ embedId, artifactType, artifactId, paramBindings, displayTitle, hostData, bare = false, refreshToken = 0, onRunningChange }: EmbedCardProps) {
  const t = useT()
  const tRef = React.useRef(t)
  React.useEffect(() => { tRef.current = t }, [t])
  const onRunningChangeRef = React.useRef(onRunningChange)
  React.useEffect(() => { onRunningChangeRef.current = onRunningChange }, [onRunningChange])

  const params = React.useMemo(() => resolveEmbedParams(paramBindings, hostData), [paramBindings, hostData])
  const paramsKey = JSON.stringify(params)
  const missingBindings = React.useMemo(() => findMissingEmbedBindings(paramBindings, hostData), [paramBindings, hostData])
  const missingKey = missingBindings.join(',')
  const [result, setResult] = React.useState<ReportRunResponse | DashboardRunResponse | null>(null)
  const [definition, setDefinition] = React.useState<ReportDefinition | null>(null)
  const [artifactName, setArtifactName] = React.useState<string | null>(null)
  const [isRunning, setIsRunning] = React.useState(true)
  const [runError, setRunError] = React.useState<string | null>(null)
  const [tooHeavy, setTooHeavy] = React.useState<{ estimateRows: number | null } | null>(null)
  const [backgroundToken, setBackgroundToken] = React.useState(0)

  React.useEffect(() => {
    let cancelled = false
    async function loadArtifact() {
      const listUrl = artifactType === 'dashboard' ? '/api/reports/dashboards' : '/api/reports/reports'
      const call = await apiCall<{ items?: Array<{ name?: string; definition?: ReportDefinition | null }> }>(
        `${listUrl}?id=${encodeURIComponent(artifactId)}&pageSize=1`,
        undefined,
        { fallback: { items: [] } },
      )
      if (cancelled || !call.ok) return
      const item = Array.isArray(call.result?.items) ? call.result!.items![0] : undefined
      setArtifactName(item?.name ?? null)
      setDefinition(item?.definition ?? null)
    }
    loadArtifact().catch(() => undefined)
    return () => { cancelled = true }
  }, [artifactId, artifactType])

  React.useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    const runInBackground = backgroundToken > 0
    if (missingKey) {
      setResult(null)
      setRunError(null)
      setIsRunning(false)
      onRunningChangeRef.current?.(false)
      return
    }
    async function run() {
      setIsRunning(true)
      onRunningChangeRef.current?.(true)
      setRunError(null)
      setTooHeavy(null)
      const url = artifactType === 'dashboard'
        ? `/api/reports/dashboards/${encodeURIComponent(artifactId)}/run`
        : `/api/reports/reports/${encodeURIComponent(artifactId)}/run`
      try {
        const call = await apiCall<ReportRunResponse | DashboardRunResponse>(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            params: JSON.parse(paramsKey) as Record<string, unknown>,
            mode: runInBackground && artifactType === 'report' ? 'async' : 'sync',
            tier: 'interactive',
            ...(embedId ? { embedId } : {}),
          }),
          signal: controller.signal,
        })
        if (cancelled) return
        if (!call.ok) {
          const code = (call.result as { error?: { code?: string } } | null)?.error?.code
          const known = runErrorMessage(readRunError(call.result), tRef.current)
          setRunError(code === 'REPORT_FIELD_ACL_DENIED'
            ? tRef.current('reports.embed.error.fieldAcl', 'Insufficient access to render this embed.')
            : known ?? tRef.current('reports.embed.error.run', 'Failed to render embed.'))
          return
        }
        const body = call.result as ReportRunResponse | null
        const tierMeta = readRunTierMeta(body)
        if (tierMeta.status === 'too_heavy') {
          setTooHeavy({ estimateRows: tierMeta.estimateRows })
          return
        }
        if (body?.mode === 'async' && typeof body.executionId === 'string') {
          const settled = await pollExecution(body.executionId, {
            fetchStatus: async (id) => {
              const status = await apiCall<ExecutionStatusBody>(executionStatusUrl(id), { signal: controller.signal })
              return { ok: status.ok, body: status.result ?? null }
            },
            fetchResult: async (id) => {
              const page = await apiCall<ExecutionResultPage>(executionResultUrl(id), { signal: controller.signal })
              return page.ok && Array.isArray(page.result?.rows) ? page.result!.rows! : null
            },
            sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
            isCancelled: () => cancelled,
          })
          if (cancelled || settled.status === 'aborted') return
          if (settled.status !== 'completed') {
            setRunError(tRef.current('reports.embed.error.run', 'Failed to render embed.'))
            return
          }
          setResult({ mode: 'sync', rows: settled.rows, total: settled.rowCount ?? settled.rows.length })
          return
        }
        setResult(call.result ?? null)
      } catch (err) {
        if (cancelled || controller.signal.aborted) return
        setRunError(err instanceof Error ? err.message : tRef.current('reports.embed.error.run', 'Failed to render embed.'))
      } finally {
        if (!cancelled) {
          setIsRunning(false)
          onRunningChangeRef.current?.(false)
        }
      }
    }
    run()
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [artifactId, artifactType, embedId, missingKey, paramsKey, refreshToken, backgroundToken])

  const title = displayTitle || artifactName || t('reports.embed.fallbackTitle', 'Embedded report')
  const openHref = artifactType === 'dashboard'
    ? `/backend/reports/dashboards/${encodeURIComponent(artifactId)}`
    : `/backend/reports/${encodeURIComponent(artifactId)}`

  return (
    <article className={bare ? undefined : 'rounded-md border border-border bg-card p-4'}>
      <header className="mb-3 flex items-center justify-between gap-3">
        <h3 className="text-sm font-medium text-foreground">{title}</h3>
        <Link href={openHref} className="text-xs text-muted-foreground hover:text-foreground hover:underline">
          {artifactType === 'dashboard'
            ? t('reports.embed.openDashboard', 'Open dashboard')
            : t('reports.embed.openReport', 'Open report')}
        </Link>
      </header>
      {missingBindings.length > 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="reports-embed-binding-missing">
          {t('reports.embed.bindingMissing', 'This record has no value for: {parameters}.', {
            parameters: missingBindings.join(', '),
          })}
        </p>
      ) : isRunning ? (
        <div className="flex items-center justify-center py-6">
          <Spinner className="size-5" />
        </div>
      ) : tooHeavy ? (
        <Alert status="warning" size="sm" data-testid="reports-embed-too-heavy">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {tooHeavy.estimateRows
                ? t('reports.tiers.tooHeavyEstimate', 'This report is too heavy to show here (~{rows} records).', { rows: formatEstimate(tooHeavy.estimateRows) ?? '' })
                : t('reports.tiers.tooHeavy', 'This report is too heavy to show here.')}
            </span>
            {artifactType === 'report' ? (
              <Button type="button" size="sm" variant="outline" onClick={() => setBackgroundToken((value) => value + 1)}>
                {t('reports.tiers.runInBackground', 'Run in background')}
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : runError ? (
        <div className="rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-sm text-status-warning-text">
          {runError}
        </div>
      ) : (
        <EmbedBody result={result} definition={definition} />
      )}
    </article>
  )
}

function EmbedBody({ result, definition }: { result: ReportRunResponse | DashboardRunResponse | null; definition: ReportDefinition | null }) {
  const t = useT()
  if (!result) {
    return <p className="text-sm text-muted-foreground">{t('reports.embed.empty', 'No data.')}</p>
  }
  if ('rows' in result && Array.isArray(result.rows)) {
    return <ReportResultView rows={result.rows} meta={readRunMeta(result.meta)} definition={definition} />
  }
  const tiles = 'tiles' in result && Array.isArray(result.tiles) ? result.tiles : []
  if (tiles.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('reports.embed.empty', 'No data.')}</p>
  }
  return (
    <div className="space-y-3">
      {tiles.map((tile) => {
        const status = tile.status ?? (tile.error ? (tile.error.code === 'forbidden' ? 'forbidden' : 'error') : 'ok')
        if (status !== 'ok') {
          return (
            <div key={tile.tileId} className="rounded-md border border-status-warning-border bg-status-warning-bg px-3 py-2 text-sm text-status-warning-text">
              {status === 'forbidden'
                ? t('reports.run.errors.forbidden', 'You do not have access to this report.')
                : status === 'too_heavy'
                  ? t('reports.tiers.tooHeavy', 'This report is too heavy to show here.')
                  : tile.error?.message ?? t('reports.embed.error.run', 'Failed to render embed.')}
            </div>
          )
        }
        if (tile.kind === 'text') return null
        if (tile.kind === 'metric' && tile.metric) return <MetricTileView key={tile.tileId} metric={tile.metric as MetricView} />
        if (tile.kind === 'gauge' && tile.gauge) return <GaugeTileView key={tile.tileId} gauge={tile.gauge as GaugeView} />
        return <ReportResultView key={tile.tileId} rows={tile.rows ?? []} meta={readRunMeta(tile.meta)} />
      })}
    </div>
  )
}

export type { EmbedRow }
export { resolveParams, inferRecordId, SPOT_TO_ENTITY }
export type { ChartSpec }
