"use client"

import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { Button } from '@open-mercato/ui/primitives/button'
import { RowActions, type RowActionItem } from '@open-mercato/ui/backend/RowActions'
import { apiCall, apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import type { FilterDef, FilterValues } from '@open-mercato/ui/backend/FilterBar'
import { Folder, FolderLock, FolderPlus, Share2, Plus, ChevronRight, ChevronDown } from 'lucide-react'
import { NewFolderDialog, type NewFolderParent } from '../components/NewFolderDialog'
import { ShareFolderDialog } from '../components/ShareFolderDialog'
import { MoveToFolderDialog } from '../components/MoveToFolderDialog'
import { RenameFolderDialog } from '../components/RenameFolderDialog'
import { folderMoveTargets, orderFolderTree, reportMoveTargets, type FolderTreeEntry, folderDisplayName } from '../lib/folder-tree'
import { cn } from '@open-mercato/shared/lib/utils'
import { datasetDisplayLabel } from '../lib/snapshots'

type ReportType = 'flat_list' | 'grouped' | 'pivot' | 'chart' | 'summary'

type FolderRow = {
  id: string
  parentFolderId: string | null
  kind: 'private' | 'public'
  ownerUserId: string | null
  ownedByViewer: boolean
  ownerLabel?: string | null
  name: string
  position: number
  permission: 'view' | 'edit'
  canShare?: boolean
}

type ReportRow = {
  id: string
  name: string
  description: string | null
  type: ReportType
  datasetId: string
  folderId: string
  ownerUserId: string
  visibility: 'private' | 'public'
  permission: 'view' | 'edit'
  definition?: { type?: ReportType } & Record<string, unknown> | null
  parameters?: unknown[]
  lastExecutedAt: string | null
  updatedAt: string | null
}

type FolderDeleteConflict = { code?: string; activeSchedules?: number; activeSnapshots?: number }

/** The server's error message when it sent one, else the fallback. */
function errorMessage(result: unknown, fallback: string): string {
  const error = result && typeof result === 'object' ? (result as { error?: unknown }).error : null
  return typeof error === 'string' && error.trim() ? error : fallback
}

type FolderGroupKey = 'mine' | 'public' | 'shared'

type FolderGroup = {
  key: FolderGroupKey
  labelKey: string
  fallback: string
  icon: React.ReactNode
  items: Array<FolderTreeEntry<FolderRow>>
}

type FoldersResponse = { items?: FolderRow[] }
type ReportsResponse = {
  items?: ReportRow[]
  total?: number
  page?: number
  totalPages?: number
}

const REPORT_TYPES: ReportType[] = ['flat_list', 'grouped', 'pivot', 'chart', 'summary']

function formatDate(value: string | null | undefined, fallback: string): string {
  if (!value) return fallback
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return fallback
  return date.toLocaleString()
}

function groupFolders(folders: FolderRow[]): FolderGroup[] {
  const mine: FolderRow[] = []
  const publicFolders: FolderRow[] = []
  const shared: FolderRow[] = []
  for (const folder of folders) {
    if (folder.kind === 'private') {
      if (folder.ownedByViewer) mine.push(folder)
      else shared.push(folder)
    } else {
      publicFolders.push(folder)
    }
  }
  return [
    {
      key: 'mine',
      labelKey: 'reports.list.folders.privateRoot',
      fallback: 'My Reports',
      icon: <FolderLock className="size-4" aria-hidden />,
      items: orderFolderTree(mine),
    },
    {
      key: 'public',
      labelKey: 'reports.list.folders.publicRoot',
      fallback: 'Public',
      icon: <Folder className="size-4" aria-hidden />,
      items: orderFolderTree(publicFolders),
    },
    {
      key: 'shared',
      labelKey: 'reports.list.folders.sharedRoot',
      fallback: 'Shared with me',
      icon: <Share2 className="size-4" aria-hidden />,
      items: orderFolderTree(shared),
    },
  ]
}

type FolderNavigatorProps = {
  groups: FolderGroup[]
  selectedFolderId: string | null
  onSelect: (folderId: string | null) => void
  onCreateFolder: () => void
  onShareFolder: (folder: FolderRow) => void
  onRenameFolder: (folder: FolderRow) => void
  onMoveFolder: (folder: FolderRow) => void
  onDeleteFolder: (folder: FolderRow) => void
  isLoading: boolean
  t: ReturnType<typeof useT>
}

function FolderNavigator({
  groups,
  selectedFolderId,
  onSelect,
  onCreateFolder,
  onShareFolder,
  onRenameFolder,
  onMoveFolder,
  onDeleteFolder,
  isLoading,
  t,
}: FolderNavigatorProps) {
  const [openGroups, setOpenGroups] = React.useState<Record<FolderGroupKey, boolean>>({
    mine: true,
    public: true,
    shared: true,
  })
  const toggleGroup = React.useCallback((key: FolderGroupKey) => {
    setOpenGroups((prev) => ({ ...prev, [key]: !prev[key] }))
  }, [])

  return (
    <aside className="w-full shrink-0 rounded-md border border-border bg-card p-3 lg:w-72">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-overline text-muted-foreground">{t('reports.list.folders.title', 'Folders')}</h2>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 gap-1 px-2"
          onClick={onCreateFolder}
          aria-label={t('reports.list.folders.create.title', 'New folder')}
        >
          <FolderPlus className="size-4" aria-hidden />
          <span className="text-xs">{t('reports.list.folders.create.button', 'New')}</span>
        </Button>
      </div>
      <Button
        type="button"
        variant={selectedFolderId === null ? 'secondary' : 'ghost'}
        size="sm"
        className="mb-3 w-full justify-start"
        onClick={() => onSelect(null)}
      >
        {t('reports.list.folders.allReports', 'All reports')}
      </Button>
      <nav aria-label={t('reports.list.folders.title', 'Folders')} className="flex flex-col gap-3">
        {isLoading ? (
          <p className="px-2 text-sm text-muted-foreground">{t('reports.list.folders.loading', 'Loading folders…')}</p>
        ) : (
          groups.map((group) => (
            <div key={group.key} className="space-y-1">
              <Button
                type="button"
                variant="muted"
                size="sm"
                className="h-auto w-full justify-between px-2 py-1"
                onClick={() => toggleGroup(group.key)}
                aria-expanded={openGroups[group.key]}
              >
                <span className="inline-flex items-center gap-2">
                  {group.icon}
                  <span className="text-sm font-medium">{t(group.labelKey, group.fallback)}</span>
                  <span className="text-xs text-muted-foreground">({group.items.length})</span>
                </span>
                {openGroups[group.key] ? (
                  <ChevronDown className="size-4" aria-hidden />
                ) : (
                  <ChevronRight className="size-4" aria-hidden />
                )}
              </Button>
              {openGroups[group.key] ? (
                group.items.length ? (
                  <ul className="space-y-0.5">
                    {group.items.map(({ folder, depth }) => {
                      const isActive = folder.id === selectedFolderId
                      return (
                        <li
                          key={folder.id}
                          className="group flex items-center gap-1"
                          style={depth > 0 ? { paddingLeft: `${depth * 16}px` } : undefined}
                          data-folder-id={folder.id}
                        >
                          <Button
                            type="button"
                            variant={isActive ? 'secondary' : 'ghost'}
                            size="sm"
                            className={cn(
                              'h-auto min-w-0 flex-1 justify-start px-2 py-1 text-left',
                              isActive ? 'font-medium' : 'font-normal',
                            )}
                            onClick={() => onSelect(folder.id)}
                          >
                            <Folder className="size-4 text-muted-foreground" aria-hidden />
                            <span className="truncate">{folderDisplayName(folder)}</span>
                          </Button>
                          {folder.canShare ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 shrink-0 px-2 opacity-60 group-hover:opacity-100 focus-visible:opacity-100"
                              onClick={() => onShareFolder(folder)}
                              aria-label={t('reports.list.folders.share.action', 'Share folder')}
                              title={t('reports.list.folders.share.action', 'Share folder')}
                            >
                              <Share2 className="size-4" aria-hidden />
                            </Button>
                          ) : null}
                          {folder.permission === 'edit' ? (
                            <RowActions
                              items={[
                                { id: 'rename', label: t('reports.list.folders.actions.rename', 'Rename'), onSelect: () => onRenameFolder(folder) },
                                { id: 'move', label: t('reports.list.folders.actions.move', 'Move…'), onSelect: () => onMoveFolder(folder) },
                                { id: 'delete', label: t('reports.list.folders.actions.delete', 'Delete'), destructive: true, onSelect: () => onDeleteFolder(folder) },
                              ]}
                            />
                          ) : null}
                        </li>
                      )
                    })}
                  </ul>
                ) : (
                  <p className="px-2 text-xs text-muted-foreground">{t('reports.list.folders.empty', 'No folders yet')}</p>
                )
              ) : null}
            </div>
          ))
        )}
      </nav>
    </aside>
  )
}

