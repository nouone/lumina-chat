# PRD: Chatbox Pro Context Management Optimization

## 1. Introduction/Overview

Chatbox Pro's current context management mechanism is fairly basic, supporting only message-count-based truncation (6 messages by default). As user conversations grow longer, this approach has the following problems:

1. **Severe context loss**: important historical information is simply truncated, and the AI cannot remember key content
2. **Token waste**: full results of historical tool calls consume many tokens but have limited value for the subsequent conversation
3. **Poor user experience**: when the context limit is reached, users must manually create a new topic

This PRD aims to implement an intelligent context management mechanism for chatbox-pro, referencing chatbox-agent's context compaction design while optimizing for client characteristics.

## 2. Goals

1. **Automatic context compaction**: when token usage approaches the model context window limit, automatically generate a conversation summary and compact the history
2. **Intelligent tool call cleanup**: automatically remove old tool call content from historical messages, keeping only the most recent N
3. **Dynamic model adaptation**: dynamically adjust the compaction strategy according to each model's contextWindow
4. **User-configurable**: allow users to adjust the compaction threshold percentage
5. **All-platform support**: Desktop, Mobile, and Web supported simultaneously

## 3. User Stories

### US-1: Automatic context compaction
> As a user, when my conversation becomes very long, I want the system to automatically compact the historical context so I can seamlessly continue the conversation without manually creating a new topic or worrying about a "context too long" error.

### US-2: View compaction history
> As a user, after the system automatically compacts my conversation history, I want to see the archived original conversation in the threads list, just like with manual compaction, so I can review it when needed.

### US-3: Configure the compaction threshold
> As a user, I want to be able to adjust the threshold percentage that triggers compaction to meet the needs of different scenarios (e.g. lower the threshold when cost-sensitive, raise it when preserving information is the priority).

### US-4: Tool call optimization
> As a user, I do not want large amounts of historical tool calls such as search results and file read results to occupy my precious context space; the system should keep only the most recent tool calls.

### US-5: Model switch adaptation
> As a user, when I switch to a model with a smaller context window, I want the system to adapt automatically and trigger compaction when needed instead of raising an error.

### US-6: Unknown model configuration
> As a user of a custom model, when the system cannot obtain the model's contextWindow, I want to receive a prompt and configure it manually instead of having problems caused by a wrong default value.

## 4. Functional Requirements

### 4.1 Context compaction mechanism

| ID | Requirement | Priority |
|----|-------------|----------|
| FR-1.1 | The system must check whether current token usage exceeds the threshold after a message completes | P0 |
| FR-1.2 | Threshold formula: `threshold = (contextWindow - outputReserve) * compactionThreshold`, where `compactionThreshold` is a user-configurable percentage (default 60%) | P0 |
| FR-1.3 | When the threshold is exceeded, the system must use the summary model to generate a conversation summary | P0 |
| FR-1.4 | The summary must include: completed tasks, current state, key context (file paths, code snippets, etc.), and the next-step plan | P0 |
| FR-1.5 | After compaction, the original messages **remain unchanged** (users can still view all historical messages completely in the UI) | P0 |
| FR-1.6 | After compaction, the system must **append** a summary message (`isSummary=true`) to the message list and record the compaction boundary point | P0 |
| FR-1.7 | The context sent to the AI must be **built dynamically**: starting from the most recent compaction point, excluding messages before the compaction point but including the summary message | P0 |
| FR-1.8 | Each thread must maintain an independent compaction state, unaffected by others | P0 |

### 4.2 Tool call cleanup

| ID | Requirement | Priority |
|----|-------------|----------|
| FR-2.1 | Tool call cleanup must be **dynamic**, without modifying the stored original messages | P0 |
| FR-2.2 | When building the context sent to the AI, keep only the tool-call parts within the most recent 2 conversation rounds (2 user-assistant pairs) | P0 |
| FR-2.3 | In messages older than 2 conversation rounds, tool-call parts must be dynamically removed (keeping only the text content) | P0 |
| FR-2.4 | Tool call cleanup must run before compaction detection (clean first, then calculate tokens) | P0 |
| FR-2.5 | Messages displayed in the user UI must remain complete (including all tool call details) | P0 |

### 4.3 Model contextWindow retrieval

