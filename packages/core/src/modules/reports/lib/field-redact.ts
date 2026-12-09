import { hasAnyReportFeature } from './feature-access'
import { AuthoringError, computedFieldPaths, expandFieldRef, summaryFormulasOf } from './authoring'
import {
  measureAlias,
  type Dataset,
  type DatasetField,
  type DatasetFieldAclMap,
  type FilterExpr,
  type MeasureExpr,
  type ReportDefinition,
  type Sort,
} from '@open-mercato/shared/modules/reports/dsl'

export type FieldAclDecision = {
  field: string
  allowed: boolean
  missingFeatures: string[]
}

export type RedactedDataset = Dataset & {
  /** The subset of `fields` the user is allowed to see. */
  visibleFields: DatasetField[]
  /** Field paths the user cannot see, by path string. */
  hiddenFieldPaths: string[]
}

export class FieldAclDeniedError extends Error {
  code = 'REPORT_FIELD_ACL_DENIED' as const
  fields: string[]
  constructor(fields: string[]) {
    super(`Field-level ACL denied for: ${fields.join(', ')}`)
    this.fields = fields
  }
}

/** Decide if a single field path is visible to a user with `userFeatures`. */
export function isFieldVisible(
  fieldPath: string,
  acl: DatasetFieldAclMap | undefined,
  userFeatures: ReadonlySet<string>,
): FieldAclDecision {
  const required = acl?.[fieldPath]
  if (!required?.length) return { field: fieldPath, allowed: true, missingFeatures: [] }
  const hasAny = hasAnyReportFeature(userFeatures, required)
  return {
    field: fieldPath,
    allowed: hasAny,
    missingFeatures: hasAny ? [] : [...required],
  }
}


/**
 * Step 1: builder-load enforcement.
 * Returns a copy of the dataset with hidden fields stripped.
 */
export function redactDatasetFields(
  dataset: Dataset,
  userFeatures: ReadonlySet<string>,
): RedactedDataset {
  const visibleFields: DatasetField[] = []
  const hiddenFieldPaths: string[] = []
  for (const field of dataset.fields) {
    const decision = isFieldVisible(field.key, dataset.fieldAcl, userFeatures)
    if (decision.allowed) {
      visibleFields.push(field)
    } else {
      hiddenFieldPaths.push(field.key)
    }
  }
  return {
    ...dataset,
    fields: visibleFields,
    visibleFields,
    hiddenFieldPaths,
  }
}

function collectFilterFieldRefs(filter: FilterExpr, into: Set<string>): void {
  if (filter.kind === 'group') {
    for (const child of filter.children) collectFilterFieldRefs(child, into)
    return
  }
  into.add(filter.field)
}

function collectMeasureFieldRefs(measures: MeasureExpr[] | undefined, into: Set<string>): void {
  if (!measures) return
  for (const m of measures) into.add(m.field)
}

function collectSortFieldRefs(sort: Sort[] | undefined, into: Set<string>): void {
  if (!sort) return
  for (const s of sort) into.add(s.field)
}

/**
 * Collect every field path referenced by a report definition. Used by
 * step-2 (save) and step-3 (run) enforcement to prove the definition does
 * not touch any field the running user cannot see.
 */
export function collectReferencedFieldPaths(def: ReportDefinition): string[] {
  const out = new Set<string>()
  for (const f of def.filters) collectFilterFieldRefs(f, out)
  switch (def.type) {
    case 'flat_list':
      for (const f of def.fields) out.add(f)
      collectSortFieldRefs(def.sort, out)
      break
    case 'grouped':
      for (const f of def.fields) out.add(f)
      for (const g of def.groupBy) out.add(g)
      collectMeasureFieldRefs(def.measures, out)
      collectSortFieldRefs(def.sort, out)
      break
    case 'pivot':
      for (const r of def.rows) out.add(r)
      for (const c of def.cols) out.add(c)
      out.add(def.value.field)
      break
    case 'chart':
      // With groupBy the X field is a group key, or a measure alias on a scatter (not a dataset field).
      if (def.chart?.xField && !def.groupBy?.length) out.add(def.chart.xField)
      if (def.groupBy) for (const g of def.groupBy) out.add(g)
      collectMeasureFieldRefs(def.measures, out)
      // yFields are measure aliases (not dataset fields) — the underlying
      // dataset fields are already pulled in via def.measures above.
      break
    case 'summary':
      collectMeasureFieldRefs(def.measures, out)
      break
  }
  // Computed columns (buckets, formulas) resolve to the dataset fields they read.
  const expanded = new Set<string>()
  for (const ref of out) expandFieldRef(def, ref).forEach((path) => expanded.add(path))
  for (const path of computedFieldPaths(def)) expanded.add(path)
  return [...expanded]
}

