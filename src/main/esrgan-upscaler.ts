import { app, ipcMain, nativeImage } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { ESRGAN_CHANNELS, type EsrganStatus, type EsrganUpscaleResult } from '../shared/esrgan'

/*
 * Local ESRGAN upscaler: runs a RealESRGAN ONNX model with ONNX Runtime in the
 * main process (DirectML on Windows, CUDA on Linux, CPU as a last resort).
 * Pure super-resolution, no diffusion and no VAE, so 1K -> 4K takes seconds.
 * The image is processed in overlapping tiles so VRAM use stays bounded at any
 * output size.
 */

type Ort = typeof import('onnxruntime-node')
type Session = import('onnxruntime-node').InferenceSession

/** Input tile edge and the overlap added on every side to hide seams. */
const TILE = 256
const PAD = 16
/** Largest output edge accepted (an 8K image is ~256 MB of RGBA). */
const MAX_OUTPUT_EDGE = 8192

let ortModule: Ort | null | undefined
let sessionPromise: Promise<{ session: Session; modelPath: string }> | undefined
let sessionModelPath: string | undefined
let queue: Promise<unknown> = Promise.resolve()

function modelDir(): string {
  return path.join(app.getPath('userData'), 'upscalers')
}

function loadOrt(): Ort | null {
  if (ortModule !== undefined) return ortModule
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    ortModule = require('onnxruntime-node') as Ort
  } catch {
    ortModule = null
  }
  return ortModule
}

/** Model file: LUMINA_ESRGAN_MODEL, else the first .onnx in the upscalers folder (x4 models first). */
function findModel(): string | undefined {
  const override = process.env.LUMINA_ESRGAN_MODEL
  if (override && fs.existsSync(override)) return override
  const dir = modelDir()
  try {
    fs.mkdirSync(dir, { recursive: true })
    const models = fs
      .readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith('.onnx'))
      .sort((a, b) => Number(/x4/i.test(b)) - Number(/x4/i.test(a)) || a.localeCompare(b))
    return models.length ? path.join(dir, models[0]) : undefined
  } catch {
    return undefined
  }
}

export function esrganStatus(): EsrganStatus {
  const dir = modelDir()
  if (!loadOrt()) {
    return { available: false, modelDir: dir, reason: 'onnxruntime-node is not installed (run pnpm install).' }
  }
  const modelPath = findModel()
  if (!modelPath) {
    return { available: false, modelDir: dir, reason: `No .onnx upscaler model in ${dir}.` }
  }
  return { available: true, modelPath, modelDir: dir }
}

async function getSession(): Promise<{ session: Session; modelPath: string }> {
  const ort = loadOrt()
  if (!ort) throw new Error('onnxruntime-node is not installed (run pnpm install).')
  const modelPath = findModel()
  if (!modelPath) throw new Error(`No .onnx upscaler model found. Put RealESRGAN_x4plus.onnx in ${modelDir()}.`)
  if (sessionPromise && sessionModelPath === modelPath) return sessionPromise
  sessionModelPath = modelPath
  const providers: string[] =
    process.platform === 'win32' ? ['dml', 'cpu'] : process.platform === 'linux' ? ['cuda', 'cpu'] : ['cpu']
  sessionPromise = (async () => {
    try {
      return { session: await ort.InferenceSession.create(modelPath, { executionProviders: providers }), modelPath }
    } catch (error) {
      // GPU provider unavailable on this machine: fall back to CPU rather than fail.
      console.warn('[esrgan] GPU execution provider failed, using CPU:', error)
      return { session: await ort.InferenceSession.create(modelPath, { executionProviders: ['cpu'] }), modelPath }
    }
  })()
  sessionPromise.catch(() => {
    sessionPromise = undefined
    sessionModelPath = undefined
  })
  return sessionPromise
}