export default function ReportsListPage() {
  const router = useRouter()
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const [folders, setFolders] = React.useState<FolderRow[]>([])
  const [foldersLoading, setFoldersLoading] = React.useState(true)
  const [selectedFolderId, setSelectedFolderId] = React.useState<string | null>(null)

  const [rows, setRows] = React.useState<ReportRow[]>([])
  const [total, setTotal] = React.useState(0)
  const [totalPages, setTotalPages] = React.useState(1)
  const [page, setPage] = React.useState(1)
  const [pageSize] = React.useState(50)
  const [search, setSearch] = React.useState('')
  const [filterValues, setFilterValues] = React.useState<FilterValues>({})
  const [isLoading, setIsLoading] = React.useState(true)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [datasetLabels, setDatasetLabels] = React.useState<Map<string, string>>(new Map())

  React.useEffect(() => {
    let cancelled = false
    apiCall<{ items?: Array<{ id: string; labelKey: string }> }>('/api/reports/datasets', undefined, { fallback: { items: [] } }).then((call) => {
      if (cancelled || !call.ok) return
      const items = Array.isArray(call.result?.items) ? call.result!.items! : []
      setDatasetLabels(new Map(items.map((dataset) => [dataset.id, datasetDisplayLabel(dataset, t)])))
    }).catch(() => {
      // Labels are cosmetic: without them the list falls back to dataset ids.
    })
    return () => {
      cancelled = true
    }
  }, [scopeVersion, t])

  React.useEffect(() => {
    let cancelled = false
    async function loadFolders() {
      setFoldersLoading(true)
      try {
        const fallback: FoldersResponse = { items: [] }
        const call = await apiCall<FoldersResponse>('/api/reports/folders?pageSize=100', undefined, { fallback })
        if (cancelled) return
        if (!call.ok) {
          flash(t('reports.list.error.foldersLoad', 'Failed to load folders.'), 'error')
          setFolders([])
          return
        }
        const items = Array.isArray(call.result?.items) ? call.result.items : []
        setFolders(items)
      } catch (err) {
        if (cancelled) return
        const message = err instanceof Error ? err.message : t('reports.list.error.foldersLoad', 'Failed to load folders.')
        flash(message, 'error')
      } finally {
        if (!cancelled) setFoldersLoading(false)
      }
    }
    loadFolders()
    return () => { cancelled = true }
  }, [scopeVersion, reloadToken, t])

  const groups = React.useMemo(() => groupFolders(folders), [folders])

  const [newFolderOpen, setNewFolderOpen] = React.useState(false)
  const [shareFolder, setShareFolder] = React.useState<{ id: string; name: string } | null>(null)
  const newFolderParent = React.useMemo<NewFolderParent | null>(() => {
    const selected = folders.find((folder) => folder.id === selectedFolderId)
    if (!selected || selected.permission !== 'edit') return null
    return { id: selected.id, name: selected.name, kind: selected.kind }
  }, [folders, selectedFolderId])
  const handleFolderCreated = React.useCallback((folderId: string | null) => {
    setReloadToken((token) => token + 1)
    if (folderId) setSelectedFolderId(folderId)
  }, [])

  const queryParams = React.useMemo(() => {
    const params = new URLSearchParams()
    params.set('page', String(page))
    params.set('pageSize', String(pageSize))
    if (selectedFolderId) params.set('folderId', selectedFolderId)
    const trimmed = search.trim()
    if (trimmed) params.set('q', trimmed)
    const typeFilter = filterValues.type
    if (typeof typeFilter === 'string' && typeFilter.trim()) params.set('type', typeFilter)
    return params.toString()
  }, [filterValues, page, pageSize, search, selectedFolderId])

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setIsLoading(true)
      try {
        const fallback: ReportsResponse = { items: [], total: 0, totalPages: 1 }
        const call = await apiCall<ReportsResponse>(`/api/reports/reports?${queryParams}`, undefined, { fallback })
        if (cancelled) return
        if (!call.ok) {
          flash(t('reports.list.error.load', 'Failed to load reports.'), 'error')
          setRows([])
          setTotal(0)
          setTotalPages(1)
          return
        }
        const payload = call.result ?? fallback
        const items = Array.isArray(payload.items) ? payload.items : []
        setRows(items)
        setTotal(typeof payload.total === 'number' ? payload.total : items.length)
        setTotalPages(typeof payload.totalPages === 'number' ? payload.totalPages : 1)
      } catch (err) {
        if (cancelled) return
        const message = err instanceof Error ? err.message : t('reports.list.error.load', 'Failed to load reports.')
        flash(message, 'error')
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [queryParams, reloadToken, scopeVersion, t])

  const handleRefresh = React.useCallback(() => {
    setReloadToken((token) => token + 1)
  }, [])

  const handleDelete = React.useCallback(
    async (report: ReportRow) => {
      const name = report.name || t('reports.list.deleteFallbackName', 'this report')
      const confirmed = await confirm({
        title: t('reports.list.deleteConfirm', 'Delete report "{name}"?').replace('{name}', name),
        variant: 'destructive',
      })
      if (!confirmed) return
      try {
        await apiCallOrThrow(`/api/reports/reports?id=${encodeURIComponent(report.id)}`, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
        })
        setRows((prev) => prev.filter((row) => row.id !== report.id))
        setTotal((prev) => Math.max(prev - 1, 0))
        flash(t('reports.list.deleteSuccess', 'Report deleted.'), 'success')
        handleRefresh()
      } catch (err) {
        const message = err instanceof Error ? err.message : t('reports.list.deleteError', 'Failed to delete report.')
        flash(message, 'error')
      }
    },
    [confirm, handleRefresh, t],
  )

  const [renameTarget, setRenameTarget] = React.useState<FolderRow | null>(null)
  const [moveFolderTarget, setMoveFolderTarget] = React.useState<FolderRow | null>(null)
  const [moveReportTarget, setMoveReportTarget] = React.useState<ReportRow | null>(null)

  const renameFolder = React.useCallback(async (name: string) => {
    if (!renameTarget) return
    const call = await apiCall('/api/reports/folders', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: renameTarget.id, name }),
    })
    if (!call.ok) {
      flash(errorMessage(call.result, t('reports.list.folders.rename.error', 'Failed to rename folder.')), 'error')
      throw new Error('rename failed')
    }
    flash(t('reports.list.folders.rename.success', 'Folder renamed.'), 'success')
    handleRefresh()
  }, [handleRefresh, renameTarget, t])

  const moveFolder = React.useCallback(async (parentFolderId: string | null) => {
    if (!moveFolderTarget) return
    const call = await apiCall('/api/reports/folders', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: moveFolderTarget.id, parentFolderId }),
    })
    if (!call.ok) {
      flash(errorMessage(call.result, t('reports.list.folders.move.error', 'Failed to move folder.')), 'error')
      throw new Error('move failed')
    }
    flash(t('reports.list.folders.move.success', 'Folder moved.'), 'success')
    handleRefresh()
  }, [handleRefresh, moveFolderTarget, t])

  const moveReport = React.useCallback(async (folderId: string | null) => {
    if (!moveReportTarget || !folderId) return
    const call = await apiCall('/api/reports/reports', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: moveReportTarget.id, folderId }),
    })
    if (!call.ok) {
      flash(errorMessage(call.result, t('reports.list.move.error', 'Failed to move report.')), 'error')
      throw new Error('move failed')
    }
    flash(t('reports.list.move.success', 'Report moved.'), 'success')
    handleRefresh()
  }, [handleRefresh, moveReportTarget, t])

  const handleDeleteFolder = React.useCallback(async (folder: FolderRow) => {
    const confirmed = await confirm({
      title: t('reports.list.folders.delete.confirm', 'Delete folder "{name}"?', { name: folderDisplayName(folder) }),
      text: t('reports.list.folders.delete.description', 'Its sub-folders, reports and dashboards are deleted with it. You can undo this right after.'),
      variant: 'destructive',
    })
    if (!confirmed) return
    const remove = (withSchedules: boolean) =>
      apiCall<FolderDeleteConflict & { error?: string }>(
        `/api/reports/folders?id=${encodeURIComponent(folder.id)}${withSchedules ? '&withSchedules=true' : ''}`,
        { method: 'DELETE' },
      )
    let call = await remove(false)
    if (call.status === 409 && call.result?.code === 'folder_has_active_schedules') {
      const alsoConfirmed = await confirm({
        title: t('reports.list.folders.delete.activeTitle', 'The folder has active schedules'),
        text: t(
          'reports.list.folders.delete.activeText',
          'Reports in this folder have active schedules: {schedules}, active snapshot captures: {snapshots}. They stop and are deleted with the folder.',
          { schedules: String(call.result.activeSchedules ?? 0), snapshots: String(call.result.activeSnapshots ?? 0) },
        ),
        confirmText: t('reports.list.folders.delete.withSchedules', 'Delete with schedules'),
        variant: 'destructive',
      })
      if (!alsoConfirmed) return
      call = await remove(true)
    }
    if (!call.ok) {
      flash(errorMessage(call.result, t('reports.list.folders.delete.error', 'Failed to delete folder.')), 'error')
      return
    }
    flash(t('reports.list.folders.delete.success', 'Folder deleted.'), 'success')
    setSelectedFolderId(null)
    setPage(1)
    handleRefresh()
  }, [confirm, handleRefresh, t])

  const handleDuplicate = React.useCallback(async (report: ReportRow) => {
    if (!report.definition) {
      flash(t('reports.list.duplicate.error', 'Failed to duplicate report.'), 'error')
      return
    }
    const sourceFolder = folders.find((folder) => folder.id === report.folderId)
    const ownFolder = folders.find((folder) => folder.kind === 'private' && folder.ownedByViewer && folder.permission === 'edit')
    const folderId = sourceFolder?.permission === 'edit' ? sourceFolder.id : ownFolder?.id
    if (!folderId) {
      flash(t('reports.list.duplicate.noFolder', 'Create a folder first: there is no folder you can add the copy to.'), 'error')
      return
    }
    const call = await apiCall<{ id?: string; error?: string }>('/api/reports/reports', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        folderId,
        name: t('reports.list.duplicate.name', 'Copy of {name}', { name: report.name }).slice(0, 200),
        description: report.description,
        type: report.type,
        datasetId: report.datasetId,
        definition: report.definition,
        ...(Array.isArray(report.parameters) ? { parameters: report.parameters } : {}),
      }),
    })
    if (!call.ok || !call.result?.id) {
      flash(errorMessage(call.result, t('reports.list.duplicate.error', 'Failed to duplicate report.')), 'error')
      return
    }
    flash(t('reports.list.duplicate.success', 'Report duplicated.'), 'success')
    router.push(`/backend/reports/${call.result.id}?view=configure`)
  }, [folders, router, t])

  const folderMoveOptions = React.useMemo(() => {
    if (!moveFolderTarget) return { top: false, targets: [] as Array<{ id: string; name: string; depth: number }> }
    const { top, folders: entries } = folderMoveTargets(folders, moveFolderTarget)
    return { top, targets: entries.map(({ folder, depth }) => ({ id: folder.id, name: folderDisplayName(folder), depth })) }
  }, [folders, moveFolderTarget])

  const reportMoveOptions = React.useMemo(
    () => (moveReportTarget
      ? reportMoveTargets(folders, moveReportTarget.folderId).map(({ folder, depth }) => ({ id: folder.id, name: folderDisplayName(folder), depth }))
      : []),
    [folders, moveReportTarget],
  )

  const typeLabel = React.useCallback(
    (type: ReportType): string => t(`reports.list.types.${type}`, type),
    [t],
  )

  const filters = React.useMemo<FilterDef[]>(
    () => [
      {
        id: 'type',
        label: t('reports.list.filters.type', 'Type'),
        type: 'select',
        options: REPORT_TYPES.map((type) => ({ value: type, label: typeLabel(type) })),
      },
    ],
    [t, typeLabel],
  )

  const handleFiltersApply = React.useCallback((values: FilterValues) => {
    setFilterValues(values)
    setPage(1)
  }, [])

  const handleFiltersClear = React.useCallback(() => {
    setFilterValues({})
    setPage(1)
  }, [])

  const columns = React.useMemo<ColumnDef<ReportRow>[]>(() => {
    const noValue = <span className="text-sm text-muted-foreground">{t('reports.list.noValue', '—')}</span>
    return [
      {
        accessorKey: 'name',
        header: t('reports.list.columns.name', 'Name'),
        cell: ({ row }) => (
          <Link
            href={`/backend/reports/${row.original.id}`}
            className="font-medium hover:underline"
          >
            {row.original.name}
          </Link>
        ),
      },
      {
        accessorKey: 'type',
        header: t('reports.list.columns.type', 'Type'),
        cell: ({ row }) => <span className="text-sm">{typeLabel(row.original.type)}</span>,
      },
      {
        accessorKey: 'datasetId',
        header: t('reports.list.columns.dataset', 'Dataset'),
        cell: ({ row }) => (
          <span className="text-sm" title={row.original.datasetId}>
            {datasetLabels.get(row.original.datasetId) ?? row.original.datasetId}
          </span>
        ),
      },
      {
        accessorKey: 'updatedAt',
        header: t('reports.list.columns.updated', 'Updated'),
        cell: ({ row }) =>
          row.original.updatedAt
            ? <span className="text-sm">{formatDate(row.original.updatedAt, t('reports.list.noValue', '—'))}</span>
            : noValue,
      },
    ]
  }, [datasetLabels, t, typeLabel])

  const newReportHref = selectedFolderId
    ? `/backend/reports/new?folderId=${encodeURIComponent(selectedFolderId)}`
    : '/backend/reports/new'

  const newReportButton = (
    <Button asChild>
      <Link href={newReportHref}>
        <Plus className="size-4" aria-hidden />
        <span>{t('reports.list.actions.new', 'New report')}</span>
      </Link>
    </Button>
  )

  const emptyState = (
    <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-muted-foreground/40 bg-muted/30 px-6 py-12 text-center">
      <p className="text-sm font-medium text-foreground">
        {t('reports.list.empty.title', 'No reports yet')}
      </p>
      <p className="mt-2 max-w-md text-sm text-muted-foreground">
        {t(
          'reports.list.empty.description',
          'Create your first report to start analyzing your data. Pick a dataset, choose fields, save it to a folder.',
        )}
      </p>
      <div className="mt-4">
        <Button asChild size="sm" variant="outline">
          <Link href={newReportHref}>
            <Plus className="size-4" aria-hidden />
            <span>{t('reports.list.actions.new', 'New report')}</span>
          </Link>
        </Button>
      </div>
    </div>
  )

  return (
    <Page>
      <PageBody>
        <div className="flex flex-col gap-4 lg:flex-row">
          <FolderNavigator
            groups={groups}
            selectedFolderId={selectedFolderId}
            onSelect={(id) => { setSelectedFolderId(id); setPage(1) }}
            onCreateFolder={() => setNewFolderOpen(true)}
            onShareFolder={(folder) => setShareFolder({ id: folder.id, name: folderDisplayName(folder) })}
            onRenameFolder={setRenameTarget}
            onMoveFolder={setMoveFolderTarget}
            onDeleteFolder={(folder) => void handleDeleteFolder(folder)}
            isLoading={foldersLoading}
            t={t}
          />
          <div className="min-w-0 flex-1">
            <DataTable<ReportRow>
              title={t('reports.list.title', 'Reports')}
              refreshButton={{
                label: t('reports.list.actions.refresh', 'Refresh'),
                onRefresh: () => { setSearch(''); setPage(1); handleRefresh() },
              }}
              actions={newReportButton}
              columns={columns}
              data={rows}
              searchValue={search}
              onSearchChange={(value) => { setSearch(value); setPage(1) }}
              searchPlaceholder={t('reports.list.searchPlaceholder', 'Search reports…')}
              filters={filters}
              filterValues={filterValues}
              onFiltersApply={handleFiltersApply}
              onFiltersClear={handleFiltersClear}
              entityIds={['reports:report']}
              onRowClick={(row) => router.push(`/backend/reports/${row.id}`)}
              rowActions={(row) => {
                const items: RowActionItem[] = [
                  {
                    id: 'open',
                    label: t('reports.list.actions.open', 'Open'),
                    onSelect: () => router.push(`/backend/reports/${row.id}`),
                  },
                  {
                    id: 'open-new-tab',
                    label: t('reports.list.actions.openInNewTab', 'Open in new tab'),
                    onSelect: () => window.open(`/backend/reports/${row.id}`, '_blank', 'noopener'),
                  },
                  {
                    id: 'duplicate',
                    label: t('reports.list.actions.duplicate', 'Duplicate'),
                    onSelect: () => void handleDuplicate(row),
                  },
                  {
                    id: 'schedule',
                    label: t('reports.list.actions.schedule', 'Schedule…'),
                    onSelect: () => router.push(`/backend/reports/schedules/new?reportId=${encodeURIComponent(row.id)}`),
                  },
                ]
                if (row.permission === 'edit') {
                  items.push(
                    {
                      id: 'move',
                      label: t('reports.list.actions.move', 'Move…'),
                      onSelect: () => setMoveReportTarget(row),
                    },
                    {
                      id: 'delete',
                      label: t('reports.list.actions.delete', 'Delete'),
                      destructive: true,
                      onSelect: () => handleDelete(row),
                    },
                  )
                }
                return <RowActions items={items} />
              }}
              pagination={{ page, pageSize, total, totalPages, onPageChange: setPage }}
              isLoading={isLoading}
              emptyState={emptyState}
            />
          </div>
        </div>
      </PageBody>
      <ShareFolderDialog
        open={shareFolder !== null}
        onOpenChange={(open) => { if (!open) setShareFolder(null) }}
        folder={shareFolder}
      />
      <NewFolderDialog
        open={newFolderOpen}
        onOpenChange={setNewFolderOpen}
        parent={newFolderParent}
        onCreated={handleFolderCreated}
      />
      <RenameFolderDialog
        open={renameTarget !== null}
        onOpenChange={(open) => { if (!open) setRenameTarget(null) }}
        currentName={renameTarget?.name ?? ''}
        onRename={renameFolder}
      />
      <MoveToFolderDialog
        open={moveFolderTarget !== null}
        onOpenChange={(open) => { if (!open) setMoveFolderTarget(null) }}
        title={t('reports.list.folders.move.title', 'Move folder "{name}"', { name: moveFolderTarget?.name ?? '' })}
        description={t('reports.list.folders.move.description', 'A folder moves within its visibility: private folders under private folders, public under public.')}
        allowTopLevel={folderMoveOptions.top}
        targets={folderMoveOptions.targets}
        onMove={moveFolder}
      />
      <MoveToFolderDialog
        open={moveReportTarget !== null}
        onOpenChange={(open) => { if (!open) setMoveReportTarget(null) }}
        title={t('reports.list.move.title', 'Move report "{name}"', { name: moveReportTarget?.name ?? '' })}
        description={t('reports.list.move.description', 'The report takes the access of the folder it moves to.')}
        allowTopLevel={false}
        targets={reportMoveOptions}
        onMove={moveReport}
      />
      {ConfirmDialogElement}
    </Page>
  )
}
