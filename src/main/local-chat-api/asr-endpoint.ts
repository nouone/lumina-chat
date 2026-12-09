// Streaming-voice endpointer: energy-gate segmentation of the phone's raw PCM
// stream, replacing the web page's client-side VAD entirely (Nou: "this needs
// better implementation... do the rebuild"). The browser is now a dumb mic
// pipe; all timing intelligence lives here, where the machine is idle and
// clocks are honest.
//
// Semantics preserved from the tuned web VAD (field-calibrated over 10 rounds):
//   - floor = median(rms of idle frames) * 4.5, clamped [0.012, 0.06]
//   - attack: voiced (zero-crossings < 8/10ms) AND rms > floor * 2.0
//   - preroll: 1.1 s of audio before the attack is prepended to the utterance
//   - endpoint: 1.2 s of sub-floor audio after the last voiced frame
//   - reject: < 0.35 s total or < 0.25 s voiced content (anti-tap, anti-echo-pop)
//   - hard cap: 30 s per utterance
// Plus what the web VAD never had: hysteresis (release at floor*1.2) so breath
// between words no longer looks like silence; silence measured on the audio
// clock (frame count), not wall time, so network bursts and stalls from the
// phone cannot end a turn early or late; and a slowly adapting noise floor so
// a room that gets louder or quieter after calibration (TV on, fan off) keeps
// endpointing sanely without restarting voice mode.
import { EventEmitter } from 'node:events'

export const FRAME_SAMPLES = 160 // 10 ms at 16 kHz
export const SAMPLE_RATE = 16000

export interface EnderpointerOptions {
  prerollFrames?: number
  silenceMs?: number
  minTotalMs?: number
  minVoicedMs?: number
  maxUtteranceMs?: number
  floorMin?: number
  floorMax?: number
  floorMultiplier?: number
  attackFactor?: number
  releaseFactor?: number
  calibrationMs?: number
  onState?: (state: 'calibrating' | 'listening' | 'recording') => void
}

const DEFAULTS: Required<Omit<EnderpointerOptions, 'onState'>> = {
  prerollFrames: 110,
  silenceMs: 1200,
  minTotalMs: 350,
  minVoicedMs: 250,
  maxUtteranceMs: 30000,
  floorMin: 0.012,
  floorMax: 0.06,
  floorMultiplier: 4.5,
  attackFactor: 2.0,
  releaseFactor: 1.2,
  calibrationMs: 1000,
}

// Adaptive floor: idle frames below the attack gate feed a rolling window;
// every FLOOR_UPDATE_FRAMES the floor is re-derived the same way calibration
// does it. Rises are rate-limited so quiet speech that never crosses the gate
// cannot ratchet the floor up; drops apply at once.
const FLOOR_WINDOW_FRAMES = 300 // 3 s of idle audio
const FLOOR_UPDATE_FRAMES = 50 // re-derive every 0.5 s
const FLOOR_MAX_RISE = 1.15

type Phase = 'calibrating' | 'idle' | 'speaking'

/** Pure, synchronous utterance segmentation over 10 ms float32 frames. */
export class EnergyEndpointer extends EventEmitter {
  private readonly o = { ...DEFAULTS }
  private readonly onState?: (state: 'calibrating' | 'listening' | 'recording') => void
  private phase: Phase = 'calibrating'
  private readonly cal: number[] = []
  private calFrames = 0
  private floor = DEFAULTS.floorMin
  private readonly preroll: Float32Array[] = []
  private prerollLen = 0
  private utterance: Float32Array[] = []
  private utteranceSamples = 0
  private voicedMs = 0
  private silenceFrames = 0
  private readonly idleRms: number[] = []
  private idleSinceUpdate = 0
  private readonly residual = new Float32Array(FRAME_SAMPLES)
  private residualLen = 0

  constructor(options: EnderpointerOptions = {}) {
    super()
    this.onState = options.onState
    Object.assign(this.o, options)
    for (const k of ['silenceMs', 'attackFactor', 'prerollFrames'] as const) {
      if (options[k] !== undefined) (this.o as Record<string, number>)[k] = options[k] as number
    }
  }

  get currentFloor(): number {
    return this.floor
  }

  get currentPhase(): Phase {
    return this.phase
  }

  /** Feed mono float32 PCM at 16 kHz, any chunk length. */
  push(samples: Float32Array): void {
    for (let i = 0; i < samples.length; i++) {
      this.residual[this.residualLen++] = samples[i]
      if (this.residualLen === FRAME_SAMPLES) {
        this.frame(new Float32Array(this.residual))
        this.residualLen = 0
      }
    }
  }

  /** Adjust the endpointing silence threshold live (page Voice Settings). */
  setSilenceMs(ms: number): void {
    this.o.silenceMs = Math.max(400, Math.min(4000, ms))
  }

