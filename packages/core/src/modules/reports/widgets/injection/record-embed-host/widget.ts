import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import RecordEmbedHostWidget from './widget.client'

/**
 * Record-page embeds, `after-header` placement (spec F17 + record-page embeds
 * spec). Loads the spot's embeds in one batched call to
 * `GET /api/reports/embeds/render`, evaluates visibility conditions on the
 * loaded record, and renders lazy cards (run on scroll-in / expand, in the
 * `interactive` tier). Users with `reports.embed.manage` get the
 * "Customise analytics" configurator here.
 *
 * Hosts are declared by modules in `extension-points.ts`
 * (`reportEmbedHosts`); the `tab` and `sidebar` placements are rendered by
 * `record-embed-tab` / `record-embed-sidebar`.
 */
const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'reports.injection.record-embed-host',
    title: 'Reports record embed host',
    description:
      'Renders the reports / dashboards configured for the current record page (after the header) and the in-page "Customise analytics" configurator.',
    features: ['reports.view'],
    priority: 100,
    enabled: true,
  },
  Widget: RecordEmbedHostWidget,
}

export default widget
