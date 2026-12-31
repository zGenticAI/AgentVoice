// A stand-in for Microsoft's calling kit, for test/teams-bot.test.ts: a pretend meeting inside the Teams bot's window, with
// one person in it, who says one long note (440 Hz). The meeting link's query says what it does (?refuse, ?empty, ?consent,
// ?quiet) and where it tells the test what it got (?tell=<address>), which can also have it end the call, with the code it gives.
class Events {
  heard = new Map()
  on(name, run) {
    this.heard.set(name, [...(this.heard.get(name) ?? []), run])
  }
  say(name) {
    for (const run of this.heard.get(name) ?? []) run()
  }
}
export class AzureCommunicationTokenCredential {
  constructor(token) {
    this.token = token
  }
}
export class LocalAudioStream {
  constructor(stream) {
    this.stream = stream
  }
}
export class LocalVideoStream extends LocalAudioStream {}
export const Features = { Recording: 'recording', Transcription: 'transcription' }
const wait = ms => new Promise(done => setTimeout(done, ms))

/** The loudest note in a stream, in Hz, or 0 for silence. */
async function note(ctx, stream, ms) {
  const ear = ctx.createAnalyser()
  ear.fftSize = 8192
  ear.smoothingTimeConstant = 0
  ctx.createMediaStreamSource(stream).connect(ear)
  const bins = new Float32Array(ear.frequencyBinCount)
  for (const until = performance.now() + ms; performance.now() < until; await wait(50)) {
    ear.getFloatFrequencyData(bins)
    const top = bins.reduce((best, v, i) => (v > bins[best] ? i : best), 0)
    if (bins[top] > -50) return Math.round((top * ctx.sampleRate) / ear.fftSize)
  }
  return 0
}

class Call extends Events {
  state = 'Connecting'
  remoteAudioStreams = []
  remoteParticipants = []
  localVideoStreams = []
  isMuted = false
  info = {}
  agreed = false
  constructor(who, link, sound) {
    super()
    this.ask = new URL(link).searchParams
    this.sound = sound
    void this.run(who)
  }
  async tell(what) {
    const res = await fetch(this.ask.get('tell'), { method: 'POST', body: JSON.stringify(what) }).catch(() => null)
    return res?.json()
  }
  go(state) {
    this.state = state
    this.say('stateChanged')
  }
  end(code, subCode) {
    if (this.state === 'Disconnected') return
    this.callEndReason = { code, subCode }
    // As the kit does: what it was given is stopped for good.
    for (const s of [this.sound, ...this.localVideoStreams]) for (const track of s.stream.getTracks()) track.stop()
    this.go('Disconnected')
  }
  async run(who) {
    const cameras = await navigator.mediaDevices.enumerateDevices()
    const real = await navigator.mediaDevices.getUserMedia({ audio: true }).then(() => 'open', err => err.name)
    await this.tell({ joined: who, mic: real, devices: cameras.length > 0 })
    this.go('InLobby')
    await wait(200)
    if (this.ask.has('refuse')) return this.end(0, 5854)
    const ctx = new AudioContext({ sampleRate: 48000 })
    const meeting = ctx.createMediaStreamDestination()
    const person = ctx.createOscillator()
    person.connect(meeting)
    if (!this.ask.has('quiet')) person.start()
    this.remoteAudioStreams = [{ getMediaStream: async () => meeting.stream }]
    if (!this.ask.has('empty')) this.remoteParticipants = [{ state: 'Connected' }, { state: 'InLobby' }]
    this.isMuted = this.ask.has('consent')
    this.go('Connected')
    this.info = { threadId: '19:meeting_abc@thread.v2' }
    await this.tell({ voice: await note(ctx, this.sound.stream, 10_000) })
    for (;;) {
      const { end } = (await this.tell({ waiting: true, muted: this.isMuted })) ?? {}
      if (end) return this.end(...end)
      if (this.state === 'Disconnected') return
      await wait(200)
    }
  }
  feature(name) {
    const call = this
    const on = this.ask.has('consent') && name === 'recording'
    return {
      isRecordingActive: on,
      isTranscriptionActive: false,
      get isTeamsConsentRequired() {
        return on && !call.agreed
      },
      async grantTeamsConsent() {
        await call.tell({ consent: true })
        setTimeout(() => (call.agreed = true), 300)
      },
    }
  }
  async unmute() {
    if (this.ask.has('consent') && !this.agreed) throw new Error('not agreed yet')
    this.isMuted = false
  }
  async startVideo(camera) {
    this.localVideoStreams = [camera]
    const video = document.createElement('video')
    video.muted = true
    video.srcObject = camera.stream
    await video.play()
    let pictures = 0
    const count = () => (pictures++, video.requestVideoFrameCallback(count))
    video.requestVideoFrameCallback(count)
    await wait(1500)
    const picture = document.createElement('canvas')
    ;[picture.width, picture.height] = [video.videoWidth, video.videoHeight]
    const g = picture.getContext('2d')
    g.drawImage(video, 0, 0)
    // The bot page of the test is one colour, so its middle says whether that page is what the meeting sees.
    const [r, green, b] = g.getImageData(picture.width / 2, picture.height / 2, 1, 1).data
    void this.tell({ camera: { width: picture.width, height: picture.height, pictures, colour: [r, green, b] } })
  }
  async hangUp(how) {
    await this.tell({ hungUp: how })
    this.end(0, 0)
  }
}

export class CallClient {
  async createCallAgent(credential, { displayName }) {
    return {
      join: ({ meetingLink }, { audioOptions }) => new Call({ name: displayName, token: credential.token }, meetingLink, audioOptions.localAudioStreams[0]),
    }
  }
}
