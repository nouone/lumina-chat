// Slice 7g pass 2: main-frame-authorized IPC for the main-only MCP secret store.
// Reads and change events return redacted summaries; write commands never echo values.

import { MCP_SECRETS, type McpSecretsChangedEvent, McpSecretUpdateSchema } from '@shared/mcp-secrets'
import { type IpcMainInvokeEvent, ipcMain, type WebContents } from 'electron'
import { z } from 'zod'
import type { McpSecretStore } from './mcp-secrets'

const serverIdSchema = z.string().trim().min(1).max(256)

export function registerMcpSecretHandlers(
  getOwner: () => WebContents | undefined,
  store: McpSecretStore,
  onChanged?: () => void
): void {
  function authorize(event: IpcMainInvokeEvent) {
    const owner = getOwner()
    if (!owner || event.sender !== owner || event.senderFrame !== owner.mainFrame) {
      throw new Error('MCP secrets are only available to the main application window.')
    }
  }

  function publish(event: McpSecretsChangedEvent) {
    const owner = getOwner()
    if (owner && !owner.isDestroyed()) owner.send(MCP_SECRETS.changed, event)
  }

  ipcMain.handle(MCP_SECRETS.read, (event) => {
    authorize(event)
    return store.list()
  })

  ipcMain.handle(MCP_SECRETS.update, (event, raw: unknown) => {
    authorize(event)
    const command = McpSecretUpdateSchema.parse(raw)
    const summary = store.update(command)
    onChanged?.()
    publish({ serverId: command.serverId, summary })
    return summary
  })

  ipcMain.handle(MCP_SECRETS.delete, (event, raw: unknown) => {
    authorize(event)
    const serverId = serverIdSchema.parse(raw)
    const summary = store.remove(serverId)
    onChanged?.()
    publish({ serverId, summary })
    return { serverId, summary }
  })
}
