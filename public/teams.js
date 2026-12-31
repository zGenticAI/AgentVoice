// The Teams bot (TEAMS_BOT=own), inside a Chrome of its own on the owner's computer: it joins the meeting as a guest with
// Microsoft's calling kit, opens the bot page in a frame once it has been let in, gives that page the meeting's sound,
// and sends the page's voice and picture to the meeting. The voice service tells it what to do through Chrome's
// debugging pipe (agentVoiceBot, below) and hears from it the same way (tell): src/teams/bot.ts. It never uses the
// computer's own microphone or camera.
import { AzureCommunicationTokenCredential, CallClient, Features, LocalAudioStream, LocalVideoStream } from '/teams-kit.js'

const WIDTH = 1280
const HEIGHT = 720
// The pictures a second the camera sends: the bot page's wave is drawn at 15.
const FPS = 15
// From this loudness on (0 to 1, about -50 dB), what the meeting sends counts as someone saying something.
const LOUD = 0.003
const LOOK_MS = 500
// How often the service hears that the meeting isn't silent.
const SOUND_EVERY_MS = 5000

const wait = ms => new Promise(done => setTimeout(done, ms))
/** To the service: what happened, never what was said, or by whom. */
const tell = event => globalThis.agentVoiceEvent?.(JSON.stringify(event))
/** A failure, short: the kit's own code where it has one. */
const reason = err => [err?.name, err?.code === undefined ? '' : `code ${err.code}/${err.subCode ?? 0}`, err?.message].filter(Boolean).join(': ').slice(0, 300)

// The kit has its sound and pictures from this page, so it has no need of the real ones. Should it ask, the answer is no.
if (navigator.mediaDevices) {
  navigator.mediaDevices.getUserMedia = async () => {
    throw new DOMException('The Teams bot never uses the real microphone or camera.', 'NotAllowedError')
  }
}

const ctx = new AudioContext({ sampleRate: 48000 })
// What the meeting hears: the bot page's voice, over silence that never stops, so that what is sent never does.
const mouth = ctx.createMediaStreamDestination()
const still = ctx.createConstantSource()
const none = ctx.createGain()
none.gain.value = 0
still.connect(none).connect(mouth)
still.start()
// What the bot page hears: the meeting, whichever stream the kit gives it in, and a meter on it.
const ears = ctx.createMediaStreamDestination()
const meter = ctx.createAnalyser()
meter.fftSize = 2048
const player = new Audio()
player.muted = true

let call
let admitted = false
let ended = null
let leaving = false
let camera = null
let frame = null

let heard
let source
/**
 * Routes the meeting's sound to the bot page: at the start, and again when the kit has made its connection anew after a
 * dropped network. It then gives the same stream object as before, with other sound in it, so it is the sound itself
 * (its track) that tells whether anything changed.
 */
async function hearMeeting() {
  try {
    const stream = await call?.remoteAudioStreams[0]?.getMediaStream()
    const track = stream?.getAudioTracks()[0]
    if (!track || track === heard) return
    heard = track
    // Some versions of Chrome pass on a call's sound only while something plays it. Muted, so nobody hears it here.
    player.srcObject = stream
    await player.play().catch(() => {})
    if (heard !== track) return
    source?.disconnect()
    source = ctx.createMediaStreamSource(stream)
    source.connect(ears)
    source.connect(meter)
    tell({ type: 'hearing' })
  } catch (err) {
    heard = undefined
    tell({ type: 'trouble', what: 'hearing', why: reason(err) })
  }
}

/** Tells the service who else is there, as a count, that there was sound, and the meeting chat's id, as they change. */
async function watch(mine) {
  const samples = new Float32Array(meter.fftSize)
  let told = {}
  let soundAt = -Infinity
  const steps = [step('recording', recorded), step('the camera', show)]
  while (call === mine) {
    const people = mine.remoteParticipants.filter(p => !['InLobby', 'Disconnected'].includes(p.state)).length
    const chat = mine.info?.threadId ?? ''
    const muted = mine.isMuted === true
    if (people !== told.people || chat !== told.chat || muted !== told.muted) tell({ type: 'meeting', ...(told = { people, chat, muted }) })
    meter.getFloatTimeDomainData(samples)
    if (performance.now() - soundAt >= SOUND_EVERY_MS && Math.sqrt(samples.reduce((sum, v) => sum + v * v, 0) / samples.length) >= LOUD) {
      soundAt = performance.now()
      tell({ type: 'sound' })
    }
    // Its sound has stopped for good, and nothing said so.
    if (heard?.readyState === 'ended') void hearMeeting()
    for (const run of steps) void run(mine)
    await wait(LOOK_MS)
  }
}

/** Something to see to at each look, one at a time, which holds nothing else up. It is tried again after a failure, which is told once. */
function step(what, run) {
  let busy = false
  let told = ''
  return async mine => {
    if (busy) return
    busy = true
    try {
      await run(mine)
    } catch (err) {
      if (call === mine && reason(err) !== told) tell({ type: 'trouble', what, why: (told = reason(err)) })
    }
    busy = false
  }
}

/** The recording or transcription under way that waits for the bot's yes, if one does. */
const asking = mine => [Features.Recording, Features.Transcription].map(f => mine.feature(f)).find(f => (f.isRecordingActive || f.isTranscriptionActive) && f.isTeamsConsentRequired)

