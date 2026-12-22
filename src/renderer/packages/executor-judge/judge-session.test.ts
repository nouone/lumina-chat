import type { ModelInterface, ModelStreamPart } from '@shared/models/types'
import type { Message, ProviderModelInfo } from '@shared/types'
import type { ModelMessage } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import * as registry from '@/packages/model-registry/enrich'
import platform from '@/platform'
import { settingsStore } from '@/stores/settingsStore'
import {
  _resetJudgeControllersForTests,
  buildDefaultJudgeToolset,
  buildJudgeLabel,
  buildJudgeSystemPrompt,
  cancelAllJudgeSessions,
  getJudgeSessionController,
  JudgeSessionController,
  resolveJudgeReasoning,
  resolveJudgeSelection,
  resolveSessionMaxCycles,
  type JudgePartUpdate,
  type JudgeRuntimeDeps,
} from './judge-session'

// Desktop PTC bridge stand-ins: assigned directly onto the platform instance so
// buildDefaultJudgeToolset can run in tests without replacing TestPlatform.
const platformMembers = platform as unknown as Record<string, unknown>
const PTC_STUBS: Record<string, unknown> = {
  sandboxPtcExec: vi.fn(async () => ({ status: 'completed' })),
  sandboxPtcAttach: vi.fn(async () => ({ status: 'completed' })),
  sandboxPtcCancel: vi.fn(async () => ({ cancelled: false })),
  onPtcBridgeRequest: vi.fn(() => () => {}),
  sandboxPtcBridgeResponse: vi.fn(),
  sandboxPtcBridgeResume: vi.fn(),
  getPlatform: vi.fn(async () => 'win32'),
}

async function withPtcBridge<T>(run: () => T | Promise<T>): Promise<T> {
  const previous = new Map<string, unknown>()
  for (const [name, stub] of Object.entries(PTC_STUBS)) {
    previous.set(name, platformMembers[name])
    platformMembers[name] = stub
  }
  try {
    return run()
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete platformMembers[name]
      else platformMembers[name] = value
    }
  }
}

function fakeModel(
  responses: Array<string | { text: string; throwWith?: unknown }>,
  /** Yield a successful run_program tool-result before every finish part. */
  withToolEvidence = false
): ModelInterface {
  let call = 0
  return {
    name: 'fake',
    modelId: 'fake-model',
    isSupportVision: () => false,
    isSupportToolUse: () => true,
    isSupportSystemMessage: () => true,
    chat: vi.fn(),
    chatStream: vi.fn(async function* (): AsyncGenerator<ModelStreamPart> {
      const index = call++
      const response = responses[Math.min(index, responses.length - 1)]
      if (typeof response === 'object' && response.throwWith) throw response.throwWith
      const text = typeof response === 'string' ? response : response.text
      yield { type: 'text-delta', text } as ModelStreamPart
      if (withToolEvidence) {
        yield {
          type: 'tool-result',
          toolCallId: `tc-${index}`,
          toolName: 'run_program',
          input: { code: 'stub' },
          output: { status: 'completed', result: '"ok"', usage: { bridgeCalls: 2, consoleChars: 0, durationMs: 5 } },
        } as unknown as ModelStreamPart
      }
      yield {
        type: 'finish',
        finishReason: 'stop',
        usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
      } as unknown as ModelStreamPart
    }),
    normalizeCompletedResponse: (parts: Message['contentParts']) => parts,
    paint: vi.fn(),
  } as unknown as ModelInterface
}

/** Default verification-tools seam: the Judge has tools, so a pass is a real approval. */
const stubJudgeTools: Pick<JudgeRuntimeDeps, 'buildJudgeTools'> = {
  buildJudgeTools: async () => ({ run_program: { description: 'stub' } }) as unknown as import('ai').ToolSet,
}

function fakeDeps(options: {
  executorResponses: Array<string | { text: string; throwWith?: unknown }>
  judgeResponses: Array<string | { text: string; throwWith?: unknown }>
}): JudgeRuntimeDeps {
  return {
    createExecutor: async () => fakeModel(options.executorResponses),
    createJudge: async () => ({ model: fakeModel(options.judgeResponses, true), label: 'judge:fake' }),
    ...stubJudgeTools,
  }
}

