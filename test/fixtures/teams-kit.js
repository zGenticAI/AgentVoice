// A stand-in for Microsoft's calling kit, for test/teams-bot.test.ts: a pretend meeting inside the Teams bot's window, with
// one person in it, who says one long note (440 Hz). The meeting link's query says what it does (?refuse, ?empty, ?consent,
// ?quiet, ?anew: its sound is replaced, behind the same object, as after a dropped network; ?stubborn: with ?consent, the
// first yes fails; ?silenced: with ?consent, someone had muted the bot long before;
// ?later: with ?consent, the recording starts once the camera is on, which then goes off slowly; ?nocamera: with ?consent, it
// may have no camera, and someone mutes it after its yes; ?people: Priya speaks and a phone caller comes and goes; ?noshare: it
// may not share its screen; ?taken: someone else shares, soon after it; ?dropped: its share ends, and who shares instead shows only 2.5 s later, or never (?dropped=never);
// ?shared: with ?consent, the recording starts once it shares, which Teams then ends; ?early: with ?shared, Teams
// ends the share, and says why, 3 s before it says that it records; ?stuck: the first stop of a share fails; ?frozen: Chrome
// gives no picture of its window the first time) and where it tells the test what it got (?tell=<address>), which can also have it end the call, with the code it gives.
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
export const Features = { Recording: 'recording', Transcription: 'transcription', Capabilities: 'capabilities', UserFacingDiagnostics: 'diagnostics' }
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

/** Someone in the meeting, as the kit has them. */
class Person extends Events {
  constructor(state, identifier = {}, displayName = undefined) {
    super()
    Object.assign(this, { state, identifier, displayName, isSpeaking: false, videoStreams: [] })
  }
  set(change, values) {
    Object.assign(this, values)
    this.say(change)
  }
}

/** What a picture shows at some points, once it has been sent for a while. */
async function look(stream, points) {
  const video = document.createElement('video')
  video.muted = true
  video.srcObject = stream
  await video.play()
  let pictures = 0
  const count = () => (pictures++, video.requestVideoFrameCallback(count))
  video.requestVideoFrameCallback(count)
  await wait(1500)
  const picture = document.createElement('canvas')
  ;[picture.width, picture.height] = [video.videoWidth, video.videoHeight]
  const g = picture.getContext('2d')
  g.drawImage(video, 0, 0)
  const at = (x, y) => [...g.getImageData(x * picture.width, y * picture.height, 1, 1).data].slice(0, 3)
  return { width: picture.width, height: picture.height, pictures, colours: points.map(([x, y]) => at(x, y)) }
}

