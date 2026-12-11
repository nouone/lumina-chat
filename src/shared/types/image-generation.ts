import { z } from 'zod'

// Overall state of client-side local image-generation records, for history persistence and UI display.
// This is not the backend async task's item.status; backend pending/processing/completed/failed are
// folded into generating/done/error here in imageGenerationActions.ts.
export const ImageGenerationStatusSchema = z.enum(['pending', 'generating', 'done', 'error'])
export type ImageGenerationStatus = z.infer<typeof ImageGenerationStatusSchema>

/** Model-advertised constraints. Null means unsupported; omitted capabilities are unknown. */
export interface ImageModelCapabilities {
  aspectRatio: { values?: string[] } | null
  inputReferences: { min?: number; max?: number } | null
}

// Model info for image generation
export const ImageGenerationModelSchema = z.object({
  provider: z.string(),
  modelId: z.string(),
})
export type ImageGenerationModel = z.infer<typeof ImageGenerationModelSchema>

export const ImageGenerationSourceSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('chatbox_cli'),
    sessionId: z.string(),
    toolCallId: z.string(),
  }),
])
export type ImageGenerationSource = z.infer<typeof ImageGenerationSourceSchema>

// Image generation record schema
export const ImageGenerationSchema = z.object({
  id: z.string(),
  prompt: z.string(),
  /** Negative prompt, when the selected model supports one. */
  negativePrompt: z.string().optional(),
  /** Effective generation parameters actually sent, for reproducibility. */
  parameters: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  referenceImages: z.array(z.string()), // storage keys
  generatedImages: z.array(z.string()), // storage keys
  generatedImageThumbnails: z.array(z.string()).optional(), // thumbnail URLs aligned with generatedImages
  createdAt: z.number(),
  model: ImageGenerationModelSchema,
  dalleStyle: z.enum(['vivid', 'natural']).optional(),
  imageGenerateNum: z.number().optional(),
  status: ImageGenerationStatusSchema,
  parentIds: z.array(z.string()).optional(), // for tracking iteration DAG (multiple parents possible)
  error: z.string().optional(),
  // Numeric codes come from ChatboxAI API errors; string codes come from async image-generation item.error_code.
  errorCode: z.union([z.number(), z.string()]).optional(),
  // item.uuid returned by the backend when async image generation fails, for troubleshooting specific failed images.
  errorItemUuid: z.string().optional(),
  taskId: z.string().optional(), // Backend task ID for polling
  aspectRatio: z.string().optional(), // Store aspect ratio for record
  source: ImageGenerationSourceSchema.optional(), // Originating workflow for reconnecting completion callbacks
})
export type ImageGeneration = z.infer<typeof ImageGenerationSchema>

// Pagination result
export interface ImageGenerationPage {
  items: ImageGeneration[]
  nextCursor: number | null
  total: number
}
