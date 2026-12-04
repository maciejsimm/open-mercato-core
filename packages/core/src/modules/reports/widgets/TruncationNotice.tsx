"use client"

import * as React from 'react'
import { useOptionalLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { readTruncation } from './run-result'

/** Warning shown when an aggregated result covers only the first `meta.cap` records. */
export function TruncationNotice({ meta, className }: { meta: unknown; className?: string }) {
  const t = useT()
  const locale = useOptionalLocale() ?? 'en'
  const { truncated, cap } = readTruncation(meta)
  if (!truncated) return null
  const message = cap != null
    ? t('reports.run.truncated', 'Totals cover the first {cap} records.', {
        cap: new Intl.NumberFormat(locale).format(cap),
      })
    : t('reports.run.truncatedNoCap', 'Totals cover only part of the records.')
  return (
    <Alert status="warning" size="sm" className={className} data-testid="reports-truncation-notice">
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}

export default TruncationNotice