class Call extends Events {
  isScreenSharingOn = false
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
    if (this.ask.has('frozen')) {
      const real = navigator.mediaDevices.getDisplayMedia
      navigator.mediaDevices.getDisplayMedia = async () => {
        navigator.mediaDevices.getDisplayMedia = real
        return document.createElement('canvas').captureStream(0)
      }
    }
    void this.run(who)
  }
  mute() {
    this.isMuted = true
    this.mutedAt = performance.now()
    this.say('isMutedChanged')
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
    if (!this.ask.has('empty')) this.remoteParticipants = [new Person('Connected'), new Person('InLobby', { rawId: '8:orgid:nova' }, 'Nova')]
    this.isMuted = this.ask.has('consent') && !this.ask.has('later') && !this.ask.has('shared')
    this.go('Connected')
    if (this.ask.has('silenced')) this.mute()
    this.info = { threadId: '19:meeting_abc@thread.v2' }
    if (this.ask.has('people')) void this.people()
    if (this.ask.has('anew')) {
      const later = ctx.createMediaStreamDestination()
      const other = ctx.createOscillator()
      other.frequency.value = 660
      other.connect(later)
      other.start()
      await wait(1500)
      for (const track of meeting.stream.getTracks()) track.stop()
      this.remoteAudioStreams[0].getMediaStream = async () => later.stream
      this.say('remoteAudioStreamsUpdated')
    }
    await this.tell({ voice: await note(ctx, this.sound.stream, 10_000) })
    for (;;) {
      const { end } = (await this.tell({ waiting: true, muted: this.isMuted })) ?? {}
      if (end) return this.end(...end)
      if (this.state === 'Disconnected') return
      await wait(200)
    }
  }
  async people() {
    const [priya, caller] = [new Person('Connected', { rawId: '8:orgid:priya', microsoftTeamsUserId: 'priya' }, 'Priya'), new Person('Connected', { rawId: '4:+15550100', phoneNumber: '+15550100' })]
    this.remoteParticipants = [...this.remoteParticipants, priya, caller]
    this.say('remoteParticipantsUpdated')
    await wait(100)
    priya.set('isSpeakingChanged', { isSpeaking: true })
    await wait(300)
    priya.set('isSpeakingChanged', { isSpeaking: false })
    priya.set('displayNameChanged', { displayName: 'Priya (Acme)' })
    this.remoteParticipants = this.remoteParticipants.filter(p => p !== caller)
    this.say('remoteParticipantsUpdated')
  }
  /** The screen share: what the meeting sees of it is told each second, until it ends. */
  async startScreenSharing(screen) {
    if (this.isScreenSharingOn) throw new Error('already sharing')
    this.sharing = screen
    this.localVideoStreams = [...this.localVideoStreams, screen]
    await wait(300)
    this.isScreenSharingOn = true
    this.say('isScreenSharingOnChanged')
    if (this.ask.has('shared') && this.shared) void this.tell({ shareAgain: true })
    else if (this.ask.has('shared')) setTimeout(() => void this.recordShared(), 1500)
    if (this.ask.has('taken')) setTimeout(() => {
      this.remoteParticipants[0].videoStreams = [{ mediaStreamType: 'ScreenSharing', isAvailable: true }]
      this.dropShare()
    }, 2500)
    if (this.ask.has('dropped')) setTimeout(async () => {
      this.dropShare()
      await wait(2500)
      if (this.ask.get('dropped') !== 'never') this.remoteParticipants[0].videoStreams = [{ mediaStreamType: 'ScreenSharing', isAvailable: true }]
    }, 2500)
    void (async () => {
      while (this.sharing === screen) await this.tell({ screen: await look(screen.stream, [[0.5, 0.5], [0.05, 0.05], [0.5, 0.92]]), cameras: this.localVideoStreams.length })
    })()
  }
  async recordShared() {
    this.mute()
    if (this.ask.has('early')) {
      this.waits = true
      this.dropShare()
      await wait(3000)
      this.waits = false
      this.shared = true
      return
    }
    this.shared = true
    await wait(300)
    this.dropShare()
  }
  dropShare() {
    for (const track of this.sharing?.stream.getTracks() ?? []) track.stop()
    this.localVideoStreams = this.localVideoStreams.filter(s => s !== this.sharing)
    this.sharing = undefined
    this.isScreenSharingOn = false
    this.say('isScreenSharingOnChanged')
  }
  async stopScreenSharing() {
    if (!this.isScreenSharingOn) throw new Error('not sharing')
    if (this.ask.has('stuck') && !this.stuck) {
      this.stuck = true
      throw new Error('the network was gone')
    }
    this.dropShare()
    await this.tell({ stoppedSharing: true })
  }
  feature(name) {
    const call = this
    if (name === 'diagnostics') return { network: { getLatest: () => ({ networkReconnect: { value: 2 }, networkSendQuality: { value: 1 } }) }, media: { getLatest: () => ({ noNetwork: { value: false } }) } }
    if (name === 'capabilities') return { capabilities: { shareScreen: this.ask.has('noshare') ? { isPresent: false, reason: 'RoleRestricted' } : this.waits ? { isPresent: false, reason: 'ExplicitConsentRequired' } : { isPresent: true, reason: 'Capable' } } }
    // ?silenced: the recording starts once the mute is old enough to be someone's wish.
    const on = this.ask.has('consent') && name === 'recording' && (!this.ask.has('silenced') || performance.now() - this.mutedAt > 11_000) && (!this.ask.has('later') || this.filmed) && (!this.ask.has('shared') || this.shared)
    return {
      isRecordingActive: on,
      isTranscriptionActive: false,
      get isTeamsConsentRequired() {
        return on && !call.agreed
      },
      async grantTeamsConsent() {
        await call.tell({ consent: true })
        if (call.ask.has('stubborn') && !call.failed) {
          call.failed = true
          throw new Error('Failed to set consent')
        }
        setTimeout(() => (call.agreed = true), 300)
      },
    }
  }
  async unmute() {
    if (this.ask.has('consent') && !this.agreed) throw new Error('not agreed yet')
    this.isMuted = false
    this.say('isMutedChanged')
    if (this.ask.has('nocamera')) setTimeout(() => this.mute(), 1000)
  }
  async startVideo(camera) {
    if (this.ask.has('nocamera')) throw new Error('Failed to start video')
    this.localVideoStreams = [...this.localVideoStreams, camera]
    if (this.ask.has('later') && !this.filmed) {
      this.filmed = true
      this.mute()
      setTimeout(() => (this.localVideoStreams = this.localVideoStreams.filter(s => s !== camera)), 2000)
    }
    // The bot page of the test is one colour, so its middle says whether that page is what the meeting sees.
    const { colours, ...picture } = await look(camera.stream, [[0.5, 0.5]])
    void this.tell({ camera: { ...picture, colour: colours[0] } })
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
