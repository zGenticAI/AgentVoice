// A stand-in for Microsoft's calling kit: a pretend meeting inside the page. Each guest hears the others, never itself,
// 120 ms late, as noise is laid over it. One person is there and speaks now and then. The meeting lets a guest in after a
// moment, and ends each call with the code Teams' list has for it. It is set by the meeting link's ?end=, ?own, ?deaf and ?consent.
type Listener = (arg?: never) => void
class Events {
  private readonly all = new Map<string, Set<Listener>>()
  on(name: string, run: Listener) {
    if (!this.all.has(name)) this.all.set(name, new Set())
    this.all.get(name)!.add(run)
  }
  off(name: string, run: Listener) {
    this.all.get(name)?.delete(run)
  }
  tell(name: string, arg?: unknown) {
    for (const run of this.all.get(name) ?? []) run(arg as never)
  }
}
export class LocalAudioStream {
  readonly stream: MediaStream
  constructor(stream: MediaStream) { this.stream = stream }
}
export class LocalVideoStream extends LocalAudioStream {}

const LATE = 0.12
interface Meeting { ctx: AudioContext; calls: Set<Call>; person: MediaStreamAudioDestinationNode }
const top_ = window.top as unknown as { meeting?: Meeting }
function meeting(): Meeting {
  if (top_.meeting) return top_.meeting
  const ctx = new AudioContext({ sampleRate: 48000 })
  const person = ctx.createMediaStreamDestination()
  return (top_.meeting = { ctx, calls: new Set(), person })
}

export const Features = { UserFacingDiagnostics: 'diagnostics', MediaStats: 'stats', Recording: 'recording', Transcription: 'transcription', Capabilities: 'capabilities' }

class Person extends Events {
  identifier = { communicationUserId: 'a-person' }
  displayName = 'Priya'
  isSpeaking = false
}

