import type { ModuleInjectionTable, ModuleInjectionSlot } from '@open-mercato/shared/modules/widgets/injection'

/**
 * Reports module injection table — record-page embed hosts.
 *
 * One host widget per placement the host modules declare in their
 * `extension-points.ts` (`reportEmbedHosts`):
 *
 * - `after-header` → `reports.injection.record-embed-host` (also renders the
 *   "Customise analytics" entry point for `reports.embed.manage`)
 * - `tab`          → `reports.injection.record-embed-tab`, an "Analytics" tab
 * - `sidebar`      → `reports.injection.record-embed-sidebar`
 *
 * Injection tables are static module files, so this table lists the declared
 * placement spots; `__tests__/embed-spots.test.ts` reads the customers, sales
 * and catalog declarations and fails when a declared placement is missing
 * here (or a spot here is not declared).
 */
const afterHeader = (): ModuleInjectionSlot[] => [
  { widgetId: 'reports.injection.record-embed-host', priority: 100 },
]

const analyticsTab = (): ModuleInjectionSlot[] => [
  {
    widgetId: 'reports.injection.record-embed-tab',
    kind: 'tab',
    groupId: 'reports-analytics',
    groupLabel: 'reports.embed.analyticsTab',
    icon: 'bar-chart-3',
    priority: -40,
  },
]

const sidebar = (): ModuleInjectionSlot[] => [
  { widgetId: 'reports.injection.record-embed-sidebar', kind: 'stack', priority: -10 },
]

export const injectionTable: ModuleInjectionTable = {
  'detail:customers.person:after-header': afterHeader(),
  'detail:customers.company:after-header': afterHeader(),
  'detail:customers.deal:after-header': afterHeader(),
  'detail:sales.order:after-header': afterHeader(),
  'detail:sales.quote:after-header': afterHeader(),
  'crud-form:catalog.product': afterHeader(),

  'detail:customers.person:tabs': analyticsTab(),
  'detail:customers.company:tabs': analyticsTab(),
  'detail:customers.deal:tabs': analyticsTab(),
  'sales.document.detail.order:tabs': analyticsTab(),
  'sales.document.detail.quote:tabs': analyticsTab(),

  'detail:customers.person:sidebar': sidebar(),
  'detail:customers.company:sidebar': sidebar(),
  'detail:customers.deal:sidebar': sidebar(),
  'sales.document.detail.order:details': sidebar(),
  'sales.document.detail.quote:details': sidebar(),
}

export default injectionTable
