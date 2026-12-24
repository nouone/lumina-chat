/** Phase 2: wires the scheduler to the desktop send path, run events and the settings page. */
import path from 'node:path'
import { app, ipcMain, type BrowserWindow } from 'electron'
import log from 'electron-log/main'
import type { LocalChatResult } from '@shared/local-chat-api'
import { SCHEDULED_TASK_CHANNELS, ScheduledTaskInputSchema } from '@shared/scheduled-tasks'
import type { BasicChatRunMirrorEvent, BasicChatAuxiliaryResult, BasicChatSession } from '@shared/basic-chat-runs'
import { getMessageText } from '@shared/utils/message'
import { getMainBasicChatEventHub } from './basic-chat-event-hub'
import { getMainBasicChatGateway } from './basic-chat-run-gateway'
import { dispatchLocalChat } from './local-chat-api/desktop'
import { createTaskScheduler, type TaskScheduler } from './scheduled-tasks'
import { learnFromRun, statsFromReply } from './scheduled-task-learning'
import { desktopSettings } from './store-node'

/** Task chats are filed in this project so they stay out of the main list. */
const TASKS_PROJECT = 'Scheduled tasks'

const client = { id: 'scheduler' }
let scheduler: TaskScheduler | undefined

const failure = (result: LocalChatResult) =>
  new Error(((result.body as { error?: string } | undefined)?.error ?? `Request failed (${result.status})`).slice(0, 300))

/** Saved Assistants (id and name), read through the desktop chat controller. */
export async function listSavedAssistants(): Promise<Array<{ id: string; name: string }>> {
  const result = await dispatchLocalChat({ action: 'assistants' }, client)
  if (result.status >= 400) throw failure(result)
  return (result.body as { items: Array<{ id: string; name: string }> }).items
}

export function getTaskScheduler(): TaskScheduler | undefined {
  return scheduler
}

export function startScheduledTasks(getWindow: () => BrowserWindow | null): TaskScheduler {
  if (scheduler) return scheduler
  const tasks = createTaskScheduler({
    file: path.join(app.getPath('userData'), 'scheduled-tasks.json'),
    async createChat(task) {
      const result = await dispatchLocalChat(
        {
          action: 'create',
          background: true,
          // Learning runs get a chat each, so the date tells them apart.
          name: task.learning ? `${task.name} · ${new Date().toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : task.name,
          folderName: TASKS_PROJECT,
          ...(task.copilotId ? { copilotId: task.copilotId } : {}),
          ...(task.provider && task.modelId ? { provider: task.provider, modelId: task.modelId } : {}),
        },
        client
      )
      if (result.status >= 400) throw failure(result)
      return (result.body as { id: string }).id
    },
    async chatExists(chatId) {
      const result = await dispatchLocalChat({ action: 'read', chatId, limit: 1 }, client)
      return result.status !== 404
    },
    async send(chatId, prompt) {
      const result = await dispatchLocalChat({ action: 'send', chatId, content: prompt }, client)
      if (result.status >= 400) throw failure(result)
    },
    async cancel(chatId) {
      await getMainBasicChatGateway()?.cancelSession(chatId)
    },
    async onRunFinished(task, chatId, status) {
      const gateway = getMainBasicChatGateway()
      if (!gateway) return
      const session = (await gateway.read(chatId)) as BasicChatSession | undefined
      const run = session?.runs.at(-1)
      if (!session || !run) return
      const executor = session.selection
      const judgeSettings = desktopSettings.readForOperation().settings.executorJudge
      const judge =
        judgeSettings?.judgeProvider && judgeSettings.judgeModelId
          ? { provider: judgeSettings.judgeProvider, modelId: judgeSettings.judgeModelId }
          : executor
      await learnFromRun(task, statsFromReply(run.reply, status), getMessageText(run.reply), async (role, system, user) => {
        const result = (await gateway.auxiliary({
          purpose: 'summary',
          selection: role === 'judge' ? judge : executor,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        })) as BasicChatAuxiliaryResult
        return result.text
      })
    },
    onChange(list) {
      const window = getWindow()
      if (window && !window.isDestroyed()) window.webContents.send(SCHEDULED_TASK_CHANNELS.changed, list)
    },
    log: (message) => log.info(message),
  })
  scheduler = tasks
  getMainBasicChatEventHub()?.subscribe((event) => {
    if (event.type === 'run') tasks.onRun(event.payload as BasicChatRunMirrorEvent)
  })

  const fromWindow = (event: Electron.IpcMainInvokeEvent) => {
    const window = getWindow()
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
      throw new Error('Scheduled tasks are managed from the desktop window.')
  }
  ipcMain.handle(SCHEDULED_TASK_CHANNELS.list, (event) => {
    fromWindow(event)
    return tasks.list()
  })
  ipcMain.handle(SCHEDULED_TASK_CHANNELS.save, (event, input: unknown, id?: unknown) => {
    fromWindow(event)
    return tasks.save(ScheduledTaskInputSchema.parse(input), typeof id === 'string' ? id : undefined)
  })
  ipcMain.handle(SCHEDULED_TASK_CHANNELS.remove, (event, id: unknown) => {
    fromWindow(event)
    return typeof id === 'string' && tasks.remove(id)
  })
  ipcMain.handle(SCHEDULED_TASK_CHANNELS.clearNotes, (event, id: unknown) => {
    fromWindow(event)
    if (typeof id !== 'string') throw new Error('Task id required')
    return tasks.clearNotes(id)
  })
  ipcMain.handle(SCHEDULED_TASK_CHANNELS.runNow, (event, id: unknown) => {
    fromWindow(event)
    if (typeof id !== 'string') throw new Error('Task id required')
    return tasks.runNow(id)
  })
  tasks.start()
  return tasks
}
