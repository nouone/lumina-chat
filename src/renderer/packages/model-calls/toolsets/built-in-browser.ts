import {
  BUILT_IN_BROWSER_MAX_TABS,
  BUILT_IN_BROWSER_MAX_UPLOAD_FILES,
  BUILT_IN_BROWSER_TOOL_NAME,
  type BuiltInBrowserCommand,
  type BuiltInBrowserDownload,
  type BuiltInBrowserPageEvents,
  type BuiltInBrowserPageView,
  type BuiltInBrowserRequest,
  type BuiltInBrowserRunPage,
  type BuiltInBrowserUploadFile,
  type BuiltInBrowserUploadRequest,
  builtInBrowserCommandOf,
} from '@shared/built-in-browser'
import type { SandboxProvider } from '@shared/sandbox-provider'
import { TASK_SANDBOX_EXTRA_WRITE_PATHS } from '@shared/task-sandbox'
import { VIEW_IMAGE_MAX_NORMALIZED_LENGTH } from '@shared/tools/view-image-batch'
import type { AppActionApprovalDetails } from '@shared/types'
import { formatFileSize } from '@shared/utils'
import { browserNetworkOrigin } from '@shared/browser-origin'
import type { Message } from '@shared/types'
import { takeBrowserActionOrigin } from '@/stores/browser-action-origins'
import { initializeRunLedger, runHistoryEnabled } from '@/stores/run-history'
import { mentionsForbiddenToolEffect, mentionsProtectedToolResource, UNVERIFIABLE_EFFECTS_WARNING } from '@shared/tool-policy'
import { validatedToolSchema } from '@shared/validated-tool-schema'
import type { ToolSet } from 'ai'
import { trackAgentModeFullAccessBypass } from '@/analytics/agent-mode'
import { requestAppActionApproval } from '@/packages/app-action-approval'
import type { BuiltInBrowser } from '@/platform/interfaces'
import { BUILT_IN_BROWSER_SKILL_NAME } from './built-in-browser-skill'
import { normalizeToolPathForPlatform } from './filesystem'
import { asRecord, numberField, stringField, toTextModelOutput } from './model-output'
import {
  type BrowserToolInput,
  browserToolInputSchema,
  DEFAULT_RUN_TIMEOUT_MS,
  describeTool,
  jsonModelOutput,
  originsFromUserText,
  pageEvents,
  readModelOutput,
  readPage,
  runScript,
  snapshotModelOutput,
  snapshotPage,
  tabFields,
  tabTarget,
  UPLOAD_TIMEOUT_MS,
} from '@shared/tools/built-in-browser-toolset'
import { remapPhantomHomePathForProvider } from './sandbox-paths'
import type { ImageToolResults } from './view-image'

/** The session's files the browser may hand to pages. */
export interface BrowserFileAccess {
  sessionId?: string
  provider?: SandboxProvider
  /** Real directories the user granted this session. */
  userWorkingDirectories?: string[]
  /** Agent Full Access skips the approval of uploads from outside the working directories. */
  fullAccess?: boolean
}

type ToolCallOptions = {
  abortSignal?: AbortSignal
  toolCallId: string
  approved?: boolean
  approvalDetails?: AppActionApprovalDetails
  originScope?: BuiltInBrowserUploadRequest['originScope']
}


function isWindowsRenderer(): boolean {
  return typeof navigator !== 'undefined' && (navigator.userAgent ?? '').includes('Windows')
}

/**
 * The host directory of the session's local sandbox, where relative paths resolve, and the
 * directories an upload may read without approval: that directory, the directories the user
 * granted, and the sandbox's temp directory.
 */
async function fileScopeOf(
  access: BrowserFileAccess | undefined
): Promise<{ workingDirectory?: string; roots: string[] }> {
  const provider = access?.provider
  const sessionId = access?.sessionId
  let workingDirectory: string | undefined
  if (provider?.type === 'local' && sessionId) {
    await provider.init(sessionId).catch(() => undefined)
    workingDirectory = (await provider.resolveWorkingDirectory(sessionId).catch(() => null)) ?? undefined
  }
  const granted = provider?.getAcceptedExtraWritableDirs?.() ?? access?.userWorkingDirectories ?? []
  const roots = [
    ...(workingDirectory ? [workingDirectory] : []),
    ...granted.filter((dir) => dir.trim().length > 0),
    ...(isWindowsRenderer() ? [] : TASK_SANDBOX_EXTRA_WRITE_PATHS),
  ]
  return { workingDirectory, roots }
}