function request(overrides: Partial<Parameters<JudgeSessionController['review']>[0]> = {}) {
  const updates: JudgePartUpdate[] = []
  return {
    updates,
    req: {
      sessionId: 'session-1',
      taskText: 'Do the thing',
      executorText: 'executor work product',
      onPartUpdate: (update: JudgePartUpdate) => updates.push(update),
      ...overrides,
    } satisfies Parameters<JudgeSessionController['review']>[0],
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('buildJudgeLabel', () => {
  // Custom providers carry UUID ids; the review card must never show one.
  it('resolves the model nickname and provider display name', () => {
    const previous = settingsStore.getState()
    try {
      settingsStore.setState({
        customProviders: [
          { id: 'a1b2c3d4-0000-0000-0000-000000000000', name: 'Lamina', isCustom: true },
        ] as never,
        providers: {
          'a1b2c3d4-0000-0000-0000-000000000000': {
            models: [{ modelId: 'qwen3.8-flash', nickname: 'Qwen 3.8 Flash' }],
          },
        } as never,
      })
      expect(buildJudgeLabel('a1b2c3d4-0000-0000-0000-000000000000', 'qwen3.8-flash')).toBe(
        'Qwen 3.8 Flash (Lamina)'
      )
    } finally {
      settingsStore.setState(previous)
    }
  })

  it('falls back to the raw model id and never shows a bare UUID', () => {
    const previous = settingsStore.getState()
    try {
      settingsStore.setState({ customProviders: [] as never, providers: {} as never })
      expect(buildJudgeLabel('a1b2c3d4-0000-0000-0000-000000000000', 'some-model')).toBe('some-model')
    } finally {
      settingsStore.setState(previous)
    }
  })
})

describe('default Judge toolset workspace inheritance', () => {
  // Regression: the Judge inherited no workspace anchor, so its read/search
  // tools had no valid base: relative paths failed on a missing session
  // sandbox and absolute-path reads fell back to the application directory.
  it('inherits the Executor session working directories as the Judge workspace boundary', async () => {
    await withPtcBridge(async () => {
      const toolset = await buildDefaultJudgeToolset([String.raw`H:\strata\lamina`])
      expect(toolset).toBeDefined()
      const description = (toolset?.run_program as { description?: string } | undefined)?.description ?? ''
      expect(description).toContain(String.raw`H:\strata\lamina`)
      expect(description).toContain('absolute paths under these roots')
      expect(description).toContain('Judge Mode')
    })
  })

  it('fails closed when the session grants no working directories', async () => {
    await withPtcBridge(async () => {
      const toolset = await buildDefaultJudgeToolset([])
      const description = (toolset?.run_program as { description?: string } | undefined)?.description ?? ''
      expect(description).toContain('No workspace roots are authorized')
      expect(description).not.toContain('Authorized workspace roots')
    })
  })
})

describe('buildJudgeSystemPrompt', () => {
  it('defaults the verdict string language to English', () => {
    const prompt = buildJudgeSystemPrompt()
    expect(prompt).toContain('in English, the user')
    expect(prompt).toContain('Respond with ONLY the JSON verdict described in the task.')
  })

  it('follows the language selected in Settings', () => {
    expect(buildJudgeSystemPrompt('简体中文')).toContain('in 简体中文, the user')
  })

  it('falls back to English for blank language names', () => {
    expect(buildJudgeSystemPrompt('  ')).toContain('in English, the user')
  })

  it('classifies findings by severity and blocks only Critical/Major', () => {
    const prompt = buildJudgeSystemPrompt()
    expect(prompt).toContain('Critical (security vulnerabilities, data loss, crashes)')
    expect(prompt).toContain('Major (functional defects, resource leaks, unmet requirements, regressions)')
    expect(prompt).toContain('Minor (maintainability issues and noncritical inconsistencies)')
    expect(prompt).toContain('Informational (inaccurate line numbers, documentation discrepancies, test-count differences)')
    expect(prompt).toContain('Only Critical and Major findings block approval or trigger a correction cycle')
    expect(prompt).toContain('executable tests, the actual implementation behavior, and the acceptance criteria')
    expect(prompt).toContain('Distinguish a failed verification')
    expect(prompt).toContain('from an unavailable verification')
  })
})

describe('resolveJudgeSelection', () => {
  it('falls back to the session model when no Judge override is set', () => {
    expect(resolveJudgeSelection({ provider: 'p1', modelId: 'm1' })).toEqual({ provider: 'p1', modelId: 'm1' })
  })
  it('prefers explicit Judge provider/model overrides', () => {
    expect(
      resolveJudgeSelection({
        provider: 'p1',
        modelId: 'm1',
        executorJudge: { judgeProvider: 'chatgpt-subscription', judgeModelId: 'gpt-5' },
      })
    ).toEqual({ provider: 'chatgpt-subscription', modelId: 'gpt-5' })
  })
})

describe('resolveSessionMaxCycles', () => {
  it('defaults and honors the per-chat override', () => {
    expect(resolveSessionMaxCycles(undefined)).toBe(3)
    expect(resolveSessionMaxCycles({ executorJudge: { maxCycles: 2 } })).toBe(2)
    expect(resolveSessionMaxCycles({ executorJudge: { maxCycles: 99 } })).toBe(5)
  })
})

describe('JudgeSessionController', () => {
  it('does not build workspace tools for a conversation-only review', async () => {
    const controller = new JudgeSessionController()
    const buildJudgeTools = vi.fn(stubJudgeTools.buildJudgeTools!)
    controller.setDeps({
      ...fakeDeps({ executorResponses: [], judgeResponses: ['{"status":"unverified","summary":"Conversation only"}'] }),
      buildJudgeTools,
    })
    const { req } = request({ allowWorkspaceTools: false })
    const record = await controller.review(req)
    expect(record?.status).toBe('unverified')
    expect(buildJudgeTools).not.toHaveBeenCalled()
  })

  it('manual review: reviews the seeded output once without calling the Executor', async () => {
    const controller = new JudgeSessionController()
    controller.setDeps(fakeDeps({ executorResponses: ['should not run'], judgeResponses: ['{"status":"pass","summary":"ok"}'] }))
    const { req, updates } = request()
    const record = await controller.review({ ...req, mode: 'manual' })
    expect(record?.status).toBe('pass')
    expect(record?.cycles).toHaveLength(1)
    expect(updates.at(-1)?.status).toBe('pass')
    expect(updates[0]).toMatchObject({ status: 'running', cycle: 1, mode: 'manual', maxCycles: 1 })
  })

  it('manual review reports issues without correcting', async () => {
    const controller = new JudgeSessionController()
    controller.setDeps(
      fakeDeps({ executorResponses: ['unused'], judgeResponses: ['{"status":"needs_correction","issues":["bug A"]}'] })
    )
    const { req, updates } = request()
    const record = await controller.review({ ...req, mode: 'manual' })
    expect(record?.status).toBe('max_cycles')
    expect(updates.at(-1)?.issues).toEqual(['bug A'])
  })

  it('supervised: parks at the gate, approves, and runs the correction cycle', async () => {
    const controller = new JudgeSessionController()
    const executor = fakeModel(['corrected v1'])
    controller.setDeps({
      createExecutor: async () => executor,
      createJudge: async () => ({
        model: fakeModel(
          ['{"status":"needs_correction","issues":["bug A"]}', '{"status":"pass","summary":"fixed"}'],
          true
        ),
        label: 'judge:fake',
      }),
      ...stubJudgeTools,
    })
    const { req, updates } = request()
    const run = controller.review({ ...req, mode: 'supervised', maxCycles: 3 })
    // Wait until the gate parks the run.
    for (let i = 0; i < 20 && !updates.some((u) => u.status === 'awaiting_approval'); i++) await tick()
    expect(updates.some((u) => u.status === 'awaiting_approval')).toBe(true)
    expect(controller.isRunning).toBe(true)
    expect(controller.approve()).toBe(true)
    const record = await run
    expect(record?.status).toBe('pass')
    expect(record?.cycles).toHaveLength(2)
    expect((executor.chatStream as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1)
    expect(updates.at(-1)?.status).toBe('pass')
  })

  it('routes approved correction to the managed Executor and never the bare model', async () => {
    const controller = new JudgeSessionController()
    const executor = fakeModel(['bare model must not be invoked'])
    const runCorrection = vi.fn(async (_instruction: string, _anchor: string | undefined, _signal: AbortSignal, _autonomous: boolean) =>
      ({ replyId: 'managed-reply', text: 'Persisted corrected work.' }))
    controller.setDeps({
      createExecutor: async () => executor,
      createJudge: async () => ({
        model: fakeModel(['{"status":"needs_correction","issues":["bug A"]}', '{"status":"pass","summary":"fixed"}'], true),
        label: 'judge:fake',
      }),
      runCorrection,
      ...stubJudgeTools,
    })
    const { req, updates } = request({ replyId: 'original-reply' })
    const run = controller.review({ ...req, mode: 'supervised', maxCycles: 3 })
    for (let i = 0; i < 20 && !controller['gateResolvers'].length; i++) await tick()
    expect(runCorrection).not.toHaveBeenCalled()
    expect(controller.approve()).toBe(true)
    expect((await run)?.status).toBe('pass')
    expect(runCorrection).toHaveBeenCalledOnce()
    expect(runCorrection).toHaveBeenCalledWith(expect.stringContaining('bug A'), 'original-reply', expect.any(AbortSignal), false)
    expect(executor.chatStream).not.toHaveBeenCalled()
    expect(updates.at(-1)?.status).toBe('pass')
  })

  it('stamps one run-scoped conversationLabel on every Executor and Judge call', async () => {
    const controller = new JudgeSessionController()
    const executor = fakeModel(['corrected v1'])
    const judge = fakeModel(
      ['{"status":"needs_correction","issues":["bug A"]}', '{"status":"pass","summary":"fixed"}'],
      true
    )
    controller.setDeps({
      createExecutor: async () => executor,
      createJudge: async () => ({ model: judge, label: 'judge:fake' }),
      ...stubJudgeTools,
    })
    const { req } = request()
    const run = controller.review({ ...req, mode: 'supervised', maxCycles: 3 })
    for (let i = 0; i < 20 && !controller['gateResolvers'].length; i++) await tick()
    expect(controller['gateResolvers'].length).toBe(1)
    controller.approve()
    const record = await run
    expect(record?.status).toBe('pass')
    const labels = [
      ...(executor.chatStream as ReturnType<typeof vi.fn>).mock.calls.map(
        (call) => (call[1] as { conversationLabel?: string }).conversationLabel
      ),
      ...(judge.chatStream as ReturnType<typeof vi.fn>).mock.calls.map(
        (call) => (call[1] as { conversationLabel?: string }).conversationLabel
      ),
    ]
    // One stable identity for the whole run (regression: unlabeled side calls
    // made the engine register a new conversation per request, live 2026-12-08).
    expect(labels).toHaveLength(3)
    expect(new Set(labels).size).toBe(1)
    // Exactly 8 pill-safe characters: Lamina's own-canonical-id shape and the
    // cache-delete route's addressing limit (see buildRunLabel).
    expect(labels[0]).toMatch(/^ej[0-9a-z]{6}$/)
    // The label never doubles as the chat's cache key.
    for (const call of [
      ...(executor.chatStream as ReturnType<typeof vi.fn>).mock.calls,
      ...(judge.chatStream as ReturnType<typeof vi.fn>).mock.calls,
    ]) {
      expect((call[1] as { conversationCacheKey?: boolean }).conversationCacheKey).toBe(false)
    }
  })

  it('deletes the run conversation through the seam on termination', async () => {
    const controller = new JudgeSessionController()
    const deleted: Array<[string, string]> = []
    controller.setDeps({
      ...fakeDeps({ executorResponses: ['x'], judgeResponses: ['{"status":"pass","summary":"ok"}'] }),
      deleteRunConversation: async (sessionId, label) => {
        deleted.push([sessionId, label])
      },
    })
    const { req } = request()
    const record = await controller.review({ ...req, mode: 'manual' })
    expect(record?.status).toBe('pass')
    // The detached cleanup lands before the run promise settles its callers'
    // continuation only after a microtask flush.
    await tick()
    expect(deleted).toHaveLength(1)
    expect(deleted[0][0]).toBe(req.sessionId)
    expect(deleted[0][1]).toMatch(/^ej[0-9a-z]{6}$/)
  })

  it('supervised: reject stops the run as stopped_by_user', async () => {
    const controller = new JudgeSessionController()
    controller.setDeps(
      fakeDeps({ executorResponses: ['x'], judgeResponses: ['{"status":"needs_correction","issues":["bug A"]}'] })
    )
    const { req } = request()
    const run = controller.review({ ...req, mode: 'supervised', maxCycles: 3 })
    for (let i = 0; i < 20 && !controller['gateResolvers'].length; i++) await tick()
    expect(controller.reject()).toBe(true)
    const record = await run
    expect(record?.status).toBe('stopped_by_user')
  })

  it('pause holds the gate and resume releases it', async () => {
    const controller = new JudgeSessionController()
    controller.setDeps(
      fakeDeps({
        executorResponses: ['corrected'],
        judgeResponses: ['{"status":"needs_correction","issues":["a"]}', '{"status":"pass"}'],
      })
    )
    const { req } = request()
    const run = controller.review({ ...req, mode: 'supervised', maxCycles: 3 })
    for (let i = 0; i < 20 && !controller['gateResolvers'].length; i++) await tick()
    expect(controller.pause()).toBe(true)
    expect(controller.isPaused).toBe(true)
    controller.approve() // decision queued while paused
    await tick()
    expect(controller['gateResolvers'].length).toBe(0) // still parked on pause
    expect(controller.resume()).toBe(true)
    const record = await run
    expect(record?.status).toBe('pass')
  })

  it('steering notes join the correction issues', async () => {
    const controller = new JudgeSessionController()
    const executor = fakeModel(['corrected'])
    controller.setDeps({
      createExecutor: async () => executor,
      createJudge: async () => ({
        model: fakeModel(['{"status":"needs_correction","issues":["bug A"]}', '{"status":"pass"}']),
        label: 'judge:fake',
      }),
    })
    const { req } = request()
    const run = controller.review({ ...req, mode: 'supervised', maxCycles: 3 })
    for (let i = 0; i < 20 && !controller['gateResolvers'].length; i++) await tick()
    expect(controller.steer('also fix the typo')).toBe(true)
    controller.approve()
    await run
    const executorCalls = (executor.chatStream as ReturnType<typeof vi.fn>).mock.calls
    const correctionMessages = JSON.stringify(executorCalls[0][0])
    expect(correctionMessages).toContain('bug A')
    expect(correctionMessages).toContain('also fix the typo')
  })

  it('cancel releases a parked gate and ends the run', async () => {
    const controller = new JudgeSessionController()
    controller.setDeps(
      fakeDeps({ executorResponses: ['x'], judgeResponses: ['{"status":"needs_correction","issues":["a"]}'] })
    )
    const { req, updates } = request()
    const run = controller.review({ ...req, mode: 'supervised', maxCycles: 3 })
    for (let i = 0; i < 20 && !controller['gateResolvers'].length; i++) await tick()
    expect(controller.cancel()).toBe(true)
    const record = await run
    expect(['stopped_by_user', 'cancelled']).toContain(record?.status)
    expect(updates.at(-1)?.status).toBe(record?.status === 'cancelled' ? 'cancelled' : 'stopped_by_user')
  })

  it('rejects a second concurrent run', async () => {
    const controller = new JudgeSessionController()
    controller.setDeps(
      fakeDeps({ executorResponses: ['x'], judgeResponses: ['{"status":"needs_correction","issues":["a"]}'] })
    )
    const { req } = request()
    const first = controller.review({ ...req, mode: 'supervised' })
    for (let i = 0; i < 20 && !controller['gateResolvers'].length; i++) await tick()
    const second = await controller.review({ ...req, mode: 'manual' })
    expect(second).toBeNull()
    controller.cancel()
    await first
  })

  it('ends as unverified when the Judge runtime provides no verification tools', async () => {
    const controller = new JudgeSessionController()
    controller.setDeps({
      createExecutor: async () => fakeModel(['x']),
      createJudge: async () => ({ model: fakeModel(['{"status":"pass","summary":"ok"}']), label: 'judge:fake' }),
    })
    const { req, updates } = request()
    const record = await controller.review({ ...req, mode: 'manual' })
    // A pass without verification tools is never an approval (fail-closed).
    expect(record?.status).toBe('unverified')
    expect(record?.error).toMatch(/downgraded/i)
    expect(updates.at(-1)?.status).toBe('unverified')
  })

  it('cancelAllJudgeSessions cancels every active run in the registry', async () => {
    _resetJudgeControllersForTests()
    const controller = getJudgeSessionController('session-cancel-all')
    controller.setDeps(
      fakeDeps({ executorResponses: ['x'], judgeResponses: ['{"status":"needs_correction","issues":["a"]}'] })
    )
    const { req } = request()
    const run = controller.review({ ...req, mode: 'supervised', maxCycles: 3 })
    for (let i = 0; i < 20 && !controller['gateResolvers'].length; i++) await tick()

    // The app-exit sweep cancels the parked run exactly once.
    expect(cancelAllJudgeSessions()).toBe(1)
    const record = await run
    expect(['stopped_by_user', 'cancelled']).toContain(record?.status)
    // Idle or unknown sessions are untouched by later sweeps.
    expect(cancelAllJudgeSessions()).toBe(0)
    _resetJudgeControllersForTests()
  })

  it('manual correction seeds the issues as steering notes', async () => {
    const controller = new JudgeSessionController()
    const executor = fakeModel(['corrected'])
    controller.setDeps({
      createExecutor: async () => executor,
      createJudge: async () => ({
        model: fakeModel(['{"status":"pass","summary":"ok"}'], true),
        label: 'judge:fake',
      }),
      ...stubJudgeTools,
    })
    const { req } = request()
    const record = await controller.correct({ ...req, issues: ['bug A', 'bug B'], maxCycles: 2 })
    expect(record?.status).toBe('pass')
    const executorCalls = (executor.chatStream as ReturnType<typeof vi.fn>).mock.calls
    const correctionMessages = JSON.stringify(executorCalls[0][0])
    expect(correctionMessages).toContain('bug A')
    expect(correctionMessages).toContain('bug B')
  })
})

describe('resolveJudgeReasoning', () => {
  /** Runs fn with provider model entries staged in the settings store. */
  function withProviderModels(providerId: string, models: ProviderModelInfo[], fn: () => void) {
    const previous = settingsStore.getState()
    try {
      settingsStore.setState({
        providers: { ...((previous.providers as Record<string, unknown>) ?? {}), [providerId]: { models } },
      } as never)
      fn()
    } finally {
      settingsStore.setState(previous)
    }
  }

  it('uses enriched registry capability when the Judge model has only an ID in settings', () => {
    const enrich = vi.spyOn(registry, 'enrichModelsFromRegistry').mockImplementation((models, provider) =>
      provider === 'openrouter'
        ? models.map((model) => ({ ...model, capabilities: ['reasoning'] }))
        : models
    )
    try {
      expect(resolveJudgeReasoning({}, 'openrouter', 'vendor/new-reasoning-model')).toEqual({
        level: 'medium',
        providerOptions: { openrouter: { reasoning: { effort: 'medium', exclude: false } } },
      })
      expect(enrich).toHaveBeenCalledWith([{ modelId: 'vendor/new-reasoning-model' }], 'openrouter')
    } finally {
      enrich.mockRestore()
    }
  })

  it('defaults to Medium and maps the level per provider family', () => {
    // Lamina / Strata: custom OpenAI-compatible model with the strata control.
    withProviderModels('custom-provider-lamina', [{ modelId: 'qwen-local', reasoningControl: 'strata' } as never], () => {
      expect(resolveJudgeReasoning({}, 'custom-provider-lamina', 'qwen-local')).toEqual({
        level: 'medium',
        providerOptions: { openaiCompatible: { reasoningEffort: 'medium' } },
      })
    })
    // OpenRouter: official reasoning API parameters.
    expect(resolveJudgeReasoning({}, 'openrouter', 'openai/gpt-5.1')).toEqual({
      level: 'medium',
      providerOptions: { openrouter: { reasoning: { effort: 'medium', exclude: false } } },
    })
    // OpenAI chat completions: reasoning_effort.
    expect(resolveJudgeReasoning({}, 'openai', 'gpt-5.1')).toEqual({
      level: 'medium',
      providerOptions: { openai: { reasoningEffort: 'medium' } },
    })
    // Anthropic: effort models get the effort param.
    expect(resolveJudgeReasoning({}, 'claude', 'claude-opus-4-5')).toEqual({
      level: 'medium',
      providerOptions: { claude: { effort: 'medium' } },
    })
  })

  it('honors per-chat overrides over the Medium default', () => {
    withProviderModels('custom-provider-lamina', [{ modelId: 'qwen-local', reasoningControl: 'strata' } as never], () => {
      expect(
        resolveJudgeReasoning(
          { executorJudge: { judgeReasoningEffort: 'off' } },
          'custom-provider-lamina',
          'qwen-local'
        )
      ).toEqual({ level: 'off', providerOptions: { openaiCompatible: { reasoningEffort: 'none' } } })
      expect(
        resolveJudgeReasoning(
          { executorJudge: { judgeReasoningEffort: 'high' } },
          'custom-provider-lamina',
          'qwen-local'
        )
      ).toEqual({ level: 'high', providerOptions: { openaiCompatible: { reasoningEffort: 'high' } } })
    })
  })

  it('falls back to the global default when the chat sets none', () => {
    const previous = settingsStore.getState()
    try {
      settingsStore.setState({ executorJudge: { judgeReasoningEffort: 'high' } } as never)
      expect(resolveJudgeReasoning({}, 'openai', 'gpt-5.1')).toEqual({
        level: 'high',
        providerOptions: { openai: { reasoningEffort: 'high' } },
      })
    } finally {
      // Restore with a DEFINED empty object: the settings service persists
      // through JSON-style updates that drop `undefined` keys, so restoring
      // the captured state's missing executorJudge would leave 'high' stale.
      settingsStore.setState({ executorJudge: {} } as never)
      settingsStore.setState(previous)
    }
  })

  it('maps ChatGPT Subscription efforts through the model capability list', () => {
    withProviderModels(
      'chatgpt-subscription',
      [{ modelId: 'gpt-5-sub', apiStyle: 'openai-responses', reasoningEfforts: ['minimal', 'low', 'medium', 'high'] }],
      () => {
        expect(resolveJudgeReasoning({}, 'chatgpt-subscription', 'gpt-5-sub')).toEqual({
          level: 'medium',
          providerOptions: { openai: { reasoningEffort: 'medium', forceReasoning: true } },
        })
      }
    )
    // A model whose levels skip medium must not be forced to it: no parameters.
    withProviderModels(
      'chatgpt-subscription',
      [{ modelId: 'gpt-5-mini-sub', apiStyle: 'openai-responses', reasoningEfforts: ['low', 'high'] }],
      () => {
        expect(resolveJudgeReasoning({}, 'chatgpt-subscription', 'gpt-5-mini-sub')).toEqual({ level: 'default' })
      }
    )
  })

  it('returns nothing for models without reasoning control', () => {
    withProviderModels('custom-provider-lamina', [{ modelId: 'plain-model' }], () => {
      expect(resolveJudgeReasoning({}, 'custom-provider-lamina', 'plain-model')).toEqual({})
    })
  })

  it('reports the effective effort on the run updates', async () => {
    const controller = new JudgeSessionController()
    controller.setDeps({
      createExecutor: async () => fakeModel(['work']),
      createJudge: async () => ({
        model: fakeModel(['{"status":"pass","summary":"ok"}'], true),
        label: 'judge:fake',
        reasoningEffort: 'medium' as const,
        providerOptions: { openaiCompatible: { reasoningEffort: 'medium' } },
      }),
      ...stubJudgeTools,
    })
    const { req, updates } = request()
    const record = await controller.review(req)
    expect(record?.status).toBe('pass')
    expect(updates.some((update) => update.judgeReasoningEffort === 'medium')).toBe(true)
  })

  it('admission gating: a second review dispatches only after the first releases its slot', async () => {
    // Both reviews schedule against the shared scheduler; the default
    // provider allows one concurrent request, so the second review must
    // wait for whenRunning() before its deps fire.
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const firstCreateJudge = vi.fn(async () => {
      await firstGate
      return { model: fakeModel(['{"status":"pass","summary":"ok"}'], true), label: 'judge:fake' }
    })
    const first = new JudgeSessionController()
    first.setDeps({ createExecutor: async () => fakeModel([]), createJudge: firstCreateJudge, ...stubJudgeTools })

    const secondCreateExecutor = vi.fn(async () => fakeModel([]))
    const secondCreateJudge = vi.fn(async () => ({
      model: fakeModel(['{"status":"pass","summary":"ok"}'], true),
      label: 'judge:fake',
    }))
    const second = new JudgeSessionController()
    second.setDeps({ createExecutor: secondCreateExecutor, createJudge: secondCreateJudge, ...stubJudgeTools })

    const firstRun = first.review(request().req)
    await vi.waitFor(() => expect(firstCreateJudge).toHaveBeenCalled())

    // The second review is queued behind the first: its dispatch must not
    // fire until the first releases its slot.
    const secondRun = second.review(request().req)
    await tick()
    expect(secondCreateExecutor).not.toHaveBeenCalled()
    expect(secondCreateJudge).not.toHaveBeenCalled()

    releaseFirst()
    await Promise.all([firstRun, secondRun])
    expect(secondCreateExecutor).toHaveBeenCalled()
    expect(secondCreateJudge).toHaveBeenCalled()
  })
})