| ID | Requirement | Priority |
|----|-------------|----------|
| FR-3.1 | The system must include built-in contextWindow configuration for common models (based on models.dev data) | P0 |
| FR-3.2 | The system should periodically (weekly) fetch and cache the latest model data from models.dev | P1 |
| FR-3.3 | For unknown models, the system must use the default value of 96,000 tokens | P0 |
| FR-3.4 | For models whose contextWindow cannot be obtained, the system must prompt the user to configure it manually at the auto-compaction switch | P0 |
| FR-3.5 | Model matching logic: exact modelId match > prefix match > default value | P0 |

### 4.4 User configuration

| ID | Requirement | Priority |
|----|-------------|----------|
| FR-4.1 | Users must be able to configure the global auto-compaction switch on the settings page (default on) | P0 |
| FR-4.2 | Users must be able to configure the current session's auto-compaction switch in the context estimation modal | P0 |
| FR-4.3 | Session-level settings take precedence over global settings; the global setting is used when unset | P0 |
| FR-4.4 | Users must be able to configure the compaction threshold percentage (range 40%-90%, default 60%) | P0 |
| FR-4.5 | The UI should show the strategy hint for the current threshold (e.g. 40%-60% shows "Cost-first", 60%-75% shows "Balanced mode", 75%-90% shows "Information preservation") | P1 |

### 4.5 Summary model selection

| ID | Requirement | Priority |
|----|-------------|----------|
| FR-5.1 | The ChatboxAI backend GetRemoteConfig API must add a `fastModel` configuration that delivers the recommended fast model | P0 |
| FR-5.2 | ChatboxAI users: use the RemoteConfig-delivered `fastModel` by default to generate summaries (also used for threadNaming) | P0 |
| FR-5.3 | Non-ChatboxAI users: use the user-configured `threadNamingModel` (reusing the existing configuration) | P0 |
| FR-5.4 | If no summary model is configured, fall back to the current session's model | P0 |

## 5. Non-Goals (Out of Scope)

1. **Incremental compaction**: this version does not implement multiple progressive compactions (summarizing summaries); each compaction starts from the last compaction point
2. **Cross-session context**: no support for sharing context between different sessions
3. **Semantic importance ranking**: no semantic-based message importance judgment; only chronological order is used
4. **Real-time token count display optimization**: token count UI optimization is out of scope for this PRD
5. **Server-side compaction**: all compaction logic runs on the client without depending on backend services

## 6. Design Considerations

### 6.1 Data structure changes

```typescript
// SessionThread extension (independent compaction state per thread)
interface SessionThread {
  // ... existing fields (id, name, messages, createdAt)
  compactionPoints?: CompactionPoint[]  // compaction point list for this thread
}

// Session extension (compaction state of the currently active thread)
interface Session {
  // ... existing fields
  compactionPoints?: CompactionPoint[]  // compaction point list for the current thread
}

// Compaction point record
interface CompactionPoint {
  summaryMessageId: string    // ID of the summary message
  boundaryMessageId: string   // compaction boundary: messages before this ID are no longer sent to the AI
  createdAt: number           // compaction time
}

// Message extension
interface Message {
  // ... existing fields
  isSummary?: boolean      // marks a compaction summary message
}
```

**Design notes**:

1. **Storage-immutability principle**: original messages remain fully stored, and users can view all history in the UI
2. **Compaction point list**: supports multiple compactions, recording one point per compaction
3. **Dynamic context building**: when sending to the AI, start after the most recent compaction point's `boundaryMessageId` and include the corresponding summary message

### 6.2 Settings extensions

```typescript
// Global settings
interface Settings {
  // ... existing fields
  
  // Context management configuration (global defaults)
  autoCompaction?: boolean           // whether to enable auto compaction, default true
  compactionThreshold?: number       // compaction threshold percentage, range 0.4-0.9, default 0.6
  
  // threadNamingModel already exists and is reused for summary generation
  // threadNamingModel?: { provider: string; model: string }
}

// Session settings (override global)
interface SessionSettings {
  // ... existing fields
  
  // Session-level context management configuration (optional; global used when unset)
  autoCompaction?: boolean | undefined  // undefined = use the global setting
}

// RemoteConfig extension (delivered by the backend)
interface RemoteConfig {
  // ... existing fields
  fastModel?: {                      // fast model configuration, used for threadNaming and compaction summaries
    provider: string
    model: string
  }
}
```

### 6.3 UI changes

#### 6.3.1 Context estimation modal (inside InputBox)

When the user hovers (Desktop) or taps (Mobile) the context estimation number inside the InputBox, show the context estimation details modal. Add the auto-compaction switch in this modal:

