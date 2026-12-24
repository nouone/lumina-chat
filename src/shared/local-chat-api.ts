export type LocalChatCall = {
  action:
    | 'list'
    | 'read'
    | 'send'
    | 'create'
    | 'speech'
    | 'asr'
    | 'speak'
    | 'voice-note'
    | 'stop'
    | 'steer'
    | 'set-web-browsing'
    | 'touch'
    | 'attachment'
    | 'judge'
    | 'approvals'
    | 'answer-approval'
    | 'models'
    | 'assistants'
  messageId?: string
  /** Approval answer route: the request id from the URL and the strict decision. */
  approvalRequestId?: string
  decision?: 'approve' | 'deny'
  chatId?: string
  content?: string
  /** Executor-Judge control (Phase 2): remote review runs over the local API.
   * `review` starts a review of the chat's last assistant reply (mode from the
   * session settings or the body), `correct` re-runs with explicit issues,
   * approve/reject/pause/resume/cancel/steer drive a running supervised run,
   * `status` reports the controller state. */
  judge?: {
    action: 'review' | 'correct' | 'approve' | 'reject' | 'pause' | 'resume' | 'cancel' | 'steer' | 'status'
    mode?: 'manual' | 'supervised' | 'autonomous'
    issues?: string[]
    note?: string
  }
  /** Mic-mode send: the reply is only ever heard. The user message is stored
   * verbatim and flagged `voiceInput`; the speakable-answer instruction is
   * added to the system prompt for that reply (shared/voice-mode). One model
   * pass produces speech-ready text; there is no separate rewrite stage. */
  voice?: boolean
  // Per-send thinking level for chats driven by API clients (voice apps). The
  // renderer persists it into the session settings the same way the desktop
  // Thinking Effort selector does, so the next generation in this chat uses it.
  thinkingEffort?: 'off' | 'low' | 'medium' | 'high'
  /** New-chat create call: flips the same persisted per-session web-browsing
   * switch the desktop Web-browsing toggle writes, so a chat started from a
   * phone may search the web from its first reply. */
  webSearch?: boolean
  /** New-chat create call: files the chat under this project (folder). The
   * page's picker sends it; an unknown id is rejected, not ignored. */
  folderId?: string
  /** New-chat create call from the scheduler: file the chat under the project with this name, making it if missing. */
  folderName?: string
  /** New-chat create call: the chat model, one of the `models` call's items. Unknown pairs are rejected. */
  provider?: string
  modelId?: string
  /** New-chat create call from the scheduler: make the chat without switching the desktop to it. */
  background?: boolean
  /** New-chat create call: start the chat with this saved Assistant (prompt, name, id). */
  copilotId?: string
  /** New-chat create call: the chat's name. */
  name?: string
  /** Existing-chat web-browsing flip (set-web-browsing call): the phone globe
   * toggle applied to the chat currently open, through the same persisted
   * per-session switch the desktop Web-browsing button writes. `webSearch`
   * carries the desired state. */
  webBrowsing?: boolean
  /** Web/phone image attachment: raw base64 (no data-URL prefix) plus the
   * sender's mime type. The desktop validates both, stores the bytes in the
   * same blob store the composer's images use, and attaches an image part to
   * the user message - so it renders in Desktop and reaches the vision model
   * exactly like a locally attached photo. */
  image?: { data: string; mime: string }
  /** Attachment read (GET /api/chats/:id/attachment?key=): the blob storage
   * key whose stored data-URL value the web page renders as an image. */
  attachmentKey?: string
  cursor?: string
  limit?: number
}
/**
 * Server-derived client identity (Slice 7j). Never read from a request body: a
 * paired-browser cookie records its random credential id prefix, a raw Bearer
 * token stays anonymous, and the desktop main frame passes its own constant.
 */
export interface LocalApiClient {
  id: string
}

export type LocalChatResult = { status: number; body: unknown }
export type LocalChatEnvelope = { id: string; call: LocalChatCall }

export const LOCAL_API_CHANNELS = {
  status: 'wao-api:status',
  configure: 'wao-api:configure',
  rotateToken: 'wao-api:rotate-token',
  copyToken: 'wao-api:copy-token',
  openBrowser: 'wao-api:open-browser',
  pairPhone: 'wao-api:pair-phone',
} as const

export type LocalApiStatus = {
  enabled: boolean
  running: boolean
  port: number
  hasToken: boolean
  url: string
  error?: string
  /** Set when localhost/Tailscale came up but the LAN listener failed (e.g. a
   * saved static IP after the machine moved networks); the API still runs. */
  lanError?: string
  publicOrigin?: string
  lanAddress?: string
}

export type LocalApiPairing = { url: string; expiresAt: number }

export function normalizeTailnetOrigin(value?: string): string | undefined {
  if (!value?.trim()) return undefined
  const url = new URL(value.trim())
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith('.ts.net') ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Enter the HTTPS .ts.net address printed by Tailscale Serve, without a path.')
  return url.origin
}

export type LocalApiPairingSet = { tailnet?: LocalApiPairing; lan?: LocalApiPairing }
export function normalizeLanAddress(value?: string): string | undefined {
  if (!value?.trim()) return undefined
  const address = value.trim(),
    parts = address.split('.').map(Number)
  if (
    !/^\d{1,3}(\.\d{1,3}){3}$/.test(address) ||
    parts.some((p) => p < 0 || p > 255) ||
    !(
      parts[0] === 10 ||
      (parts[0] === 192 && parts[1] === 168) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    )
  )
    throw new Error('Enter a private LAN IPv4 address assigned to this computer.')
  return parts.join('.')
}
