import type { Settings } from '@shared/types'
import type { ToolSet } from 'ai'
import { buildChatboxCliToolSet } from './chatbox-cli'

// Image generation from chat, without the Chatbox product-info skill.
//
// The tool keeps the name `chatbox_cli` on purpose: the approval card, the image
// gallery on the tool call, the background follow-up when the job finishes, the
// activity timeline and the harness that drops the tool after an accepted job
// all key on that name. Only its description and when it is offered change:
// any chat whose model can call tools, in or out of agent mode, once an image
// model is configured (for example sd-server as an OpenAI-compatible provider).

/** True when some provider lists an enabled model of type `image`. */
export function hasConfiguredImageModel(settings: Pick<Settings, 'providers'>): boolean {
  return Object.values(settings.providers ?? {}).some(
    (provider) =>
      provider?.models?.some((model) => model.type === 'image' && !provider.excludedModels?.includes(model.modelId)) ??
      false
  )
}

export const IMAGE_GENERATION_TOOL_DESCRIPTION =
  'Generate images with the image model configured in Lumina. Call with argv ' +
  '["image", "generate", "--prompt", "<prompt>"], optionally adding "--aspect-ratio", "2:3" | "3:2" | "1:1" and "--count", "<1-4>". ' +
  'Paid providers ask the user to approve on a card; local servers start at once. The images appear on this tool call.'

export const IMAGE_GENERATION_INSTRUCTIONS = `
## Image generation
When the user asks for an image, picture, drawing, photo, illustration or render, call \`chatbox_cli\` with argv \`["image", "generate", "--prompt", "<prompt>"]\`. Do not just describe the image in text, and do not ask for confirmation first: Lumina handles any approval itself (local image servers start right away; paid providers show the user a card with your prompt).

Write the prompt yourself from the request. The image model only sees your prompt, not this conversation:
- 40 to 80 words of plain descriptive English, as one paragraph, no lists.
- Subject first, with concrete details (who or what, appearance, pose, expression, clothing, materials).
- Then setting, composition and camera (close-up or wide, angle, lens), lighting, time of day, colour palette and mood.
- For photos name the style ("candid photo", "85mm portrait", "film grain"); for art name the medium ("watercolor", "oil painting", "flat vector").
- Put any text that must appear in the image in double quotes.
- If the user's message contains an \`<sd_cpp_extra_args>...</sd_cpp_extra_args>\` block, append it unchanged to the end of your prompt; it carries image-server settings such as a negative prompt.
- Carry the user's intent through faithfully, including details from earlier in the chat; do not water it down or add things they did not ask for.
- For a different shape add \`"--aspect-ratio", "2:3"\` (portrait) or \`"3:2"\` (landscape); square is the default.

Several images: for different subjects or scenes (such as "a cat, a dog and a horse"), make one call per image, each with its own full prompt, in the same turn; they queue and render one after another. For several takes of the same idea, make one call with \`"--count", "N"\` (up to 4). At most 4 image calls per turn.

After the calls are accepted, end your turn with one short sentence such as "Generating it now." Do not describe the image, repeat the prompt, or promise to check back: the image appears on the tool call when it is ready, so never repeat it as a markdown image or link, and do not poll for status. If it fails, Lumina tells you.
`

export function buildImageGenerationToolSet(options: { sessionId?: string } = {}): {
  description: string
  tools: ToolSet
} {
  const { tools } = buildChatboxCliToolSet({ sessionId: options.sessionId })
  return {
    description: IMAGE_GENERATION_INSTRUCTIONS,
    tools: { chatbox_cli: { ...tools.chatbox_cli, description: IMAGE_GENERATION_TOOL_DESCRIPTION } },
  }
}