```
┌─────────────────────────────────────────────────────────┐
│ Context estimation                                         │
├─────────────────────────────────────────────────────────┤
│                                                         │
│ Current context: 45,230 tokens                             │
│ Model limit:   128,000 tokens                              │
│ Usage:     35.3%                                           │
│                                                         │
│ ─────────────────────────────────────────────────────── │
│                                                         │
│ [Compact context]        Auto compaction [●] (this session) │
│                                                         │
└─────────────────────────────────────────────────────────┘
```

| State | Display |
|------|------|
| Normal | Switch + "Auto compaction (this session)" |
| No contextWindow | Switch disabled + Tooltip: "The current model has no configured context window; configure it in settings" |
| Compaction in progress | Switch disabled + "Compacting..." |
| Using global settings | Switch state follows global; clicking toggles to a session-specific setting |

#### 6.3.2 Settings page (full configuration)

Add a "Context management" configuration section in the "Chat" or "Advanced" tab:

```
┌─────────────────────────────────────────────────────────┐
│ Context management                                         │
├─────────────────────────────────────────────────────────┤
│                                                         │
│ Auto compaction (global default)                           │
│ [●] On                                                    │
│ Automatically generate a summary and compact historical messages when the conversation context approaches the model limit │
│ Individual sessions can override this setting in the context estimation panel │
│                                                         │
│ ─────────────────────────────────────────────────────── │
│                                                         │
│ Compaction threshold                                      │
│ [====●==========] 60%                                   │
│ Cost-first ←─────────────────────────────→ Information preservation │
│ Current strategy: Balanced mode - balances cost and context │
│                                                         │
│ ─────────────────────────────────────────────────────── │
│                                                         │
│ Summary model                                             │
│ [Use default model ▼]                                     │
│ ChatboxAI users use the system-recommended model; others can customize │
│ (This setting also affects automatic topic name generation) │
│                                                         │
└─────────────────────────────────────────────────────────┘
```

Configuration options:

| Option | Type | Default | Description |
|--------|------|--------|------|
| Auto compaction (global) | Switch | **On** | Global default switch; sessions can override |
| Compaction threshold | Slider | 60% | Range 40%-90%, step 5% |
| Summary model | Dropdown | Use default model | Configured models can be selected |

#### 6.3.3 Strategy hint mapping

| Threshold range | Strategy name | Description |
|----------|----------|------|
| 40%-60% | Cost-first | Compact more frequently to save token consumption |
| 60%-75% | Balanced mode | Balances cost and context retention |
| 75%-90% | Information preservation | Retains as much context information as possible |

#### 6.3.4 Compaction status hint

While compaction runs, show a status bar at the top of the message area: "Optimizing context..."

## 7. Technical Considerations

### 7.1 Dependencies

- Reuse the existing token estimation logic in `token.ts`
- Reuse the existing thread creation logic in `compressAndCreateThread`
- Reuse the existing `streamText` / `generateText` calls to invoke the summary model
- Reuse the existing `threadNamingModel` configuration

### 7.2 models.dev integration

```typescript
// Example built-in model data (generated at build time)
const BUILTIN_MODEL_CONTEXT: Record<string, number> = {
  'gpt-4o': 128_000,
  'gpt-4o-mini': 128_000,
  'gpt-4-turbo': 128_000,
  'gpt-3.5-turbo': 16_385,
  'claude-3-5-sonnet': 200_000,
  'claude-3-opus': 200_000,
  'claude-3-haiku': 200_000,
  'gemini-1.5-pro': 1_000_000,
  'gemini-1.5-flash': 1_000_000,
  // ... more models
}

// Default value (unknown models)
const DEFAULT_CONTEXT_WINDOW = 96_000

// Update the cache at runtime
async function updateModelContextCache() {
  try {
    const data = await fetch('https://models.dev/api/models')
    // Store in localStorage with a 7-day expiry
    localStorage.setItem('modelContextCache', JSON.stringify({
      data,
      expiry: Date.now() + 7 * 24 * 60 * 60 * 1000
    }))
  } catch (e) {
    // Fail silently and use the built-in data
  }
}

// Get the model contextWindow
function getModelContextWindow(modelId: string): number | null {
  // 1. Exact match
  if (BUILTIN_MODEL_CONTEXT[modelId]) return BUILTIN_MODEL_CONTEXT[modelId]
  
  // 2. Cache match
  const cached = getCachedModelData(modelId)
  if (cached?.contextWindow) return cached.contextWindow
  
  // 3. Prefix match
  for (const [key, value] of Object.entries(BUILTIN_MODEL_CONTEXT)) {
    if (modelId.startsWith(key)) return value
  }
  
  // 4. Return null for unknown; the caller decides whether to use the default value or prompt the user
  return null
}
```

