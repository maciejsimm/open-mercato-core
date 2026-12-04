import type { EntityManager } from '@mikro-orm/postgresql'
import { hasAnyReportFeature } from './feature-access'
import type { Dataset } from '@open-mercato/shared/modules/reports/dsl'
import type { ReportsAccess } from './access'
import { isSnapshotDatasetId } from './snapshots'

/**
 * Request scope for datasets that live in the database rather than in code
 * (snapshot datasets, spec 8). Without it only registered datasets resolve.
 */
export type DatasetScope = { em: EntityManager; access: ReportsAccess }

export type DatasetSource = {
  list(): Dataset[]
  get(id: string): Dataset | undefined
  ids(): string[]
}

let cachedSource: DatasetSource | null = null

/**
 * Override the source (used by tests). Pass `null` to fall back to the
 * generated registry.
 */
export function __setDatasetSource(source: DatasetSource | null): void {
  cachedSource = source
}

async function resolveSource(): Promise<DatasetSource> {
  if (cachedSource) return cachedSource
  const mod = (await import('@/.mercato/generated/reports-datasets.generated')) as {
    allReportsDatasets: Dataset[]
    getReportsDataset: (id: string) => Dataset | undefined
    getReportsDatasetIds: () => string[]
  }
  return {
    list: () => mod.allReportsDatasets,
    get: (id) => mod.getReportsDataset(id),
    ids: () => mod.getReportsDatasetIds(),
  }
}

/** Every registered dataset, unfiltered (system paths: cache invalidation, validation). */
export async function listAllDatasets(): Promise<Dataset[]> {
  const src = await resolveSource()
  return src.list()
}

/**
 * Load every dataset visible to a user with `userFeatures`.
 * Filters by `dataset.requiredFeatures` (any-of). Datasets with no
 * required features are visible to everyone.
 */
export async function listVisibleDatasets(userFeatures: ReadonlySet<string>, scope?: DatasetScope): Promise<Dataset[]> {
  const src = await resolveSource()
  const registered = src.list().filter((d) => isDatasetVisible(d, userFeatures))
  if (!scope) return registered
  const { listSnapshotDatasets } = await import('./snapshot-datasets')
  return [...registered, ...(await listSnapshotDatasets(userFeatures, scope))]
}

/**
 * Resolve a single dataset by id, returning undefined when the user is
 * not allowed to see it (404-ish; the caller decides on the response shape).
 */
export async function loadDataset(
  id: string,
  userFeatures: ReadonlySet<string>,
  scope?: DatasetScope,
): Promise<Dataset | undefined> {
  if (isSnapshotDatasetId(id)) {
    if (!scope) return undefined
    const { resolveSnapshotDataset } = await import('./snapshot-datasets')
    return resolveSnapshotDataset(id, userFeatures, scope)
  }
  const src = await resolveSource()
  const ds = src.get(id)
  if (!ds) return undefined
  return isDatasetVisible(ds, userFeatures) ? ds : undefined
}

export function isDatasetVisible(dataset: Dataset, userFeatures: ReadonlySet<string>): boolean {
  const required = dataset.requiredFeatures
  if (!required?.length) return true
  return hasAnyReportFeature(userFeatures, required)
}
