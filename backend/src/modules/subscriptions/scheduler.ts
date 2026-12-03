import type { SweepObserver } from '../../http/operational-status.ts'

export function startExpiryScheduler(
  sweep: (signal: AbortSignal) => Promise<number>,
  onError: () => void,
  observe?: SweepObserver,
  drainBatches = true,
) {
  let running: Promise<void> | undefined
  const controller = new AbortController()
  const { signal } = controller
  const tick = () => {
    if (running || signal.aborted) return
    observe?.started()
    running = (async () => {
      let backlog = false
      let failed = false
      try {
        while (!signal.aborted) {
          const full = (await sweep(signal)) === 100
          backlog ||= full
          if (!full || !drainBatches) break
        }
      } catch {
        failed = true
        onError()
      } finally {
        observe?.completed(failed ? 'failed' : 'succeeded', backlog)
        running = undefined
      }
    })()
  }
  const timer = setInterval(tick, 60000)
  timer.unref()
  tick()
  return async () => {
    controller.abort()
    clearInterval(timer)
    await running
  }
}