### 7.3 Independent per-thread compaction state

```typescript
// State handling when switching threads
async function switchThread(sessionId: string, threadId: string) {
  const session = await getSession(sessionId)
  
  // Save the current thread's compaction state to the threads array
  if (session.threads) {
    const currentThread = session.threads.find(t => t.id === currentThreadId)
    if (currentThread) {
      currentThread.lastCompactionMessageId = session.lastCompactionMessageId
      currentThread.compactionCount = session.compactionCount
    }
  }
  
  // Load the target thread's compaction state
  const targetThread = session.threads?.find(t => t.id === threadId)
  session.lastCompactionMessageId = targetThread?.lastCompactionMessageId
  session.compactionCount = targetThread?.compactionCount ?? 0
  
  // ... rest of switch logic
}
```

### 7.4 Platform differences

| Platform | Differences |
|------|--------|
| Desktop | Full feature support |
| Web | Full feature support; models.dev requests may need CORS handling |
| Mobile | Full feature support; note that background tasks may be interrupted by the system |

### 7.5 Performance considerations

1. **Compaction timing**: run asynchronously after message generation completes, without blocking the UI
2. **Summary generation**: use streaming output so users see progress
3. **Token calculation cache**: message token counts should be cached in `tokenCountMap`

### 7.6 Backend API changes

```typescript
// chatbox-backend: GetRemoteConfig response extension
interface RemoteConfigResponse {
  // ... existing fields
  fast_model?: {
    provider: string    // e.g., "chatbox-ai"
    model: string       // e.g., "chatboxai-3.5" or a fast model
  }
}
```

## 8. Success Metrics

| Metric | Target | Measurement |
|--------|--------|-------------|
| Context overflow error rate | Reduce by 90% | Count "context too long" related errors |
| Average session length | Increase by 50% | Count messages per session |
| Auto-compaction trigger count | Grow normally | Count compactionCount |
| Manual user cleanup frequency | Reduce by 70% | Count startNewThread calls |
| Summary quality satisfaction | > 80% | User feedback (later iterations) |

## 9. Open Questions

1. **Summary prompt template**: a general-purpose summary prompt must be designed that retains key information without being too long. Should different templates be prepared for different languages (Chinese/English)?

2. **models.dev API stability**: does models.dev have a stable API? Is an alternative data source needed?

3. **Compaction failure handling**: if the summary model call fails, how should it be handled? Fall back to simple truncation?

4. **~~Multi-round tool calls~~**: decided to clean by conversation rounds (2 user-assistant rounds) rather than by tool call count

5. **Image message handling**: how should messages containing images be handled during compaction? Should images be converted to text descriptions?

---

## Appendix A: Reference implementation

### chatbox-pro context building flow

```
Context building flow when sending a message to the AI:

1. Get all messages: getAllMessages(session)
2. Find the most recent compaction point: getLatestCompactionPoint(session)
3. Truncate historical messages: 
   - If there is a compaction point, start after boundaryMessageId
   - Insert the corresponding summary message at the beginning
4. Clean tool calls:
   - Compute the boundary of the most recent 2 conversation rounds
   - Dynamically remove tool-call parts from earlier messages (without modifying storage)
5. Compute tokens and detect whether compaction is needed
6. Send to the AI
```

### chatbox-pro compaction execution flow

```
When compaction is detected as needed:

1. Detect overflow: isOverflow({ tokens, modelId, threshold })
2. Determine the compaction range: from the last compaction point to the current latest message
3. Generate the summary: generateSummary(messages, summaryModel)
4. Append the summary message: 
   - Append a summary message (isSummary=true) at the end of the message list
   - Record the new compaction point { summaryMessageId, boundaryMessageId }
5. User UI: all historical messages remain visible; the summary message has a special style
6. Subsequent conversation: automatically build context using the new compaction point
```

### Token threshold calculation example