function computedAliasesOf(definition: ReportDefinition): string[] {
  const summary = 'summaryFormulas' in definition ? definition.summaryFormulas ?? [] : []
  return [
    ...(definition.buckets ?? []).map((bucket) => bucket.alias),
    ...(definition.formulas ?? []).map((formula) => formula.alias),
    ...summary.map((formula) => formula.alias),
  ]
}

function measuresOf(definition: ReportDefinition): MeasureExpr[] {
  if (definition.type === 'pivot') return [definition.value]
  if (definition.type === 'grouped' || definition.type === 'chart' || definition.type === 'summary') return definition.measures ?? []
  return []
}

/**
 * Every field a definition references must be declared: a dataset field, a
 * `<joinId>.<field>` of a declared join whose dataset declares the field, or
 * (sort only) a measure / summary formula alias. The dataset is the
 * reporting facade: without this, filters and sorts reached any column of
 * the table (`description`, `organization_id`, an encrypted snapshot's
 * search tokens), past the field ACL that only knows declared fields.
 * Throws `AuthoringError('unknown_field')` (400).
 */
export function assertKnownFieldRefs(
  definition: ReportDefinition,
  dataset: Dataset,
  joinedDatasets: Readonly<Record<string, Dataset>> = {},
): void {
  const declared = new Set(dataset.fields.map((field) => field.key))
  const joins = new Map((dataset.joins ?? []).map((join) => [join.id, join]))
  const known = (path: string): boolean => {
    if (path === '*' || path === '' || declared.has(path)) return true
    const dot = path.indexOf('.')
    if (dot <= 0) return false
    const join = joins.get(path.slice(0, dot))
    const target = join ? joinedDatasets[join.dataset] : undefined
    return Boolean(target?.fields.some((field) => field.key === path.slice(dot + 1)))
  }
  const outputAliases = new Set<string>([
    ...measuresOf(definition).map((measure) => measureAlias(measure)),
    ...summaryFormulasOf(definition).map((formula) => formula.alias),
  ])
  const sortRefs = new Set(('sort' in definition ? definition.sort ?? [] : []).map((entry) => entry.field))
  const unknown = collectReferencedFieldPaths(definition).filter(
    (path) => !known(path) && !(sortRefs.has(path) && outputAliases.has(path)),
  )
  if (unknown.length) {
    throw new AuthoringError('unknown_field', `Unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`)
  }
}

/**
 * Steps 2 + 3: save + run enforcement.
 * Throws `FieldAclDeniedError` if the definition references any field the
 * user cannot see in the redacted dataset. This is the only point at which
 * aggregations (group-by / pivot / measures) are checked against ACL.
 */
export function validateDefinitionAgainstAcl(
  definition: ReportDefinition,
  dataset: Dataset,
  userFeatures: ReadonlySet<string>,
): void {
  const referenced = new Set(collectReferencedFieldPaths(definition))
  // A computed alias (bucket, row or summary formula) named like a dataset
  // field takes that field's place in the output: it is checked as that
  // field, so it can never surface a value the user may not see.
  for (const alias of computedAliasesOf(definition)) referenced.add(alias)
  const denied: string[] = []
  for (const path of referenced) {
    const decision = isFieldVisible(path, dataset.fieldAcl, userFeatures)
    if (!decision.allowed) denied.push(path)
  }
  if (denied.length) throw new FieldAclDeniedError(denied)
}

/**
 * Convenience helper that wraps `validateDefinitionAgainstAcl` and returns
 * the redacted dataset for downstream consumers (e.g. the API layer that
 * needs both the validated definition and the user-visible field set).
 */
export function redactAndValidate(
  definition: ReportDefinition,
  dataset: Dataset,
  userFeatures: ReadonlySet<string>,
): RedactedDataset {
  validateDefinitionAgainstAcl(definition, dataset, userFeatures)
  return redactDatasetFields(dataset, userFeatures)
}
