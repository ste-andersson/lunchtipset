const PATH = '/phone-sounds/'
const AMBIENCE_VOLUME = 0.12

let ringback: HTMLAudioElement | null = null
let ambience: HTMLAudioElement | null = null
const click = typeof Audio !== 'undefined' ? new Audio(`${PATH}phone_click.mp3`) : null

function play(a: HTMLAudioElement) {
  a.currentTime = 0
  void a.play().catch(() => {})
}

export function playClick() {
  if (click) play(click)
}

export function startRingback() {
  if (ringback) return
  ringback = new Audio(`${PATH}ringback_tone.mp3`)
  ringback.loop = true
  play(ringback)
}

export function stopRingback() {
  if (!ringback) return
  ringback.pause()
  ringback = null
  playClick()
}

/** A quiet background loop gives the call a sense of place. */
export function startAmbience(file: string | null) {
  stopAmbience()
  if (!file) return
  ambience = new Audio(`${PATH}${file}`)
  ambience.loop = true
  ambience.volume = AMBIENCE_VOLUME
  play(ambience)
}

export function stopAmbience() {
  ambience?.pause()
  ambience = null
}

export function setPhoneAudioMuted(muted: boolean) {
  for (const a of [ringback, ambience, click]) if (a) a.muted = muted
}

/*
 * The ringtone of a phone that is being called: an old-fashioned bell. Two bells are
 * struck alternately by a clapper about 25 times a second, which gives the classic
 * "brrr-brrr" trill, rung twice and then a pause. It is synthesised, so there is no file.
 */
const RING_STRIKES_PER_S = 25
const RING_BURST_S = 0.45
const RING_BURST_GAP_S = 0.2
const RING_PAUSE_S = 2
const RING_LEVEL = 0.22
/** Each bell is a few partials: frequency and strength. */
const BELLS: [number, number][][] = [
  [
    [1180, 1],
    [2370, 0.45],
    [3560, 0.2],
  ],
  [
    [1480, 1],
    [2980, 0.45],
    [4470, 0.2],
  ],
]

interface Ringtone {
  ctx: AudioContext
  timer: ReturnType<typeof setTimeout> | null
}
let ringtone: Ringtone | null = null

export function startRingtone() {
  if (ringtone) return
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return
  const ctx = new Ctor()
  const state: Ringtone = { ctx, timer: null }
  ringtone = state

  const master = ctx.createGain()
  master.gain.value = RING_LEVEL
  master.connect(ctx.destination)
  const bells = BELLS.map((partials) => {
    const strike = ctx.createGain()
    strike.gain.value = 0
    strike.connect(master)
    for (const [hz, level] of partials) {
      const osc = ctx.createOscillator()
      const part = ctx.createGain()
      osc.frequency.value = hz
      part.gain.value = level
      osc.connect(part).connect(strike)
      osc.start()
    }
    return strike.gain
  })

  /** One clapper hit: a sharp attack and a quick decay, on the bell whose turn it is. */
  const hit = (at: number, n: number) => {
    const gain = bells[n % bells.length]
    if (!gain) return
    gain.setValueAtTime(0.0001, at)
    gain.linearRampToValueAtTime(1, at + 0.003)
    gain.exponentialRampToValueAtTime(0.0001, at + 0.035)
  }

  const cycle = (start: number) => {
    let t = start
    for (let burst = 0; burst < 2; burst++) {
      const strikes = Math.round(RING_BURST_S * RING_STRIKES_PER_S)
      for (let i = 0; i < strikes; i++) hit(t + i / RING_STRIKES_PER_S, i)
      t += RING_BURST_S + RING_BURST_GAP_S
    }
    const next = t - RING_BURST_GAP_S + RING_PAUSE_S
    state.timer = setTimeout(() => cycle(next), Math.max(0, (next - ctx.currentTime - 0.25) * 1000))
  }

  // Browsers keep sound off until the person has tapped something; start when they do.
  const resume = () => void ctx.resume().catch(() => {})
  resume()
  if (ctx.state !== 'running') {
    document.addEventListener('pointerdown', resume, { once: true })
    document.addEventListener('keydown', resume, { once: true })
  }
  cycle(ctx.currentTime + 0.05)
}

export function stopRingtone() {
  if (!ringtone) return
  if (ringtone.timer) clearTimeout(ringtone.timer)
  void ringtone.ctx.close().catch(() => {})
  ringtone = null
}
