import { Anchor, Button, Group, Stack, Text } from '@mantine/core'
import {
  subscriptionChannels,
  subscriptionModels,
  subscriptionTransport,
  subscriptionUsageUrl,
} from '@shared/oauth/chatgpt-subscription-shared'
import type { ProviderModelInfo } from '@shared/types'
import { useEffect, useState } from 'react'
import { desktopDirectRequestFromWindow } from '@/utils/desktop-direct-request'

interface Account {
  connected: boolean
  email?: string
}

export default function ChatGPTSubscriptionSettings({
  desktop,
  models,
  updateModels,
}: {
  desktop: boolean
  models: ProviderModelInfo[]
  updateModels: (models: ProviderModelInfo[]) => void
}) {
  const [account, setAccount] = useState<Account>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!desktop) return
    let active = true
    window.electronAPI
      .invoke(subscriptionChannels.status)
      .then((value) => {
        if (active) setAccount(value as Account)
      })
      .catch((reason: Error) => {
        if (active) setError(reason.message)
      })
    return () => {
      active = false
    }
  }, [desktop])

  async function refresh() {
    const response = await desktopDirectRequestFromWindow(`${subscriptionTransport}/models`, 'GET', new Headers())
    if (!response.ok) throw new Error(`ChatGPT model refresh failed (HTTP ${response.status}).`)
    updateModels(subscriptionModels(await response.json()))
  }

  async function run(action: 'connect' | 'disconnect' | 'refresh') {
    setBusy(true)
    setError('')
    try {
      if (action === 'disconnect') {
        try {
          await window.electronAPI.invoke(subscriptionChannels.signOut)
        } finally {
          setAccount({ connected: false })
          updateModels([])
        }
        return
      }
      if (action === 'connect') {
        const value = await window.electronAPI.invoke(subscriptionChannels.signIn)
        setAccount(value as Account)
      }
      await refresh()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  if (!desktop) return <Text>Manage your ChatGPT connection in Lumina on your desktop.</Text>

  return (
    <Stack gap="md">
      <Text>{account?.connected ? account.email || 'ChatGPT connected' : 'Connect your ChatGPT plan to Lumina.'}</Text>
      <Group>
        {account?.connected ? (
          <>
            <Button variant="default" disabled={busy} onClick={() => void run('refresh')}>
              Refresh models
            </Button>
            <Button variant="default" disabled={busy} onClick={() => void run('disconnect')}>
              Disconnect
            </Button>
          </>
        ) : (
          <Button loading={busy} onClick={() => void run('connect')}>
            Continue with ChatGPT
          </Button>
        )}
        <Anchor href={subscriptionUsageUrl} target="_blank" rel="noreferrer">
          Manage ChatGPT usage
        </Anchor>
      </Group>
      {error && (
        <Text c="red" role="alert">
          {error}
        </Text>
      )}
      {account?.connected &&
        models.map((model) => (
          <Text key={model.modelId} size="sm">
            {model.nickname || model.modelId}
            {model.reasoningEfforts?.length ? ` (${model.reasoningEfforts.join(', ')})` : ''}
          </Text>
        ))}
    </Stack>
  )
}
