import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import RecordEmbedSidebarWidget from './widget.client'

/**
 * Record-page embeds, `sidebar` placement (reports record-page embeds spec §2).
 * Mapped to the host modules' declared `sidebar` spots in `widgets/injection-table.ts`.
 */
const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'reports.injection.record-embed-sidebar',
    title: 'Reports sidebar embeds',
    description: 'Report / dashboard embeds placed in the record page sidebar.',
    features: ['reports.view'],
    priority: 100,
    enabled: true,
  },
  Widget: RecordEmbedSidebarWidget,
}

export default widget
