// One guest in the Teams meeting, through Microsoft's calling kit: it joins by link, sends only the sound and pictures
// this page makes, and keeps the last seconds it heard in memory. The real microphone and camera are never used.
import { CallClient, Features, LocalAudioStream, LocalVideoStream } from '@azure/communication-calling'
import type { Call, CallAgent, RemoteParticipant } from '@azure/communication-calling'
import { AzureCommunicationTokenCredential } from '@azure/communication-common'
import { RATE, Ring } from '../src/signal.ts'

export interface GuestEvents {
  state(state: string): void
  /** The call is over, or never began. */
  ended(end: { code: number; subCode: number; categories: string[] }): void
  note(text: string): void
}

export const wait = (ms: number) => new Promise<void>(done => setTimeout(done, ms))
export const wall = () => performance.timeOrigin + performance.now()
export const reason = (error: unknown) => {
  const e = error as { name?: string; message?: string; code?: unknown; subCode?: unknown }
  return [e?.name, e?.code !== undefined ? `code ${e.code}/${e.subCode ?? 0}` : '', e?.message].filter(Boolean).join(': ').slice(0, 300)
}

// The kit has its own sound and pictures from this page, so it has no need of the real ones. Should it ask, it is
// told no, as if the owner had pressed Block, and the trial notes it.
let asked: (what: string) => void = () => {}
if (navigator.mediaDevices) {
  navigator.mediaDevices.getUserMedia = async wanted => {
    asked([wanted?.audio ? 'microphone' : '', wanted?.video ? 'camera' : ''].filter(Boolean).join(' and '))
    throw new DOMException('This trial never uses the real microphone or camera.', 'NotAllowedError')
  }
}

export class Guest {
  readonly ctx = new AudioContext({ sampleRate: 48000 })
  private readonly on: GuestEvents
  private readonly mouth = this.ctx.createMediaStreamDestination()
  private readonly heard = new Ring(20)
  private readonly playing = new Set<{ node: AudioBufferSourceNode; gain: GainNode }>()
  private agent?: CallAgent
  private ready?: Promise<void>
  private readonly ears = new Audio()
  private stopEar = () => {}
  private picture?: MediaStream
  call?: Call

  constructor(on: GuestEvents) {
    this.on = on
    asked = what => on.note(`Microsoft's kit asked for the real ${what}: refused`)
    this.ears.muted = true
    // Silence all the time, so that what is sent never stops.
    const still = this.ctx.createConstantSource()
    const none = this.ctx.createGain()
    none.gain.value = 0
    still.connect(none).connect(this.mouth)
    still.start()
  }

  async join(link: string, token: string, name: string, picture?: MediaStream) {
    await this.ctx.resume()
    await (this.ready ??= this.ctx.audioWorklet.addModule('/hear.js'))
    this.agent ??= await new CallClient().createCallAgent(new AzureCommunicationTokenCredential(token), { displayName: name })
    this.picture = picture
    const call = this.agent.join(
      { meetingLink: link },
      {
        // A copy each time: the kit stops the sound it was given for good when a call ends.
        audioOptions: { muted: false, localAudioStreams: [new LocalAudioStream(this.mouth.stream.clone())] },
        ...(picture && {
          videoOptions: {
            localVideoStreams: [new LocalVideoStream(picture)],
            constraints: { send: { frameHeight: { max: 720 }, frameRate: { max: 15 } } },
          },
        }),
      },
    )
    this.call = call
    const changed = () => {
      if (call !== this.call) return
      this.on.state(call.state)
      if (call.state !== 'Disconnected') return
      const { code = 0, subCode = 0, resultCategories = [] } = { ...call.callEndReason } as { code?: number; subCode?: number; resultCategories?: string[] }
      this.call = undefined
      this.stopEar()
      this.on.ended({ code: call.callEndReason?.code ?? code, subCode: call.callEndReason?.subCode ?? subCode, categories: [...resultCategories] })
    }
    call.on('stateChanged', changed)
    changed()
  }

