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

/** Routes the meeting's sound to the bot page, and again whenever the kit has a new stream for it (after a dropped connection). */
async function listen() {
  let remote
  let source
  const take = async () => {
    const next = call?.remoteAudioStreams[0]
    if (!next || next === remote) return
    remote = next
    const stream = await next.getMediaStream()
    if (remote !== next) return
    // Some versions of Chrome pass on a call's sound only while something plays it. Muted, so nobody hears it here.
    player.srcObject = stream
    await player.play().catch(() => {})
    source?.disconnect()
    source = ctx.createMediaStreamSource(stream)
    source.connect(ears)
    source.connect(meter)
    tell({ type: 'hearing' })
  }
  const again = () => take().catch(err => ((remote = undefined), tell({ type: 'trouble', what: 'hearing', why: reason(err) })))
  call.on('remoteAudioStreamsUpdated', again)
  await again()
}

/** Tells the service who else is there, as a count, that there was sound, and the meeting chat's id, as they change. */
async function watch(mine) {
  const samples = new Float32Array(meter.fftSize)
  let told = {}
  let soundAt = -Infinity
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
    await recorded(mine).catch(err => tell({ type: 'trouble', what: 'recording', why: reason(err) }))
    await wait(LOOK_MS)
  }
}

let recording = ''
let agreed = false
/**
 * Teams recording or transcribing: the service is told. Where the meeting's rules ask everyone to agree to it, Teams mutes
 * whoever hasn't, so the bot agrees for itself, which covers only its own voice and picture, and turns those on again.
 */
async function recorded(mine) {
  const [video, text] = [mine.feature(Features.Recording), mine.feature(Features.Transcription)]
  const on = [video.isRecordingActive ? 'recording' : '', text.isTranscriptionActive ? 'transcription' : ''].filter(Boolean).join(' and ')
  if (on !== recording) tell({ type: 'recorded', on: (recording = on) })
  const asks = () => Boolean(video.isTeamsConsentRequired || text.isTeamsConsentRequired)
  if (!on || agreed || !asks()) return
  agreed = true
  await (video.isTeamsConsentRequired ? video : text).grantTeamsConsent()
  // Teams takes a moment to know of it, and refuses the sound until then.
  for (let i = 0; i < 50 && asks(); i++) await wait(200)
  if (mine.isMuted) await mine.unmute()
  if (camera && !mine.localVideoStreams.length) await mine.startVideo(camera)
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
      openPage(page)
      void listen()
      void watch(mine)
    }
    mine.on('stateChanged', changed)
    changed()
  },

  /** Films this window, which the bot page fills, as the bot's camera. Chrome wants a person's click for it, which the service stands in for. */
  async film() {
    const mine = call
    if (!mine || camera) return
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
    if (call === mine) await mine.startVideo(camera)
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
