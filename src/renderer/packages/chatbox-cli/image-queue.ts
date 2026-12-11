// Chat image jobs, one after another. The image service runs one generation at a time and rejects
// a second start ("Another image is being generated"), so a turn asking for several images queues
// them here: each start waits for the previous chat job to finish, then retries while another job
// (such as one started in Image Creator) still holds the service.

const BUSY_MESSAGE = 'Another image is being generated'
const BUSY_RETRY_MS = 500

let tail: Promise<void> = Promise.resolve()

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function isImageServiceBusyError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(BUSY_MESSAGE)
}

/**
 * Starts an image job once the chat jobs queued before it have finished. Resolves with the started
 * job's handle; the next queued job waits for this one's `completion` to settle.
 */
export async function startQueuedImageGeneration<Handle extends { completion: Promise<unknown> }>(
  start: () => Promise<Handle>,
  signal?: AbortSignal,
  retryMs = BUSY_RETRY_MS
): Promise<Handle> {
  const previous = tail
  let release!: () => void
  tail = new Promise<void>((resolve) => {
    release = resolve
  })
  try {
    await previous
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
      try {
        const handle = await start()
        void handle.completion.then(release, release)
        return handle
      } catch (error) {
        if (!isImageServiceBusyError(error)) throw error
        await sleep(retryMs, signal)
      }
    }
  } catch (error) {
    release()
    throw error
  }
}
