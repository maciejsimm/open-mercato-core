import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import RecordEmbedTabWidget from './widget.client'

/**
 * Record-page embeds, `tab` placement (reports record-page embeds spec §2).
 * Mapped to the host modules' declared `tab` spots in `widgets/injection-table.ts`.
 */
const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'reports.injection.record-embed-tab',
    title: 'Reports analytics tab',
    description: 'Analytics tab on record detail pages: the report / dashboard embeds placed in the tab, plus the customise entry point.',
    features: ['reports.view'],
    priority: 100,
    enabled: true,
  },
  Widget: RecordEmbedTabWidget,
}

export default widget
