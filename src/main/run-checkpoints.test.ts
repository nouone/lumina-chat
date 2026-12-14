import { expect, it, vi } from 'vitest'
import { RUN_FILE_CHANGES_CHANNEL, RUN_REWIND_CHANNEL } from '@shared/run-checkpoints'

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  list: vi.fn(),
  rewind: vi.fn(),
}))
vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, handler: (...args: any[]) => any) => fixture.handlers.set(name, handler) },
}))
vi.mock('./sandbox/manager', () => ({
  listRunFileChanges: fixture.list,
  rewindRun: fixture.rewind,
}))

import { registerRunCheckpointHandlers } from './run-checkpoints'

it('serves run checkpoint IPC only to the main application window', async () => {
  const owner = { mainFrame: {} }
  registerRunCheckpointHandlers(() => owner as never)
  const event = { sender: owner, senderFrame: owner.mainFrame }
  fixture.list.mockResolvedValue([{ path: 'a.txt', kind: 'edited' }])
  fixture.rewind.mockResolvedValue({ restored: ['a.txt'], conflicts: [], unavailable: [] })

  expect(await fixture.handlers.get(RUN_FILE_CHANGES_CHANNEL)!(event, 'run1')).toEqual([{ path: 'a.txt', kind: 'edited' }])
  expect(fixture.list).toHaveBeenCalledWith('run1')
  expect(await fixture.handlers.get(RUN_REWIND_CHANNEL)!(event, 'run1')).toEqual({ restored: ['a.txt'], conflicts: [], unavailable: [] })
  expect(fixture.rewind).toHaveBeenCalledWith('run1')

  await expect(fixture.handlers.get(RUN_FILE_CHANGES_CHANNEL)!({ sender: owner, senderFrame: {} }, 'run1')).rejects.toThrow('main application window')
  await expect(fixture.handlers.get(RUN_REWIND_CHANNEL)!({ sender: {}, senderFrame: {} }, 'run1')).rejects.toThrow('main application window')
  await expect(fixture.handlers.get(RUN_REWIND_CHANNEL)!(event, 42)).rejects.toThrow('Invalid run id.')
  await expect(fixture.handlers.get(RUN_FILE_CHANGES_CHANNEL)!(event, '')).rejects.toThrow('Invalid run id.')
})