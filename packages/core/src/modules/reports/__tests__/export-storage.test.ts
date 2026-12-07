/** @jest-environment node */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { storeExportFile } from '../lib/export-storage'
import { createTempFileSink } from '../lib/export-writers'

const scope = { tenantId: 't-1', organizationId: 'o-1', executionId: 'e-1', fileName: 'orders.csv', mimeType: 'text/csv' }

function containerWith(createScoped: jest.Mock) {
  return { resolve: (name: string) => (name === 'attachmentService' ? { createScoped } : undefined) } as never
}

describe('storeExportFile', () => {
  it('streams a temp-file export from disk instead of passing its bytes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reports-store-'))
    try {
      const sink = createTempFileSink(dir)
      await sink.write('Title,Status\nA,open\n')
      const body = await sink.finish()
      const createScoped = jest.fn(async () => ({ id: 'att-1', fileSize: 20 }))
      await expect(storeExportFile(containerWith(createScoped), { ...scope, body })).resolves.toEqual({ attachmentId: 'att-1', fileSize: 20 })
      const [call] = createScoped.mock.calls[0] as unknown as [Record<string, unknown>]
      expect(call.sourcePath).toBe((body as { filePath: string }).filePath)
      expect(call.buffer).toBeUndefined()
      expect(call).toMatchObject({ skipContentExtraction: true, partitionCode: expect.any(String), maxBytes: expect.any(Number) })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('passes an in-memory export (XLSX, PDF, scheduled files) as a buffer', async () => {
    const createScoped = jest.fn(async () => ({ id: 'att-2', fileSize: 3 }))
    await storeExportFile(containerWith(createScoped), { ...scope, body: Buffer.from('pdf') })
    const [call] = createScoped.mock.calls[0] as unknown as [Record<string, unknown>]
    expect(call.buffer).toEqual(Buffer.from('pdf'))
    expect(call.sourcePath).toBeUndefined()
  })
})