class Call extends Events {
  state = 'Connecting'
  isMuted = false
  callEndReason?: { code: number; subCode: number; resultCategories: string[] }
  remoteAudioStreams: { getMediaStream(): Promise<MediaStream> }[] = []
  remoteParticipants = [new Person()]
  info = { threadId: undefined }
  readonly options: { audioOptions: { localAudioStreams: LocalAudioStream[] }; videoOptions?: { localVideoStreams: LocalVideoStream[] } }
  readonly link: URL
  readonly mouth = meeting().ctx.createGain()
  isScreenSharingOn = false
  localVideoStreams: LocalVideoStream[] = []
  asking = false
  mix = meeting().ctx.createMediaStreamDestination()
  constructor(link: URL, options: Call['options']) {
    super()
    this.link = link
    this.options = options
    this.localVideoStreams = options.videoOptions?.localVideoStreams ?? []
    setTimeout(() => this.go('InLobby'), 200)
    setTimeout(() => this.enter(), 700)
  }
  go(state: string) {
    this.state = state
    this.tell('stateChanged')
  }
  private enter() {
    const m = meeting()
    if (this.link.searchParams.get('end') === 'refused') return this.end(5854)
    void m.ctx.resume()
    m.ctx.createMediaStreamSource(this.options.audioOptions.localAudioStreams[0].stream).connect(this.mouth)
    const hear = (from: Call, to: Call) => {
      const late = m.ctx.createDelay()
      late.delayTime.value = LATE
      from.mouth.connect(late).connect(to.mix)
    }
    for (const other of m.calls) { hear(other, this); hear(this, other) }
    if (this.link.searchParams.has('own')) hear(this, this)
    m.calls.add(this)
    // The person: a buzz for a second out of every four, from the first second on.
    const buzz = m.ctx.createOscillator()
    const loud = m.ctx.createGain()
    buzz.type = 'sawtooth'
    buzz.frequency.value = 140
    loud.gain.value = 0
    buzz.connect(loud).connect(this.mix)
    buzz.start()
    const person = this.remoteParticipants[0]
    const speak = () => {
      if (this.state !== 'Connected') return
      loud.gain.setValueAtTime(0.05, m.ctx.currentTime)
      setTimeout(() => { person.isSpeaking = true; person.tell('isSpeakingChanged') }, 250)
      setTimeout(() => { loud.gain.value = 0; person.isSpeaking = false; person.tell('isSpeakingChanged') }, 1000)
      setTimeout(speak, 4000)
    }
    setTimeout(speak, 1000)
    this.remoteAudioStreams = [{ getMediaStream: async () => {
      if (this.link.searchParams.has('deaf')) throw new Error('Getting raw audio media stream is currently disabled')
      return this.mix.stream
    } }]
    if (this.link.searchParams.has('consent')) {
      this.asking = true
      this.mouth.gain.value = 0
      this.isMuted = true
      this.localVideoStreams = []
    }
    this.go('Connected')
  }
  async unmute() {
    if (this.asking) throw Object.assign(new Error('Unmute operation not allowed'), { code: 400, subCode: 41108 })
    this.isMuted = false
    this.mouth.gain.value = 1
    this.tell('isMutedChanged')
  }
  async startVideo(stream: LocalVideoStream) { this.localVideoStreams = [stream] }
  end(subCode: number) {
    if (this.state === 'Disconnected') return
    meeting().calls.delete(this)
    this.mouth.disconnect()
    // As the real one does.
    for (const track of this.options.audioOptions.localAudioStreams[0].stream.getTracks()) track.stop()
    this.callEndReason = { code: 0, subCode, resultCategories: ['Success'] }
    this.go('Disconnected')
  }
  async hangUp() { this.end(0) }
  sharing?: LocalVideoStream
  async startScreenSharing(stream: LocalVideoStream) { this.sharing = stream; this.isScreenSharingOn = true }
  async stopScreenSharing() { this.sharing = undefined; this.isScreenSharingOn = false }
  feature(name: string) {
    const events = new Events()
    if (name === 'diagnostics') return { media: events, network: events }
    if (name === 'capabilities') return { capabilities: { shareScreen: { isPresent: true, reason: 'Capable' } } }
    if (name === 'recording') {
      Object.defineProperty(events, 'isTeamsConsentRequired', { get: () => this.asking })
      return Object.assign(events, { isRecordingActive: this.link.searchParams.has('consent'), grantTeamsConsent: async () => void setTimeout(() => (this.asking = false), 600) })
    }
    if (name === 'transcription') return Object.assign(events, { isTranscriptionActive: false, isTeamsConsentRequired: false })
    return { createCollector: () => {
      const count = (stream?: LocalVideoStream) => {
        if (!stream) return () => []
        const video = document.createElement('video')
        video.muted = true
        video.srcObject = stream.stream
        void video.play()
        let frames = 0
        const tick = () => { frames++; video.requestVideoFrameCallback(tick) }
        video.requestVideoFrameCallback(tick)
        return () => {
          const fps = frames / 2
          frames = 0
          return [{ id: 'v', frameWidthSent: { raw: [video.videoWidth] }, frameHeightSent: { raw: [video.videoHeight] }, frameRateSent: { raw: [fps] } }]
        }
      }
      const camera = count(this.options.videoOptions?.localVideoStreams[0])
      let screen = count()
      let shown: LocalVideoStream | undefined
      const timer = setInterval(() => {
        if (this.state === 'Disconnected') return clearInterval(timer)
        if (this.sharing !== shown) screen = count(shown = this.sharing)
        events.tell('summaryReported', { video: { send: camera() }, screenShare: { send: screen() } })
      }, 2000)
      return events
    } }
  }
}

export class CallClient {
  async createCallAgent(_token: unknown, { displayName }: { displayName: string }) {
    if (!/\bAI\b/.test(displayName)) throw new Error('not named as an AI')
    return { join: ({ meetingLink }: { meetingLink: string }, options: Call['options']) => new Call(new URL(meetingLink), options) }
  }
}
