/** IPC for the local (in-app) ESRGAN upscaler that runs in the main process. */
export const ESRGAN_CHANNELS = {
  status: 'esrgan:status',
  upscale: 'esrgan:upscale',
} as const

export interface EsrganStatus {
  /** A usable .onnx model was found. */
  available: boolean
  /** The model file that will be used. */
  modelPath?: string
  /** Folder scanned for models; drop a RealESRGAN .onnx file here. */
  modelDir: string
  /** Why the upscaler is unavailable (missing runtime, no model). */
  reason?: string
}

export interface EsrganUpscaleResult {
  /** PNG data URL. */
  image: string
  width: number
  height: number
  scale: number
  model: string
}
