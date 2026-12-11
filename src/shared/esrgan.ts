/** IPC for the local (in-app) ESRGAN upscaler that runs in the main process. */
export const ESRGAN_CHANNELS = {
  status: 'esrgan:status',
  upscale: 'esrgan:upscale',
} as const

export interface EsrganStatus {
  /** A usable .onnx model was found. */
  available: boolean
  /** The model file used when none is chosen. */
  modelPath?: string
  /** Installed model names (file names without .onnx), x4 models first. */
  models: string[]
  /** Folder scanned for models; drop a RealESRGAN .onnx file here. */
  modelDir: string
  /** Why the upscaler is unavailable (missing runtime, no model). */
  reason?: string
}

export interface EsrganUpscaleRequest {
  /** Image data URL. */
  image: string
  /** Installed model name; the default model when omitted or missing. */
  model?: string
  /**
   * 0..1: share of a plain high-quality resize blended into the ESRGAN result.
   * Brings back natural grain (skin, fabric) that ESRGAN tends to smooth away.
   */
  texture?: number
}

/** Default texture blend: enough to take the plastic look off skin. */
export const ESRGAN_DEFAULT_TEXTURE = 0.25

export interface EsrganUpscaleResult {
  /** PNG data URL. */
  image: string
  width: number
  height: number
  scale: number
  model: string
}