  /** The meeting's sound, once the call is connected. Rejects when Microsoft's kit doesn't give it. */
  async listen(patience = 30_000) {
    const call = this.call
    if (!call) throw new Error('not in a meeting')
    for (const until = wall() + patience; !call.remoteAudioStreams[0]; await wait(200)) {
      if (this.call !== call) throw new Error('the call ended first')
      if (wall() > until) throw new Error('no incoming sound was offered')
    }
    const stream = await call.remoteAudioStreams[0].getMediaStream()
    // Some versions of Chrome pass on a call's sound only while something plays it. Muted, so nobody hears it here.
    this.ears.srcObject = stream
    await this.ears.play().catch(() => {})
    const source = this.ctx.createMediaStreamSource(stream)
    const hear = new AudioWorkletNode(this.ctx, 'hear', { numberOfOutputs: 0 })
    hear.port.onmessage = ({ data }) => this.heard.push(data.start, data.block)
    source.connect(hear)
    this.stopEar()
    this.stopEar = () => {
      hear.port.onmessage = null
      source.disconnect()
      hear.disconnect()
      this.stopEar = () => {}
    }
  }

  /** In a meeting, and able to be heard: throws the reason when it isn't. */
  fit(who = 'It') {
    if (this.call?.state !== 'Connected') throw new Error(`${who} is no longer in the meeting`)
    if (this.call.isMuted) throw new Error(`${who} is muted in Teams, so nobody can hear it: press Unmute the test guests`)
  }

  /** What Teams is recording now, and whether it waits for this guest to agree to it. */
  recorded() {
    if (this.call?.state !== 'Connected') return { on: [], asked: false }
    const recording = this.call.feature(Features.Recording)
    const transcription = this.call.feature(Features.Transcription)
    const on = [recording.isRecordingActive ? 'recording' : '', transcription.isTranscriptionActive ? 'transcription' : ''].filter(Boolean)
    return { on, asked: on.length > 0 && (recording.isTeamsConsentRequired || transcription.isTeamsConsentRequired) }
  }

  /** Agrees to Teams recording or transcribing this guest, and turns on again what Teams turned off until then. */
  async agree() {
    if (!this.call || !this.recorded().asked) return
    const recording = this.call.feature(Features.Recording)
    if (recording.isTeamsConsentRequired) await recording.grantTeamsConsent()
    else await this.call.feature(Features.Transcription).grantTeamsConsent()
    // Teams takes a moment to know of it, and refuses the sound until then.
    for (const until = wall() + 10_000; this.recorded().asked && wall() < until; ) await wait(200)
    await this.unmute()
  }

  /** Turns its sound on again, and its camera. Only ever at the owner's word. */
  async unmute() {
    const call = this.call
    if (call?.isMuted) await call.unmute()
    if (call && this.picture && !call.localVideoStreams.length) await call.startVideo(new LocalVideoStream(this.picture))
  }

  /** The time of day (ms) when the audio clock stood at 0, as near as the page can tell. */
  private async zero() {
    let best = Infinity
    for (let i = 0; i < 25; i++) {
      best = Math.min(best, wall() - this.ctx.currentTime * 1000)
      await wait(4)
    }
    return best
  }

  /** What this guest heard between two times of day. */
  async between(from: number, to: number) {
    const zero = await this.zero()
    const start = Math.round(((from - zero) * RATE) / 1000)
    return this.heard.slice(start, start + Math.round(((to - from) * RATE) / 1000))
  }

  /** Says this to the meeting. Returns when it starts and ends (time of day, ms). */
  async say(sound: AudioBuffer) {
    const zero = await this.zero()
    const node = this.ctx.createBufferSource()
    const gain = this.ctx.createGain()
    node.buffer = sound
    node.connect(gain).connect(this.mouth)
    const at = this.ctx.currentTime + 0.05
    node.start(at)
    const piece = { node, gain }
    this.playing.add(piece)
    const done = new Promise<void>(over => (node.onended = () => (this.playing.delete(piece), over())))
    return { start: zero + at * 1000, end: zero + (at + sound.duration) * 1000, done }
  }

  /** Stops speaking at once, as an interruption does. */
  hush() {
    const now = this.ctx.currentTime
    for (const { node, gain } of this.playing) {
      gain.gain.setValueAtTime(1, now)
      gain.gain.linearRampToValueAtTime(0, now + 0.01)
      node.stop(now + 0.01)
    }
    return wall()
  }

  sound(samples: Float32Array, rate: number) {
    const buffer = this.ctx.createBuffer(1, Math.max(1, samples.length), rate)
    buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0)
    return buffer
  }

  async leave() {
    await this.call?.hangUp({ forEveryone: false })
  }
}

export { Features, LocalVideoStream }
export type { Call, RemoteParticipant }