let recording = ''
// Since when it has been muted. A mute older than this as Teams asks for its yes is someone's wish, and stays.
let mutedAt = Infinity
const WISH_MS = 10_000
// While it has yet to agree, or to turn its sound on again after that: when it tries next.
let owes = false
let staysMuted = false
let nextTry = 0
const AGAIN_MS = 5000
/**
 * Teams recording or transcribing: the service is told. Where the meeting's rules ask everyone to agree to it, Teams mutes
 * whoever hasn't, so the bot agrees for itself, which covers only its own voice and picture, and turns its sound on again,
 * once each time it is asked. (Its camera, which Teams stops too, is show's.)
 */
async function recorded(mine) {
  const [video, text] = [mine.feature(Features.Recording), mine.feature(Features.Transcription)]
  const on = [video.isRecordingActive ? 'recording' : '', text.isTranscriptionActive ? 'transcription' : ''].filter(Boolean).join(' and ')
  if (on !== recording) tell({ type: 'recorded', on: (recording = on) })
  if (asking(mine) && !owes) {
    owes = true
    staysMuted = mine.isMuted && performance.now() - mutedAt > WISH_MS
    nextTry = 0
  }
  if (!owes || performance.now() < nextTry) return
  nextTry = performance.now() + AGAIN_MS
  if (asking(mine)) {
    await asking(mine).grantTeamsConsent()
    // Teams takes a moment to know of it, and refuses the sound until then.
    for (let i = 0; i < 50 && asking(mine); i++) await wait(200)
  }
  if (mine.isMuted && !staysMuted) await mine.unmute()
  owes = false
}

let nextShow = 0
/** Its camera on, from when it has a picture: at the start, and again whenever Teams has turned it off. */
async function show(mine) {
  if (!camera || mine.localVideoStreams.length || asking(mine) || performance.now() < nextShow) return
  nextShow = performance.now() + AGAIN_MS
  await mine.startVideo(camera)
}

/** The bot page, in the frame that fills this window: from when the bot is let in until it is out. */
function openPage(url) {
  frame = document.createElement('iframe')
  frame.allow = 'autoplay'
  frame.src = url
  document.body.append(frame)
}

function over(mine) {
  const { code = 0, subCode = 0 } = mine.callEndReason ?? {}
  ended = { code, subCode, admitted, asked: leaving }
  call = undefined
  // Told first: the page's link to the service closes with the frame, and the service then asks how the bot left.
  tell({ type: 'ended', ...ended })
  frame?.remove()
}

globalThis.agentVoiceBot = {
  // --- For the service (src/teams/bot.ts) ---

  /** Asks to join. Resolves once the kit has begun; what comes of it is told as it happens. */
  async join({ link, token, name, page }) {
    await ctx.resume()
    const agent = await new CallClient().createCallAgent(new AzureCommunicationTokenCredential(token), { displayName: name })
    // A copy: the kit stops the sound it was given for good when the call ends.
    const mine = (call = agent.join({ meetingLink: link }, { audioOptions: { muted: false, localAudioStreams: [new LocalAudioStream(mouth.stream.clone())] } }))
    const changed = () => {
      if (call !== mine) return
      if (mine.state === 'Disconnected') return over(mine)
      tell({ type: 'state', state: mine.state })
      if (mine.state !== 'Connected' || admitted) return
      admitted = true
      // Nobody in the meeting can have muted it before now.
      if (mine.isMuted) mutedAt = performance.now()
      openPage(page)
      mine.on('remoteAudioStreamsUpdated', hearMeeting)
      void hearMeeting()
      void watch(mine)
    }
    mine.on('stateChanged', changed)
    mine.on('isMutedChanged', () => (mutedAt = mine.isMuted ? performance.now() : Infinity))
    changed()
  },

  /** Films this window, which the bot page fills, for the bot's camera (show). Chrome wants a person's click for it, which the service stands in for. */
  async film() {
    if (!call || camera) return
    const picture = document.createElement('canvas')
    picture.width = WIDTH
    picture.height = HEIGHT
    const g = picture.getContext('2d', { alpha: false })
    const video = document.createElement('video')
    video.muted = true
    video.srcObject = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: FPS, width: { max: WIDTH }, height: { max: HEIGHT } },
      audio: false,
      preferCurrentTab: true,
      selfBrowserSurface: 'include',
    })
    await video.play()
    // Drawn again and again, by a clock that doesn't slow down when the window is covered: a window that doesn't change
    // gives no new pictures, and someone who joins later would see none.
    const paint = () => {
      const scale = Math.min(WIDTH / (video.videoWidth || WIDTH), HEIGHT / (video.videoHeight || HEIGHT))
      const [w, h] = [video.videoWidth * scale, video.videoHeight * scale]
      g.fillStyle = '#0b0d12'
      g.fillRect(0, 0, WIDTH, HEIGHT)
      g.drawImage(video, (WIDTH - w) / 2, (HEIGHT - h) / 2, w, h)
    }
    paint()
    const clock = new Worker(URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${1000 / FPS})`])))
    clock.onmessage = paint
    camera = new LocalVideoStream(picture.captureStream(FPS))
  },

  /** Leaves the meeting. How it left, or null if it never asked to join. */
  async leave() {
    leaving = true
    await call?.hangUp({ forEveryone: false })
    return ended
  },

  // --- For the bot page in the frame (startAgent in public/agent.js) ---

  /** The meeting's sound, without the assistant's own. */
  hear: () => ears.stream.clone(),
  /** The assistant's voice, for the meeting to hear. */
  speak: voice => void ctx.createMediaStreamSource(voice).connect(mouth),
}
