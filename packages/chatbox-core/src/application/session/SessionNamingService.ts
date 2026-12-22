import { readBudgetedText } from '@shared/models/budgeted-text'
import type { ModelMessage } from 'ai'
import { isExpectedGenerationError } from '../../models/error-classification'
import type { ChatInferenceBudget, ModelInterface } from '../../models/types'
import type { AttachmentContentPort, ModelFactoryPort, SettingsRepositoryPort } from '../../ports'
import type { SessionHeader } from '../../ports/session-read-model'
import type { SessionHeaderRead } from '../../ports/session-row-repository'
import { nameConversation } from '../../prompts'
import {
  buildNameGenerationAttemptKey,
  isNameGenerationAttemptKeyForSession,
  sanitizeGeneratedSessionName,
  isNamingInstructionEcho,
  fallbackConversationName,
  shouldBackfillThreadName,
  UNTITLED_SESSION_NAME,
} from '../../session/auto-title'
import { getMessageText } from '../../utils/message'
import type { Language, Message, ModelProvider, SessionSettings, Settings } from '../../types'
import { SessionNotFoundError } from './SessionWriteCoordinator'
import type { SessionUseCasePort } from './session-use-case-port'
import { readNamingAttachments } from './naming-attachments'

export interface ScheduledNameGeneration {
  cancel(): void
}

/**
 * What a stored-title read answered. `pending` separates "the engine knows this
 * conversation but has no title for it yet" from `unavailable`, "no stored title
 * can come from this engine": only the first is worth asking again, and only a
 * bounded number of times, before client-side generation takes over.
 */
export type StoredTitleLookupOutcome =
  | { status: 'resolved'; title: string }
  | { status: 'pending' }
  | { status: 'unavailable' }

export interface NameGenerationSchedulerPort {
  schedule(callback: () => void | Promise<void>, delayMs: number): ScheduledNameGeneration
}

export interface SessionNamingServiceDependencies {
  sessions: Pick<
    SessionUseCasePort,
    'getSessionHeader' | 'readSessionNamingMessages' | 'executeStructureCommand' | 'updateSessionHeader'
  >
  settings: Pick<SettingsRepositoryPort, 'getSettings'>
  models: ModelFactoryPort
  scheduler: NameGenerationSchedulerPort
  getLanguageName(language: Language): string
  toModelMessages(messages: Message[], model: ModelInterface): Promise<ModelMessage[]>
  attachmentContent?: AttachmentContentPort
  reportUnexpectedError(error: unknown): void
  createInferenceBudget?(sessionId: string, messages: readonly Message[], settings: SessionSettings, global: Settings): Promise<ChatInferenceBudget | undefined>
  /**
   * Optional stored-title read (e.g. an engine conversation-cache route read via
   * GET /props). A `resolved` title skips the model request and is committed under
   * the same guards generation writes under, so a manual rename is never
   * overwritten. A `pending` answer is re-read a bounded number of times before
   * generation takes over; `unavailable` falls through to generation immediately.
   * A rejection is reported once and treated as no answer at all.
   */
  lookupStoredName?(sessionId: string): Promise<StoredTitleLookupOutcome>
}

export interface SessionNameGenerationOptions {
  locale?: Language
  /** Live-conversation identity so a later thread can schedule while an older request is in flight. */
  threadIdentity?: string
  /**
   * Milliseconds before the scheduled attempt runs. Defaults to a 1s settle
   * delay; callers that already hold fresh, persisted state (e.g. the submit
   * path, which names a chat before issuing its first completion) can pass 0
   * so the title call goes out ahead of the chat request.
   */
  delayMs?: number
}

const NAME_GENERATION_IDLE_COOLDOWN_MS = 60_000

/**
 * How long a `pending` stored-title read is re-asked before a model request is
 * spent instead. Lamina generates the conversation's title during its first
 * turn, so a mid-stream miss is usually "not yet" rather than "never": the
 * window is bounded, but wide enough to cover a slow first reply.
 */
const STORED_TITLE_LOOKUP_RETRIES = 6
const STORED_TITLE_LOOKUP_RETRY_DELAY_MS = 2_500

type GeneratedNameWriteMode = 'name-and-thread' | 'thread'

/** One scheduled naming attempt: what to write, where the title comes from, and when it is still writable. */
interface NamingTask {
  mode: GeneratedNameWriteMode
  locale?: Language
  canWrite: (session: SessionHeaderRead) => boolean
}

const ALWAYS_ELIGIBLE = (_session: SessionHeaderRead) => true
function namingIdentity(session: SessionHeaderRead): string {
  return `${session.activeThreadId}:${session.summary.firstNamingUserMessageId ?? ''}`
}