  /** Drop an in-progress utterance without recalibrating (page muted the mic). */
  cancel(): void {
    if (this.phase === 'speaking') {
      this.utterance = []
      this.utteranceSamples = 0
      this.voicedMs = 0
      this.silenceFrames = 0
      this.phase = 'idle'
      this.onState?.('listening')
    }
    this.preroll.length = 0
    this.prerollLen = 0
    this.residualLen = 0
  }

  /** Discard buffered audio (voice mode off, interruption of the session). */
  reset(): void {
    this.phase = 'calibrating'
    this.cal.length = 0
    this.calFrames = 0
    this.preroll.length = 0
    this.prerollLen = 0
    this.utterance = []
    this.utteranceSamples = 0
    this.voicedMs = 0
    this.silenceFrames = 0
    this.idleRms.length = 0
    this.idleSinceUpdate = 0
    this.residualLen = 0
    this.onState?.('calibrating')
  }

  private frame(frame: Float32Array): void {
    let sum = 0
    let zc = 0
    for (let i = 0; i < frame.length; i++) {
      const v = frame[i]
      sum += v * v
      if (i && (v >= 0) !== (frame[i - 1] >= 0)) zc++
    }
    const rms = Math.sqrt(sum / frame.length)
    const voiced = zc < 8

    if (this.phase === 'calibrating') {
      this.cal.push(rms)
      this.calFrames++
      if (this.calFrames * 10 >= this.o.calibrationMs) {
        this.floor = this.deriveFloor(this.cal)
        this.cal.length = 0
        this.phase = 'idle'
        this.onState?.('listening')
      }
      this.pushPreroll(frame)
      return
    }

    if (this.phase === 'idle') {
      this.pushPreroll(frame)
      const attack = voiced && rms > this.floor * this.o.attackFactor
      if (!attack) this.trackFloor(rms)
      if (attack) {
        this.phase = 'speaking'
        this.utterance = [...this.preroll, frame]
        this.utteranceSamples = (this.prerollLen + frame.length)
        this.voicedMs = 10
        this.silenceFrames = 0
        this.preroll.length = 0
        this.prerollLen = 0
        this.onState?.('recording')
      }
      return
    }

    // speaking: hysteresis keeps level between floor*release and floor*attack
    // as speech, so inter-word dips do not end the turn.
    const stillVoiced = voiced && rms > this.floor * this.o.releaseFactor
    if (stillVoiced || rms > this.floor * this.o.attackFactor) {
      this.voicedMs += 10
      this.silenceFrames = 0
    } else {
      this.silenceFrames++
    }
    this.utterance.push(frame)
    this.utteranceSamples += frame.length

    const totalMs = this.utteranceSamples / FRAME_SAMPLES * 10
    if (this.silenceFrames * 10 >= this.o.silenceMs || totalMs >= this.o.maxUtteranceMs) {
      const pcm = concat(this.utterance, this.utteranceSamples)
      this.utterance = []
      this.utteranceSamples = 0
      this.phase = 'idle'
      this.onState?.('listening')
      if (totalMs >= this.o.minTotalMs && this.voicedMs >= this.o.minVoicedMs) {
        this.emit('utterance', pcm, { totalMs, voicedMs: this.voicedMs })
      } else {
        this.emit('rejected', { totalMs, voicedMs: this.voicedMs })
      }
      this.voicedMs = 0
      this.silenceFrames = 0
    }
  }

  private deriveFloor(samples: number[]): number {
    const sorted = [...samples].sort((a, b) => a - b)
    const half = sorted.slice(0, Math.max(1, Math.floor(sorted.length / 2)))
    const mean = half.reduce((a, b) => a + b, 0) / half.length
    return Math.max(this.o.floorMin, Math.min(this.o.floorMax, mean * this.o.floorMultiplier))
  }

  private trackFloor(rms: number): void {
    this.idleRms.push(rms)
    if (this.idleRms.length > FLOOR_WINDOW_FRAMES) this.idleRms.shift()
    if (++this.idleSinceUpdate < FLOOR_UPDATE_FRAMES || this.idleRms.length < FLOOR_UPDATE_FRAMES) return
    this.idleSinceUpdate = 0
    this.floor = Math.min(this.deriveFloor(this.idleRms), this.floor * FLOOR_MAX_RISE)
  }

  private pushPreroll(frame: Float32Array): void {
    this.preroll.push(frame)
    this.prerollLen += frame.length
    while (this.prerollLen > this.o.prerollFrames * FRAME_SAMPLES) {
      this.prerollLen -= this.preroll.shift()!.length
    }
  }
}

function concat(frames: Float32Array[], total: number): Float32Array {
  const out = new Float32Array(total)
  let o = 0
  for (const f of frames) {
    out.set(f, o)
    o += f.length
  }
  return out
}
