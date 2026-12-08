import type { Readable } from 'stream'

export type StoreFilePayload = {
  partitionCode: string
  orgId: string | null | undefined
  tenantId: string | null | undefined
  fileName: string
  buffer: Buffer
  storagePath?: string
}

export type PrepareFilePayload = Omit<StoreFilePayload, 'buffer' | 'storagePath'>

/**
 * Store a file that already sits on local disk without loading it into memory
 * (a large system-generated file, such as a report export). `size` is the byte
 * count the quota was reserved for; drivers must store exactly that many bytes.
 */
export type StoreFileFromPathPayload = Omit<StoreFilePayload, 'buffer'> & {
  sourcePath: string
  size: number
}

export type StoredFile = {
  storagePath: string
  driverMeta?: Record<string, unknown> | null
}

export type ReadFileResult = {
  buffer: Buffer
  contentType?: string
}

/**
 * A stored file opened for streaming. The file is already open when the
 * promise resolves, so a missing file rejects before any byte is sent.
 * `size` is the stored byte count when the backend reports it.
 */
export type ReadFileStreamResult = {
  stream: Readable
  size?: number
  contentType?: string
}

export interface StorageDriver {
  readonly key: string
  prepareStoragePath?(payload: PrepareFilePayload): string
  store(payload: StoreFilePayload): Promise<StoredFile>
  /**
   * Optional streaming counterpart of `store`. Drivers without it still work:
   * callers fall back to reading the file and calling `store`
   * (`storeUploadSource` in `../uploadSource`).
   */
  storeFromPath?(payload: StoreFileFromPathPayload): Promise<StoredFile>
  read(partitionCode: string, storagePath: string): Promise<ReadFileResult>
  /**
   * Optional streaming counterpart of `read`, for large files. Drivers without
   * it still work: callers fall back to `read` (`readStoredFileStream` in
   * `../readSource`).
   */
  readStream?(partitionCode: string, storagePath: string): Promise<ReadFileStreamResult>
  delete(partitionCode: string, storagePath: string): Promise<void>
  deleteStrict?(partitionCode: string, storagePath: string): Promise<void>
  toLocalPath(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }>
}
