/**
 * Client-side scheduler for progressive dashboard loading (spec 5 §1): tiles
 * run one request each, at most `limit` (3) in flight per page, visible tiles
 * first. A new generation (parameters / filters changed, Refresh) aborts the
 * requests of the previous one and starts over.
 */

export const TILE_REQUESTS_IN_FLIGHT = 3

export type TileQueue = {
  /** Start a new generation for `tileIds`; returns its number. */
  reset: (tileIds: readonly string[]) => number
  /** Mark tiles visible (moves them to the front of the pending queue). */
  setVisible: (tileId: string, visible: boolean) => void
  /** Re-run one tile in the current generation (retry). */
  retry: (tileId: string) => void
  /** Abort everything in flight. */
  dispose: () => void
  /** Snapshot for tests. */
  state: () => { pending: string[]; running: string[]; generation: number }
}

export function createTileQueue(options: {
  limit?: number
  run: (tileId: string, signal: AbortSignal, generation: number) => Promise<void>
}): TileQueue {
  const limit = Math.max(1, options.limit ?? TILE_REQUESTS_IN_FLIGHT)
  const visible = new Set<string>()
  let pending: string[] = []
  const running = new Map<string, AbortController>()
  let generation = 0

  const nextTile = (): string | undefined => {
    const index = pending.findIndex((id) => visible.has(id))
    const pick = index >= 0 ? index : 0
    const [tileId] = pending.splice(pick, 1)
    return tileId
  }

  const pump = () => {
    while (running.size < limit && pending.length) {
      const tileId = nextTile()
      if (!tileId) break
      const controller = new AbortController()
      const current = generation
      running.set(tileId, controller)
      void options
        .run(tileId, controller.signal, current)
        .catch(() => undefined)
        .finally(() => {
          if (running.get(tileId) === controller) running.delete(tileId)
          if (current === generation) pump()
        })
    }
  }

  const abortAll = () => {
    for (const controller of running.values()) controller.abort()
    running.clear()
  }

  return {
    reset(tileIds) {
      generation += 1
      abortAll()
      pending = Array.from(new Set(tileIds))
      pump()
      return generation
    },
    setVisible(tileId, isVisible) {
      if (isVisible) visible.add(tileId)
      else visible.delete(tileId)
    },
    retry(tileId) {
      running.get(tileId)?.abort()
      running.delete(tileId)
      pending = [tileId, ...pending.filter((id) => id !== tileId)]
      pump()
    },
    dispose() {
      generation += 1
      pending = []
      abortAll()
    },
    state: () => ({ pending: [...pending], running: Array.from(running.keys()), generation }),
  }
}
