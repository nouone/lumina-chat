// Only the human approval control writes this one-time extension. It is not part of a tool's input schema.
const extras = new Map<string, string>()

function key(sessionId: string, toolCallId: string) {
  return JSON.stringify([sessionId, toolCallId])
}

export function setBrowserActionOrigin(sessionId: string, toolCallId: string, origin?: string) {
  if (origin) extras.set(key(sessionId, toolCallId), origin)
  else extras.delete(key(sessionId, toolCallId))
}

export function takeBrowserActionOrigin(sessionId: string, toolCallId: string) {
  const id = key(sessionId, toolCallId)
  const origin = extras.get(id)
  extras.delete(id)
  return origin
}
