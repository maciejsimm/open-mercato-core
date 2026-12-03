import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { AttachmentService } from '@open-mercato/core/modules/attachments'

/**
 * Export files live in the `attachments` module: a private partition,
 * owned by the execution row (`reports:execution` / execution id). They
 * are only read back through the reports download route, which re-checks
 * the requester, folder ACL and field ACL; the `reports:execution`
 * attachment access resolver applies the same rule to the generic
 * attachment routes.
 */
export const REPORTS_EXECUTION_ATTACHMENT_ENTITY = 'reports:execution'
export const REPORTS_EXPORT_PARTITION = 'privateAttachments'

type Resolver = { resolve: <T = unknown>(name: string) => T }

export class ExportStorageError extends Error {
  constructor(readonly code: 'attachments_unavailable' | 'export_file_too_large' | 'export_quota_exceeded' | 'export_storage_failed') {
    super(code)
    this.name = 'ExportStorageError'
  }
}

export function tryResolveAttachmentService(container: Resolver): AttachmentService | null {
  try {
    const service = container.resolve('attachmentService') as AttachmentService | undefined
    return service && typeof service.createScoped === 'function' ? service : null
  } catch {
    return null
  }
}

export function executionAttachmentOwner(executionId: string) {
  return { entityId: REPORTS_EXECUTION_ATTACHMENT_ENTITY, recordId: executionId }
}

export async function storeExportFile(
  container: Resolver,
  input: {
    tenantId: string
    organizationId: string
    executionId: string
    fileName: string
    mimeType: string
    buffer: Buffer
  },
): Promise<{ attachmentId: string; fileSize: number }> {
  const service = tryResolveAttachmentService(container)
  if (!service) throw new ExportStorageError('attachments_unavailable')
  try {
    const created = await service.createScoped({
      ...executionAttachmentOwner(input.executionId),
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      partitionCode: REPORTS_EXPORT_PARTITION,
      fileName: input.fileName,
      declaredMimeType: input.mimeType,
      buffer: input.buffer,
    })
    return { attachmentId: created.id, fileSize: created.fileSize }
  } catch (err) {
    if (isCrudHttpError(err)) {
      if (err.status === 413) throw new ExportStorageError('export_file_too_large')
      if (err.status === 507 || err.status === 409) throw new ExportStorageError('export_quota_exceeded')
      throw new ExportStorageError('export_storage_failed')
    }
    throw err
  }
}

export async function readExportFile(
  container: Resolver,
  input: { attachmentId: string; executionId: string; auth: NonNullable<AuthContext> },
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  const service = tryResolveAttachmentService(container)
  if (!service) return null
  try {
    const file = await service.readScoped({
      attachmentId: input.attachmentId,
      auth: input.auth,
      expectedOwner: executionAttachmentOwner(input.executionId),
      expectedPartitionCode: REPORTS_EXPORT_PARTITION,
      requirePrivatePartition: true,
      forceDownload: true,
    })
    return { buffer: file.buffer, mimeType: file.mimeType }
  } catch (err) {
    if (isCrudHttpError(err)) return null
    throw err
  }
}

/** Delete an execution's stored file (row + bytes). Returns false when nothing could be released. */
export async function releaseExportFile(
  container: Resolver,
  input: { attachmentId: string; executionId: string; tenantId: string; organizationId: string },
): Promise<boolean> {
  const service = tryResolveAttachmentService(container)
  if (!service?.releaseScoped) return false
  const owner = executionAttachmentOwner(input.executionId)
  try {
    const cleanup = await service.releaseScoped({
      attachmentId: input.attachmentId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      expectedOwner: owner,
      expectedAssignment: { type: owner.entityId, id: owner.recordId },
      expectedPartitionCode: REPORTS_EXPORT_PARTITION,
    })
    if (typeof cleanup === 'function') await cleanup()
    return true
  } catch (err) {
    if (isCrudHttpError(err) && err.status === 404) return true
    throw err
  }
}
