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
  delete(partitionCode: string, storagePath: string): Promise<void>
  deleteStrict?(partitionCode: string, storagePath: string): Promise<void>
  toLocalPath(
    partitionCode: string,
    storagePath: string,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }>
}
