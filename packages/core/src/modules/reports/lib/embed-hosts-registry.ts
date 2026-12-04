import type { ReportEmbedHostDeclaration } from '@open-mercato/shared/modules/reports/embed-hosts'
import { buildEmbedHostList, type EmbedHostSpot } from './embed-spots'

/**
 * Server-side reader of the generated report embed host registry
 * (`reports-embed-hosts.generated.ts`, collected from every module's
 * `extension-points.ts` `reportEmbedHosts`). Mirrors `datasets-registry.ts`:
 * the generated module is imported lazily and tests swap the source.
 */

let overrideDeclarations: readonly ReportEmbedHostDeclaration[] | null = null
let cachedHosts: EmbedHostSpot[] | null = null

/** Test seam: replace the declarations. Pass `null` to fall back to the generated registry. */
export function __setEmbedHostDeclarations(declarations: readonly ReportEmbedHostDeclaration[] | null): void {
  overrideDeclarations = declarations
  cachedHosts = null
}

async function loadDeclarations(): Promise<readonly ReportEmbedHostDeclaration[]> {
  if (overrideDeclarations) return overrideDeclarations
  const mod = (await import('@/.mercato/generated/reports-embed-hosts.generated')) as {
    allReportEmbedHosts?: ReportEmbedHostDeclaration[]
  }
  return Array.isArray(mod.allReportEmbedHosts) ? mod.allReportEmbedHosts : []
}

/** Every declared host, normalized. */
export async function listEmbedHosts(): Promise<EmbedHostSpot[]> {
  if (cachedHosts && !overrideDeclarations) return cachedHosts
  const hosts = buildEmbedHostList(await loadDeclarations())
  if (!overrideDeclarations) cachedHosts = hosts
  return hosts
}
