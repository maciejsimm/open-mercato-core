/**
 * Client helpers shared by every surface that renders a report run
 * (builder, dashboards, record embeds, home-dashboard widget): FK label
 * maps, truncation flags, run error codes and async-execution polling.
 */

export type RunTruncation = { truncated: boolean; cap: number | null }

/** Flat `id → label` map the server returns in `meta.fkLabels`. */
export function readFkLabels(meta: unknown): Record<string, string> | undefined {
  if (!meta || typeof meta !== 'object') return undefined
  const raw = (meta as { fkLabels?: unknown }).fkLabels
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') out[key] = value
  }
  return Object.keys(out).length ? out : undefined
}

export function readTruncation(meta: unknown): RunTruncation {
  if (!meta || typeof meta !== 'object') return { truncated: false, cap: null }
  const record = meta as { truncated?: unknown; cap?: unknown }
  return {
    truncated: record.truncated === true,
    cap: typeof record.cap === 'number' && Number.isFinite(record.cap) ? record.cap : null,
  }
}

export const RUN_ERROR_CODES = [
  'parameter_required',
  'unsupported_filter',
  'embed_binding_missing',
  'forbidden',
  'dataset_not_aggregatable',
  'field_not_aggregatable',
  'query_blocked',
  'report_timeout',
  'report_cancelled',
] as const
export type RunErrorCode = (typeof RUN_ERROR_CODES)[number]

export type RunError = { code: RunErrorCode | null; message: string | null; parameter: string | null }

/** Read `{ error: { code, message, parameter } }` from a failed run body. */
export function readRunError(body: unknown): RunError {
  const error = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined
  if (!error || typeof error !== 'object') return { code: null, message: null, parameter: null }
  const record = error as { code?: unknown; message?: unknown; parameter?: unknown; parameters?: unknown }
  const code = typeof record.code === 'string' && (RUN_ERROR_CODES as readonly string[]).includes(record.code)
    ? (record.code as RunErrorCode)
    : null
  const parameter = typeof record.parameter === 'string'
    ? record.parameter
    : Array.isArray(record.parameters)
      ? record.parameters.filter((p): p is string => typeof p === 'string').join(', ') || null
      : null
  return { code, message: typeof record.message === 'string' ? record.message : null, parameter }
}

type Translate = (key: string, fallback: string, vars?: Record<string, string | number>) => string

/** Friendly translated message for a known run error code; null for unknown codes. */
export function runErrorMessage(error: RunError, t: Translate): string | null {
  switch (error.code) {
    case 'parameter_required':
      return t('reports.run.errors.parameterRequired', 'Enter a value for the parameter "{parameter}" and run again.', {
        parameter: error.parameter ?? '',
      })
    case 'unsupported_filter':
      return t('reports.run.errors.unsupportedFilter', 'This report uses a filter that cannot be run yet. Edit the filters and try again.')
    case 'embed_binding_missing':
      return t('reports.run.errors.embedBindingMissing', 'This record has no value for the report parameter "{parameter}".', {
        parameter: error.parameter ?? '',
      })
    case 'forbidden':
      return t('reports.run.errors.forbidden', 'You do not have access to this report.')
    case 'dataset_not_aggregatable':
      return t('reports.run.errors.datasetNotAggregatable', 'This data source cannot be summarized safely. Use a list report instead.')
    case 'field_not_aggregatable':
      return t('reports.run.errors.fieldNotAggregatable', 'Some fields in this report cannot be grouped or summarized. Remove them and try again.')
    case 'query_blocked':
      return t('reports.run.errors.queryBlocked', 'This report was blocked by an access rule.')
    case 'report_timeout':
      return t('reports.run.errors.timeout', 'This report took too long. Add filters to narrow it down, or run it in the background.')
    case 'report_cancelled':
      return t('reports.run.errors.cancelled', 'The report run was cancelled.')
    default:
      return null
  }
}

/** Poll delay before attempt `n` (0-based): 2 s, 4 s, 6 s, 8 s, then 10 s. */
export function pollDelayMs(attempt: number): number {
  return Math.min(10_000, 2_000 * (Math.max(0, attempt) + 1))
}

export type ExecutionStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export type ExecutionPollResult =
  | { status: 'completed'; rows: Record<string, unknown>[]; rowCount: number | null }
  | { status: 'failed' | 'cancelled'; error: string | null }
  | { status: 'aborted' }

export type ExecutionStatusBody = {
  status?: ExecutionStatus
  rows?: Record<string, unknown>[]
  rowCount?: number | null
  error?: string | null
}

export type PollDeps = {
  fetchStatus: (executionId: string) => Promise<{ ok: boolean; body: ExecutionStatusBody | null }>
  sleep: (ms: number) => Promise<void>
  isCancelled: () => boolean
  onAttempt?: (attempt: number) => void
  /** Give up after this many attempts (defaults to 180 ≈ 30 min). */
  maxAttempts?: number
}

/** Poll an async execution until it settles, is cancelled, or runs out of attempts. */
export async function pollExecution(executionId: string, deps: PollDeps): Promise<ExecutionPollResult> {
  const maxAttempts = deps.maxAttempts ?? 180
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    await deps.sleep(pollDelayMs(attempt))
    if (deps.isCancelled()) return { status: 'aborted' }
    deps.onAttempt?.(attempt)
    const { ok, body } = await deps.fetchStatus(executionId)
    if (deps.isCancelled()) return { status: 'aborted' }
    if (!ok || !body) continue
    if (body.status === 'completed') {
      return {
        status: 'completed',
        rows: Array.isArray(body.rows) ? body.rows : [],
        rowCount: typeof body.rowCount === 'number' ? body.rowCount : null,
      }
    }
    if (body.status === 'failed' || body.status === 'cancelled') {
      return { status: body.status, error: body.error ?? null }
    }
  }
  return { status: 'failed', error: null }
}

export function executionStatusUrl(executionId: string): string {
  return `/api/reports/executions/${encodeURIComponent(executionId)}?include=rows`
}
