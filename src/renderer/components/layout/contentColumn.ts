import { cn } from '@/lib/utils'

/**
 * Chat content column. Messages, the composer and the cards around the composer share it so that
 * avatars, message bodies and the input box line up on both edges.
 */
export function contentColumnClassName(widthFull: boolean) {
  return widthFull ? 'w-full' : 'w-full max-w-4xl mx-auto'
}

/**
 * Reading column for the conversation itself: ~850px keeps long replies at a
 * comfortable measure. Shared by the transcript and the composer so the two
 * edges stay aligned; responsive by construction (w-full below the cap).
 */
export function conversationColumnClassName(widthFull: boolean) {
  return widthFull ? 'w-full' : 'w-full max-w-[850px] mx-auto'
}

/** Content column with the same 16px inset a message row applies to itself. */
export function paddedContentColumnClassName(widthFull: boolean) {
  return cn(contentColumnClassName(widthFull), 'px-md')
}

/** Conversation column with the same inset; pairs with conversationColumnClassName. */
export function paddedConversationColumnClassName(widthFull: boolean) {
  return cn(conversationColumnClassName(widthFull), 'px-md')
}