```typescript
// Model context window
const contextWindow = 200_000  // claude-3-5-sonnet

// Reserved output space
const outputReserve = 32_000

// Available context
const usableContext = contextWindow - outputReserve  // 168,000

// User-configured compaction threshold (default 60%)
const compactionThreshold = settings.compactionThreshold ?? 0.6

// Trigger threshold
const threshold = usableContext * compactionThreshold  // 100,800

// Strategy hint displayed in the UI
function getStrategyLabel(threshold: number): string {
  if (threshold <= 0.6) return 'Cost-first'
  if (threshold <= 0.75) return 'Balanced mode'
  return 'Information preservation'
}
```

### Context building example

```typescript
/**
 * Build the context sent to the AI (dynamic processing, without modifying storage)
 */
function buildContextForAI(session: Session, allMessages: Message[]): Message[] {
  const context: Message[] = []
  
  // 1. Get the most recent compaction point
  const latestCompaction = session.compactionPoints?.at(-1)
  
  // 2. Determine the start position
  let startIndex = 0
  if (latestCompaction) {
    // Find the index of the compaction boundary message
    const boundaryIndex = allMessages.findIndex(
      m => m.id === latestCompaction.boundaryMessageId
    )
    if (boundaryIndex >= 0) {
      startIndex = boundaryIndex + 1  // Start after the boundary
    }
    
    // Insert the summary message
    const summaryMessage = allMessages.find(
      m => m.id === latestCompaction.summaryMessageId
    )
    if (summaryMessage) {
      context.push(summaryMessage)
    }
  }
  
  // 3. Add messages after the compaction point
  const recentMessages = allMessages.slice(startIndex)
  
  // 4. Dynamically clean tool calls (keep the most recent 2 conversation rounds)
  const cleanedMessages = cleanToolCalls(recentMessages, 2)
  
  context.push(...cleanedMessages)
  return context
}

/**
 * Clean tool calls older than N conversation rounds (dynamic processing, without modifying original messages)
 */
function cleanToolCalls(messages: Message[], keepRounds: number): Message[] {
  // Count rounds from back to front (one round = one user + assistant pair)
  let roundCount = 0
  let roundBoundaryIndex = messages.length
  
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      roundCount++
      if (roundCount > keepRounds) {
        roundBoundaryIndex = i
        break
      }
    }
  }
  
  // Clean tool-call parts in messages before the cleanup boundary
  return messages.map((msg, index) => {
    if (index < roundBoundaryIndex && msg.contentParts) {
      const cleanedParts = msg.contentParts.filter(
        part => part.type !== 'tool-call'
      )
      // If changed, return a new object (without modifying the original message)
      if (cleanedParts.length !== msg.contentParts.length) {
        return { ...msg, contentParts: cleanedParts }
      }
    }
    return msg
  })
}
```

## Appendix B: Configuration examples

### Default configuration

```typescript
// Global default configuration
const DEFAULT_CONTEXT_MANAGEMENT = {
  autoCompaction: true,         // Global default on
  compactionThreshold: 0.6,     // 60% threshold
}

// Session-level configuration
// session.settings.autoCompaction:
//   - undefined: use the global setting
//   - true: force on
//   - false: force off
```

### Context estimation modal UI sketch

```
// Normal state
┌─────────────────────────────────────────────────────────┐
│ Context estimation                                 [×] │
├─────────────────────────────────────────────────────────┤
│                                                         │
│ Current context  45,230 tokens                      │
│ Model limit     128,000 tokens                      │
│ Usage          ████████░░░░░░░░░░░░░░ 35.3%         │
│                                                         │
│ ─────────────────────────────────────────────────────── │
│                                                         │
│ [Compact context]        Auto compaction (this session) [●] │
│                                                         │
└─────────────────────────────────────────────────────────┘

// When there is no contextWindow
┌─────────────────────────────────────────────────────────┐
│ Context estimation                                 [×] │
├─────────────────────────────────────────────────────────┤
│                                                         │
│ Current context  45,230 tokens                      │
│ Model limit     Unknown                            │
│                                                         │
│ ─────────────────────────────────────────────────────── │
│                                                         │
│ [Compact context]        Auto compaction (this session) [○] │
│                           ↑                             │
│              ┌────────────────────────────────┐         │
│              │ The current model has no context window │         │
│              │ Configure it in settings to enable auto compaction │         │
│              └────────────────────────────────┘         │
└─────────────────────────────────────────────────────────┘

// Session switch state notes
- [●] On: auto compaction enabled for this session (may follow global or a session-specific setting)
- [○] Off: auto compaction disabled for this session
- Clicking the switch toggles between "Follow global" / "Force on" / "Force off"
```