export class SessionNamingService {
  private readonly pending = new Map<string, ScheduledNameGeneration>()
  private readonly active = new Set<string>()
  private readonly deferredUntilIdle = new Set<string>()
  private readonly cooldownUntil = new Map<string, number>()
  private readonly backfillInFlight = new Set<string>()
  /** Cancellers for in-flight stored-title retry waits, so clearing a session settles them. */
  private readonly storedTitleWaits = new Map<string, Set<() => void>>()

  constructor(private readonly dependencies: SessionNamingServiceDependencies) {}

  async modifyNameAndThreadName(sessionId: string, name: string): Promise<void> {
    await this.dependencies.sessions.updateSessionHeader(sessionId, { name, threadName: name })
  }

  async modifyThreadName(sessionId: string, threadName: string): Promise<void> {
    await this.dependencies.sessions.updateSessionHeader(sessionId, { threadName })
  }

  generateNameAndThreadName(sessionId: string, locale?: Language): Promise<boolean> {
    return this.generate(sessionId, 'name-and-thread', locale)
  }

  generateThreadName(sessionId: string, locale?: Language): Promise<boolean> {
    return this.generate(sessionId, 'thread', locale)
  }

  scheduleNameAndThreadName(sessionId: string, options: SessionNameGenerationOptions = {}): void {
    const canWrite = (session: SessionHeaderRead) =>
      session.header.name === UNTITLED_SESSION_NAME && session.summary.hasAutoTitleContent
    this.schedule(
      buildNameGenerationAttemptKey('name', sessionId, options.threadIdentity),
      sessionId,
      { mode: 'name-and-thread', locale: options.locale, canWrite },
      options.threadIdentity,
      options.delayMs
    )
  }

  scheduleThreadName(sessionId: string, options: SessionNameGenerationOptions = {}): void {
    const canWrite = (session: SessionHeaderRead) =>
      !session.header.threadName && session.summary.hasAutoTitleContent
    this.schedule(
      buildNameGenerationAttemptKey('thread', sessionId, options.threadIdentity),
      sessionId,
      { mode: 'thread', locale: options.locale, canWrite },
      options.threadIdentity,
      options.delayMs
    )
  }

  /**
   * Domain-event entry: backfill a missing historical threadName, otherwise
   * schedule AI naming when the conversation is eligible.
   */
  async syncAutoTitle(sessionId: string, options: SessionNameGenerationOptions = {}): Promise<void> {
    const session = await this.dependencies.sessions.getSessionHeader(sessionId)
    if (!session) return
    const header = session.header
    if (shouldBackfillThreadName(header)) {
      if (this.backfillInFlight.has(sessionId)) return
      this.backfillInFlight.add(sessionId)
      try {
        await this.writeGeneratedName(session, session.summary.hasAutoTitleContent ? header.name : '', 'thread', false)
      } catch (error) {
        this.dependencies.reportUnexpectedError(error)
      } finally {
        this.backfillInFlight.delete(sessionId)
      }
      return
    }
    if (this.dependencies.settings.getSettings().autoGenerateTitle === false || !session.summary.hasAutoTitleContent)
      return
    const nextOptions = {
      ...options,
      threadIdentity: namingIdentity(session),
    }
    if (header.name === UNTITLED_SESSION_NAME) this.scheduleNameAndThreadName(sessionId, nextOptions)
    else if (!header.threadName) this.scheduleThreadName(sessionId, nextOptions)
  }

  clearSessionState(sessionId: string): void {
    for (const key of this.keysForSession(sessionId)) {
      this.pending.get(key)?.cancel()
      this.pending.delete(key)
      this.active.delete(key)
      this.deferredUntilIdle.delete(key)
      this.cooldownUntil.delete(key)
    }
    for (const cancel of [...(this.storedTitleWaits.get(sessionId) ?? [])]) cancel()
    this.storedTitleWaits.delete(sessionId)
  }

  isPending(key: string): boolean {
    return this.pending.has(key)
  }

  isActive(key: string): boolean {
    return this.active.has(key)
  }

  private keysForSession(sessionId: string): string[] {
    const keys = new Set<string>([
      ...this.pending.keys(),
      ...this.active,
      ...this.deferredUntilIdle,
      ...this.cooldownUntil.keys(),
    ])
    return [...keys].filter((key) => isNameGenerationAttemptKeyForSession(key, sessionId))
  }

