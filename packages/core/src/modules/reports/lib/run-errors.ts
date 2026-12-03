import { NextResponse } from 'next/server'
import { ParameterError } from './parameters'
import { UnsupportedFilterError } from './query-translator'

export type RunErrorBody = {
  error: { code: string; message: string; parameter?: string; parameters?: string[] }
}

/**
 * Classify a user error raised while preparing or running a report.
 * Returns null for anything else (which stays a 500).
 */
export function classifyRunError(err: unknown): RunErrorBody | null {
  if (err instanceof ParameterError) {
    const missing = err.reason === 'required parameter missing'
    return {
      error: {
        code: missing ? 'parameter_required' : 'parameter_invalid',
        message: missing ? `Parameter '${err.parameter}' is required` : `Parameter '${err.parameter}' is invalid: ${err.reason}`,
        parameter: err.parameter,
      },
    }
  }
  if (err instanceof UnsupportedFilterError) {
    return { error: { code: 'unsupported_filter', message: err.message } }
  }
  return null
}

/** `400` response for a user error, or null when the error is not one. */
export function runErrorResponse(err: unknown): Response | null {
  const body = classifyRunError(err)
  return body ? NextResponse.json(body, { status: 400 }) : null
}

export function embedBindingMissingResponse(parameters: string[]): Response {
  return NextResponse.json(
    {
      error: {
        code: 'embed_binding_missing',
        message: 'The host record has no value for a bound parameter; the embed does not run',
        parameters,
      },
    },
    { status: 400 },
  )
}