function siteOf(url: string): string {
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

/** The page and every file an upload hands over, by canonical path, with the path requested when it differs. */
function describeUpload(url: string, requested: string[], files: BuiltInBrowserUploadFile[]): string {
  return [
    `Page: ${url}`,
    ...files.map((file, index) => {
      const via = requested[index] && requested[index] !== file.path ? `, requested as ${requested[index]}` : ''
      return `${file.path} (${formatFileSize(file.size)}${via})`
    }),
  ].join('\n')
}

/**
 * Hands files to a page. Files outside the session's working directories need the user's approval,
 * which the browser reports before touching the page; Full Access skips it.
 */
async function uploadFiles(
  builtInBrowser: BuiltInBrowser,
  input: BrowserToolInput,
  fileAccess: BrowserFileAccess | undefined,
  options: ToolCallOptions
) {
  const { abortSignal: signal } = options
  if (!input.page || !input.target || !input.files?.length) {
    return {
      status: 'not_started',
      error: 'The upload command needs page, from the latest browser result, target and files.',
    }
  }
  signal?.throwIfAborted()
  const { workingDirectory, roots } = await fileScopeOf(fileAccess)
  const files = await Promise.all(
    input.files.map(async (file) =>
      normalizeToolPathForPlatform(await remapPhantomHomePathForProvider(file, fileAccess?.provider))
    )
  )
  const upload = (approvedVersion: string | undefined) =>
    builtInBrowser.request(
      {
        kind: 'upload',
        page: input.page as string,
        target: input.target as string,
        files,
        ...(workingDirectory ? { baseDirectory: workingDirectory } : {}),
        allowedRoots: roots,
        ...(options.originScope ? { originScope: options.originScope } : {}),
        ...(approvedVersion ? { approvedVersion } : {}),
      },
      { timeoutMs: UPLOAD_TIMEOUT_MS, signal }
    )
  const approvedDetails = options.approved ? options.approvalDetails : undefined
  let page = await upload(approvedDetails?.type === 'browser_upload' ? approvedDetails.version : undefined)
  const downloadEvents = [...(page.downloads ?? [])]
  const pending = page.upload
  if (pending.code === 'approval_required' && pending.files && pending.approvalVersion) {
    if (fileAccess?.fullAccess && !options.originScope) {
      trackAgentModeFullAccessBypass({ tool: 'browser_upload' })
    } else {
      // Approval binds to these files; files that differ when the approved call runs are asked about again.
      const approved = await requestAppActionApproval(
        options.toolCallId,
        'browser.upload',
        `Upload to ${siteOf(page.url)}`,
        options.originScope ? `${describeUpload(page.url, files, pending.files)}\n\nTarget control: ${input.target}` : describeUpload(page.url, files, pending.files),
        { type: 'browser_upload', version: pending.approvalVersion }
      )
      if (!approved) return { status: 'not_started', error: 'Upload denied by user.', ...pageEvents(page) }
    }
    page = await upload(pending.approvalVersion)
    downloadEvents.push(...(page.downloads ?? []))
  }
  page = { ...page, downloads: downloadEvents }
  const result = page.upload
  // An upload is never reported again later, so its operation id has no use to the model.
  const { operationId: _operationId, files: handed, ...outcome } = result
  return {
    ...outcome,
    ...(handed?.length
      ? { files: handed.map(({ name, size, path }) => ({ name, size, path })), site: siteOf(page.url) }
      : {}),
    ...(page.page ? { page: page.page } : {}),
    url: page.url,
    ...tabFields(page),
    ...(page.lastNavigation ? { lastNavigation: page.lastNavigation } : {}),
    ...pageEvents(page),
  }
}

/**
 * The built-in browser as one tool whose `command` selects the operation, so its definition stays
 * small and fixed; the built-in-browser skill documents interaction. Screenshots need a vision
 * model and travel through the same injection and replay bounds as view_image.
 */
export function getBuiltInBrowserToolSet(
  builtInBrowser: BuiltInBrowser | undefined,
  options: {
    hasParseLink: boolean
    imageResults?: ImageToolResults
    fileAccess?: BrowserFileAccess
    runReplyId?: string
    runSourceMessages?: Message[]
    autonomous?: boolean
  }
): { tools: ToolSet } | null {
  if (!builtInBrowser) return null
  const { imageResults, fileAccess } = options
  async function getScope(page: string): Promise<BuiltInBrowserUploadRequest['originScope']> {
    if (!builtInBrowser) return
    const ledger = await initializeRunLedger()
    const run = (await ledger.list()).find((candidate) => candidate.sessionId === builtInBrowser.sessionId &&
      candidate.replyId === options.runReplyId && !candidate.finishedAt)
    if (!run || !options.runReplyId) return
    const tab = (await builtInBrowser.getTabs()).tabs.find(({ id }) => id === page.split('.', 1)[0])
    const pageOrigin = tab && !tab.loading && browserNetworkOrigin(tab.url)
    if (!pageOrigin) return
    const text = options.runSourceMessages?.find((message) => message.id === run.userMessageId && message.role === 'user')
      ?.contentParts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n') ?? ''
    const userOrigins = originsFromUserText(text)
    return { runId: run.id, pageOrigin, userOrigins, actionOrigins: [] }
  }
  const commands: BuiltInBrowserCommand[] = imageResults
    ? ['read', 'snapshot', 'run', 'upload', 'screenshot']
    : ['read', 'snapshot', 'run', 'upload']
  const tool: ToolSet[string] = {
    description: describeTool({ hasParseLink: options.hasParseLink, screenshot: !!imageResults }),
    inputSchema: browserToolInputSchema(commands),
    execute: async (rawInput, toolOptions) => {
      const { abortSignal, toolCallId, messages } = toolOptions
      const input = rawInput as BrowserToolInput
      if (input.command === 'run') {
        if (!runHistoryEnabled) return runScript(builtInBrowser, input, abortSignal)
        if (options.autonomous) return { error: 'Browser scripts are unavailable to unattended runs.' }
        if (!input.page || !input.code) return { error: 'A current page and script are required.' }
        if (mentionsProtectedToolResource(input.code) || mentionsForbiddenToolEffect(input.code)) {
          return { error: 'The script references a protected resource or prohibited action.' }
        }
        const sessionId = builtInBrowser.sessionId
        const ledger = await initializeRunLedger()
        const run = (await ledger.list()).find((candidate) =>
          candidate.sessionId === sessionId && candidate.replyId === options.runReplyId && !candidate.finishedAt
        )
        if (!sessionId || !options.runReplyId || !run) return { error: 'Browser script requires an active tracked run.' }
        const tabId = input.page.split('.', 1)[0]
        const tab = (await builtInBrowser.getTabs()).tabs.find(({ id }) => id === tabId)
        const pageOrigin = tab && browserNetworkOrigin(tab.url)
        if (!pageOrigin || tab.loading) return { error: 'Read the current browser page before running a script.' }
        const userText = options.runSourceMessages?.find((message) =>
          message.id === run.userMessageId && message.role === 'user'
        )?.contentParts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n') ?? ''
        const userOrigins = [...new Set((userText.match(/(?:https?|wss?):\/\/[^\s<>"'`]+/gi) ?? [])
          .map((url) => browserNetworkOrigin(url)).filter((origin): origin is string => Boolean(origin)))].slice(0, 32)
        const approval = toolOptions as typeof toolOptions & Pick<ToolCallOptions, 'approved' | 'approvalDetails'>
        const details = approval.approvalDetails
        if (!approval.approved || details?.type !== 'browser_script' || details.runId !== run.id || details.pageOrigin !== pageOrigin) {
          await requestAppActionApproval(toolCallId, 'browser.script', 'Approve browser script',
            `${UNVERIFIABLE_EFFECTS_WARNING}\n\nAllowed origins: ${[...new Set([pageOrigin, ...userOrigins])].join(', ')}\n\n${input.code}`,
            { type: 'browser_script', runId: run.id, pageOrigin, userOrigins }
          )
          return { error: 'Browser script approval required.' }
        }
        const extra = takeBrowserActionOrigin(sessionId, toolCallId)
        return runScript(builtInBrowser, input, abortSignal, {
          runId: run.id,
          pageOrigin,
          userOrigins: details.userOrigins.filter((origin) => userOrigins.includes(origin)),
          actionOrigins: extra ? [extra] : [],
        })
      }
      if (input.command === 'upload') {
        const { approved, approvalDetails } = toolOptions as typeof toolOptions &
          Pick<ToolCallOptions, 'approved' | 'approvalDetails'>
        const originScope = runHistoryEnabled && input.page ? await getScope(input.page) : undefined
        if (runHistoryEnabled && (!originScope || !originScope.userOrigins.includes(originScope.pageOrigin))) {
          return { error: 'Upload denied. Specify the exact destination origin in your own message.' }
        }
        return uploadFiles(builtInBrowser, input, fileAccess, { abortSignal, toolCallId, approved, approvalDetails, originScope })
      }
      if (input.command === 'snapshot') return snapshotPage(builtInBrowser, input, abortSignal)
      if (input.command !== 'screenshot') return readPage(builtInBrowser, input, abortSignal)
      if (!imageResults) return { error: 'Screenshots are not available for this model.' }
      imageResults.reserve(messages)
      const page = await builtInBrowser.request(
        { kind: 'screenshot', url: input.url, ...tabTarget(input) },
        { signal: abortSignal }
      )
      const { screenshot } = page
      const dataUrl = `data:${screenshot.mediaType};base64,${screenshot.base64Data}`
      if (dataUrl.length > VIEW_IMAGE_MAX_NORMALIZED_LENGTH) {
        return { error: 'The screenshot exceeds the request image limit.' }
      }
      // The label is what the model reads with the image, so it names the tab to return to.
      const label = page.tab ? `${page.url} (tab ${page.tab})` : page.url
      const result = await imageResults.record({ toolCallId, label, dataUrl })
      return {
        ...result,
        url: page.url,
        title: page.title,
        ...(page.tab ? { tab: page.tab } : {}),
        width: screenshot.width,
        height: screenshot.height,
      }
    },
    toModelOutput: (options: { toolCallId: string; input: unknown; output: unknown }) => {
      const command = builtInBrowserCommandOf(options.input)
      if (command === 'screenshot' && imageResults && !stringField(asRecord(options.output), 'error')) {
        return imageResults.toModelOutput(options)
      }
      if (command === 'snapshot') return snapshotModelOutput(options)
      return command === 'run' || command === 'upload' ? jsonModelOutput(options) : readModelOutput(options)
    },
  }
  return { tools: { [BUILT_IN_BROWSER_TOOL_NAME]: tool } }
}