async function upscale(dataUrl: string): Promise<EsrganUpscaleResult> {
  const ort = loadOrt()
  if (!ort) throw new Error('onnxruntime-node is not installed (run pnpm install).')
  const { session, modelPath } = await getSession()

  const source = nativeImage.createFromDataURL(dataUrl)
  if (source.isEmpty()) throw new Error('The image could not be decoded.')
  const { width, height } = source.getSize()
  // toBitmap is BGRA on Windows and Linux (little-endian native order).
  const bgra = source.toBitmap()

  // Planar RGB float input for the whole image, built once.
  const plane = width * height
  const rgb = new Float32Array(plane * 3)
  for (let i = 0; i < plane; i++) {
    rgb[i] = bgra[i * 4 + 2] / 255
    rgb[plane + i] = bgra[i * 4 + 1] / 255
    rgb[2 * plane + i] = bgra[i * 4] / 255
  }

  const inputName = session.inputNames[0]
  const outputName = session.outputNames[0]
  let scale = 0
  let out: Buffer | undefined
  let outWidth = 0
  let outHeight = 0

  for (let ty = 0; ty < height; ty += TILE) {
    for (let tx = 0; tx < width; tx += TILE) {
      const tw = Math.min(TILE, width - tx)
      const th = Math.min(TILE, height - ty)
      // Padded region, clipped to the image.
      const px0 = Math.max(0, tx - PAD)
      const py0 = Math.max(0, ty - PAD)
      const px1 = Math.min(width, tx + tw + PAD)
      const py1 = Math.min(height, ty + th + PAD)
      const pw = px1 - px0
      const ph = py1 - py0

      const tile = new Float32Array(pw * ph * 3)
      for (let c = 0; c < 3; c++) {
        for (let y = 0; y < ph; y++) {
          const src = c * plane + (py0 + y) * width + px0
          tile.set(rgb.subarray(src, src + pw), c * pw * ph + y * pw)
        }
      }
      const result = await session.run({ [inputName]: new ort.Tensor('float32', tile, [1, 3, ph, pw]) })
      const output = result[outputName]
      const [, , oh, ow] = output.dims as number[]
      const data = output.data as Float32Array

      if (!out) {
        scale = Math.round(ow / pw)
        if (scale < 1 || ow !== pw * scale || oh !== ph * scale) throw new Error('Unexpected upscaler output size.')
        outWidth = width * scale
        outHeight = height * scale
        if (Math.max(outWidth, outHeight) > MAX_OUTPUT_EDGE) {
          throw new Error(`The result would be ${outWidth} × ${outHeight}; the limit is ${MAX_OUTPUT_EDGE}px per side.`)
        }
        out = Buffer.alloc(outWidth * outHeight * 4)
      }

      // Copy the unpadded centre of the tile into the output (BGRA).
      const oplane = ow * oh
      const offX = (tx - px0) * scale
      const offY = (ty - py0) * scale
      for (let y = 0; y < th * scale; y++) {
        const srcRow = (offY + y) * ow + offX
        const dstRow = ((ty * scale + y) * outWidth + tx * scale) * 4
        for (let x = 0; x < tw * scale; x++) {
          const s = srcRow + x
          const d = dstRow + x * 4
          out[d] = clampByte(data[2 * oplane + s])
          out[d + 1] = clampByte(data[oplane + s])
          out[d + 2] = clampByte(data[s])
          out[d + 3] = 255
        }
      }
    }
  }

  if (!out) throw new Error('The image is empty.')
  const png = nativeImage.createFromBitmap(out, { width: outWidth, height: outHeight }).toPNG()
  return {
    image: `data:image/png;base64,${png.toString('base64')}`,
    width: outWidth,
    height: outHeight,
    scale,
    model: path.basename(modelPath, '.onnx'),
  }
}

function clampByte(value: number): number {
  const scaled = Math.round(value * 255)
  return scaled < 0 ? 0 : scaled > 255 ? 255 : scaled
}

export function registerEsrganHandlers(): void {
  ipcMain.handle(ESRGAN_CHANNELS.status, () => esrganStatus())
  ipcMain.handle(ESRGAN_CHANNELS.upscale, (_event, dataUrl: unknown) => {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
      throw new Error('Expected an image data URL.')
    }
    // One upscale at a time: the GPU session is shared.
    const run = queue.then(() => upscale(dataUrl))
    queue = run.catch(() => undefined)
    return run
  })
}
