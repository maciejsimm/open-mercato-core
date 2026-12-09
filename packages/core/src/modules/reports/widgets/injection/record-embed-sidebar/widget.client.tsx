"use client"

import * as React from 'react'
import { RecordEmbedPlacementHost, type RecordEmbedHostProps } from '../record-embed-host/widget.client'

export default function RecordEmbedSidebarWidget(props: RecordEmbedHostProps) {
  return <RecordEmbedPlacementHost {...props} placement="sidebar" />
}
