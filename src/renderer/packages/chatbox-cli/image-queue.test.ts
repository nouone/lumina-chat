import { describe, expect, it, vi } from 'vitest'
import { startQueuedImageGeneration } from './image-queue'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

describe('startQueuedImageGeneration', () => {
  it('starts each queued job only after the previous one completes', async () => {
    const order: string[] = []
    const first = deferred()
    const second = deferred()
    const a = startQueuedImageGeneration(async () => {
      order.push('start a')
      return { completion: first.promise }
    })
    const b = startQueuedImageGeneration(async () => {
      order.push('start b')
      return { completion: second.promise }
    })
    await a
    await Promise.resolve()
    expect(order).toEqual(['start a'])
    first.resolve()
    await b
    expect(order).toEqual(['start a', 'start b'])
    second.resolve()
  })

  it('retries while another job holds the image service', async () => {
    const start = vi
      .fn()
      .mockRejectedValueOnce(new Error('Another image is being generated. Please wait.'))
      .mockResolvedValueOnce({ completion: Promise.resolve() })
    await expect(startQueuedImageGeneration(start, undefined, 1)).resolves.toBeDefined()
    expect(start).toHaveBeenCalledTimes(2)
  })

  it('releases the queue when a start fails', async () => {
    await expect(
      startQueuedImageGeneration(async () => {
        throw new Error('model unavailable')
      })
    ).rejects.toThrow('model unavailable')
    await expect(startQueuedImageGeneration(async () => ({ completion: Promise.resolve() }))).resolves.toBeDefined()
  })

  it('stops waiting when aborted', async () => {
    const blocker = deferred()
    void startQueuedImageGeneration(async () => ({ completion: blocker.promise }))
    const controller = new AbortController()
    const queued = startQueuedImageGeneration(async () => ({ completion: Promise.resolve() }), controller.signal)
    await Promise.resolve()
    blocker.resolve()
    controller.abort()
    await expect(queued).rejects.toBeDefined()
  })
})