  private schedule(
    key: string,
    sessionId: string,
    task: NamingTask,
    expectedIdentity?: string,
    delayMs?: number
  ): void {
    if (this.active.has(key) || this.pending.has(key)) return
    if (!this.canSchedule(key)) return

    const timer = this.dependencies.scheduler.schedule(
      () => this.runScheduled(key, sessionId, task, expectedIdentity),
      delayMs ?? 1_000
    )
    this.pending.set(key, timer)
  }

  private canSchedule(key: string): boolean {
    // Once scheduled, later Session updates must not reset the timer. Streaming
    // chunks and agent-mode tool rounds could otherwise defer naming forever.
    if (this.active.has(key) || this.pending.has(key)) return false

    // An earlier schedule deferred while the conversation was generating; the
    // idle call is the re-arm that deferral was waiting for.
    this.deferredUntilIdle.delete(key)

    const cooldownUntil = this.cooldownUntil.get(key)
    if (cooldownUntil !== undefined) {
      if (Date.now() < cooldownUntil) return false
      this.cooldownUntil.delete(key)
    }

    return true
  }

  private async runScheduled(
    key: string,
    sessionId: string,
    task: NamingTask,
    expectedIdentity?: string
  ): Promise<void> {
    // Release pending before the async eligibility read so a later, eligible
    // renderer update can schedule a replacement attempt.
    this.pending.delete(key)
    const session = await this.dependencies.sessions.getSessionHeader(sessionId)
    if (!session || !task.canWrite(session) || this.active.has(key)) return
    const identity = namingIdentity(session)
    if (expectedIdentity !== undefined && expectedIdentity !== identity) return

    this.active.add(key)
    try {
      // Name right away, even while the first reply is still generating: the title
      // comes from the first prompt either way, and naming early reads better.
      // generate() still tries the engine's stored title before any model call.
      if (await this.generate(sessionId, task.mode, task.locale, task.canWrite)) return

      const current = await this.dependencies.sessions.getSessionHeader(sessionId)
      if (!current) return
      // A superseded conversation is not a retryable failure. Cooling it down
      // would block the replacement thread from using the session-scoped key.
      if (namingIdentity(current) !== identity) return
      if (current.summary.generatingMessageCount > 0) {
        this.deferredUntilIdle.add(key)
      } else {
        this.cooldownUntil.set(key, Date.now() + NAME_GENERATION_IDLE_COOLDOWN_MS)
      }
    } finally {
      this.active.delete(key)
    }
  }

  private async generate(
    sessionId: string,
    mode: GeneratedNameWriteMode,
    locale?: Language,
    canWrite: (session: SessionHeaderRead) => boolean = ALWAYS_ELIGIBLE
  ): Promise<boolean> {
    const session = await this.dependencies.sessions.getSessionHeader(sessionId)
    const globalSettings = this.dependencies.settings.getSettings()
    if (!session) return false

    const expectedIdentity = namingIdentity(session)
    const settings = this.buildSettings(session.header, globalSettings)
    try {
      const messages = await this.namingMessages(session)
      // A transient missing read must not submit the naming instruction alone.
      if (!messages.some((message) => message.role === 'user')) return false
      const attachmentContext = this.dependencies.attachmentContent
        ? await readNamingAttachments(messages, this.dependencies.attachmentContent, settings)
        : undefined
      // A cached engine title has no guarantee that parsed attachments were
      // visible to its naming prompt. Use one client naming call when we have
      // meaningful attachment content; otherwise retain the stored-title path.
      if (!attachmentContext) {
        const storedOutcome = await this.commitStoredName(sessionId, mode, canWrite, expectedIdentity, messages)
        if (storedOutcome !== undefined) return storedOutcome
      }
      const model = await this.dependencies.models.createModel(settings)
      const language = locale ?? globalSettings.language
      const prompt = nameConversation(messages, this.dependencies.getLanguageName(language), attachmentContext)
      const modelMessages = await this.dependencies.toModelMessages(prompt, model)
      const budget = await this.dependencies.createInferenceBudget?.(sessionId, messages, settings, globalSettings)
      const text = budget
        ? await readBudgetedText(model, modelMessages, { sessionId, inferenceBudget: budget })
        : (await model.chat(modelMessages, { sessionId })).contentParts
          ?.flatMap((part) => part.type === 'text' ? [part.text] : []).join('') ?? ''
      let name = sanitizeGeneratedSessionName(text)
      if (isNamingInstructionEcho(name)) {
        const opening = messages.find((message) => message.role === 'user' && getMessageText(message).trim())
        name = opening ? fallbackConversationName(getMessageText(opening)) : ''
      }
      if (!name) return false
      const current = await this.dependencies.sessions.getSessionHeader(sessionId)
      if (!current || namingIdentity(current) !== expectedIdentity || !canWrite(current)) return false
      return await this.writeGeneratedName(session, name, mode, canWrite !== ALWAYS_ELIGIBLE)
    } catch (error: unknown) {
      if (error instanceof SessionNotFoundError) return false
      if (!isExpectedGenerationError(error)) {
        this.dependencies.reportUnexpectedError(error)
      }
      return false
    }
  }

  /**
   * undefined when there is nothing to consult, the engine has no title to give,
   * or the read failed (generation continues); true/false exactly as a generated
   * write would have answered. A `pending` answer is re-read a bounded number of
   * times: the engine may still be producing the title, and generating a second
   * copy while it is one write away would be redundant.
   */
  private async commitStoredName(
    sessionId: string,
    mode: GeneratedNameWriteMode,
    canWrite: (session: SessionHeaderRead) => boolean,
    expectedIdentity: string,
    messages: Message[]
  ): Promise<boolean | undefined> {
    const lookup = this.dependencies.lookupStoredName
    if (!lookup) return undefined
    for (let retry = 0; ; retry += 1) {
      let outcome: StoredTitleLookupOutcome
      try {
        outcome = await lookup(sessionId)
      } catch (error: unknown) {
        // The read is an optimization; generation must survive it.
        this.dependencies.reportUnexpectedError(error)
        return undefined
      }
      let name = outcome.status === 'resolved' ? sanitizeGeneratedSessionName(outcome.title) : ''
      if (isNamingInstructionEcho(name)) {
        const opening = messages.find((message) => message.role === 'user' && getMessageText(message).trim())
        name = opening ? fallbackConversationName(getMessageText(opening)) : ''
      }
      if (name) {
        // The same guards a generated name passes: the conversation must be the one
        // scheduled, and the title slot must still be free, so a manually assigned
        // name in between is never replaced by the stored one.
        const current = await this.dependencies.sessions.getSessionHeader(sessionId)
        if (!current || namingIdentity(current) !== expectedIdentity || !canWrite(current)) return false
        return this.writeGeneratedName(current, name, mode, canWrite !== ALWAYS_ELIGIBLE)
      }
      if (outcome.status !== 'pending' || retry >= STORED_TITLE_LOOKUP_RETRIES) return undefined
      if (!(await this.waitForStoredTitleRetry(sessionId))) return false
      const waited = await this.dependencies.sessions.getSessionHeader(sessionId)
      if (!waited || namingIdentity(waited) !== expectedIdentity || !canWrite(waited)) return false
    }
  }

  /**
   * A bounded pause between stored-title reads. Resolves false when the wait was
   * cancelled because the session's naming state was cleared, so the read loop
   * stops instead of outliving the conversation.
   */
  private waitForStoredTitleRetry(sessionId: string): Promise<boolean> {
    const waits = this.storedTitleWaits.get(sessionId) ?? new Set<() => void>()
    this.storedTitleWaits.set(sessionId, waits)
    return new Promise<boolean>((resolve) => {
      let done = false
      const finish = (value: boolean): void => {
        if (done) return
        done = true
        waits.delete(cancel)
        if (waits.size === 0) this.storedTitleWaits.delete(sessionId)
        resolve(value)
      }
      const cancel = (): void => {
        task.cancel()
        finish(false)
      }
      const task = this.dependencies.scheduler.schedule(() => finish(true), STORED_TITLE_LOOKUP_RETRY_DELAY_MS)
      waits.add(cancel)
    })
  }

  private async namingMessages(source: SessionHeaderRead): Promise<Message[]> {
    const read = await this.dependencies.sessions.readSessionNamingMessages({
      sessionId: source.header.id,
      expectedRevision: source.revision,
    })
    return read?.messages ?? []
  }

  private async writeGeneratedName(
    source: SessionHeaderRead,
    name: string,
    mode: GeneratedNameWriteMode,
    onlyPending: boolean
  ): Promise<boolean> {
    const result = await this.dependencies.sessions.executeStructureCommand(source.header.id, {
      action: 'thread-title-commit',
      threadId: source.activeThreadId,
      expectedFirstNamingUserMessageId: source.summary.firstNamingUserMessageId ?? null,
      name,
      mode,
      onlyPending,
    })
    return result?.applied ?? false
  }

  private buildSettings(session: SessionHeader, globalSettings: Settings): SessionSettings {
    return {
      ...globalSettings,
      ...session.settings,
      ...(session.type === 'picture' ? { modelId: 'gpt-4o-mini' } : {}),
      ...(globalSettings.threadNamingModel
        ? {
            provider: globalSettings.threadNamingModel.provider as ModelProvider,
            modelId: globalSettings.threadNamingModel.model,
          }
        : {}),
    }
  }
}
