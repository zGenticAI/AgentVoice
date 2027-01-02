// The Teams bot (TEAMS_BOT=own), inside a Chrome of its own on the owner's computer: it joins the meeting as a guest with
// Microsoft's calling kit, opens the bot page in a frame once it has been let in, gives that page the meeting's sound,
// and sends the page's voice and picture to the meeting, and the slides as its screen. The voice service tells it what to do through Chrome's
// debugging pipe (agentVoiceBot, below) and hears from it the same way (tell): src/teams/bot.ts. It never uses the
// computer's own microphone or camera.
import { AzureCommunicationTokenCredential, CallClient, Features, LocalAudioStream, LocalVideoStream } from '/teams-kit.js'

const WIDTH = 1280
const HEIGHT = 720
// The pictures a second the camera sends: the bot page's wave is drawn at 15.
const FPS = 15
// The longest it waits for the first picture of its window.
const FIRST_MS = 4000
// A slide stands still: a few pictures a second are enough for whoever joins later.
const SLIDES_FPS = 5
// From this loudness on (0 to 1, about -50 dB), what the meeting sends counts as someone saying something.
const LOUD = 0.003
const LOOK_MS = 500
// How often the service hears that the meeting isn't silent.
const SOUND_EVERY_MS = 5000

const wait = ms => new Promise(done => setTimeout(done, ms))
/** To the service: what happened, never what was said. Who is there, and is speaking, only where it asked for names (follow). */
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
// What the bot page hears: the meeting, whichever stream the kit gives it in, and a meter on it and on the page's own voice.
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

const there = p => !['InLobby', 'Disconnected'].includes(p.state)
/** Someone's id, as the meeting chat has it too. */
const idOf = who => who?.rawId ?? who?.communicationUserId ?? who?.phoneNumber ?? (who?.microsoftTeamsUserId ? `8:${who.isAnonymous ? 'teamsvisitor' : 'orgid'}:${who.microsoftTeamsUserId}` : who?.id) ?? ''

/** Tells the service who comes, goes, begins and stops speaking, by the names the meeting shows: only where it asked (SPEAKER_NAMES). */
function follow(mine) {
  const people = new Map()
  const look = p => {
    const told = people.get(p)
    const here = there(p) && mine.remoteParticipants.includes(p)
    const say = kind => tell({ type: 'person', kind, id: idOf(p.identifier), name: p.displayName ?? '', phone: p.identifier?.phoneNumber !== undefined })
    if (here !== told.here) say((told.here = here) ? 'join' : 'leave')
    else if (here && told.name !== p.displayName) say('update')
    told.name = p.displayName
    const speaking = here && p.isSpeaking === true
    // Who leaves while speaking has stopped.
    if (speaking !== told.speaking && here) say(speaking ? 'speech_on' : 'speech_off')
    told.speaking = speaking
  }
  const all = () => {
    for (const p of mine.remoteParticipants) {
      if (people.has(p)) continue
      people.set(p, { here: false, name: undefined, speaking: false })
      for (const change of ['stateChanged', 'displayNameChanged', 'isSpeakingChanged']) p.on(change, () => people.has(p) && look(p))
    }
    for (const p of people.keys()) {
      look(p)
      if (!mine.remoteParticipants.includes(p)) people.delete(p)
    }
  }
  mine.on('remoteParticipantsUpdated', all)
  all()
}

/** Tells the service who else is there, as a count, that there was sound, and the meeting chat's id, as they change. */
async function watch(mine) {
  const samples = new Float32Array(meter.fftSize)
  let told = {}
  let soundAt = -Infinity
  const steps = [step('recording', recorded), step('the camera', show), step('the slides', keepSharing)]
  while (call === mine) {
    const people = mine.remoteParticipants.filter(there).length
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

/**
 * Whether Teams keeps its screen from it until it has agreed. The kit ends a share on word that everyone is to be asked,
 * which can come before the recording itself has (asking).
 */
const held = mine => !!asking(mine) || owes || mine.feature(Features.Capabilities)?.capabilities?.shareScreen?.reason === 'ExplicitConsentRequired'

let recording = ''
// Since when it has been muted. A mute older than this as Teams asks for its yes is someone's wish, and stays.
let mutedAt = Infinity
const WISH_MS = 10_000
// While it has yet to agree, or to turn its sound on again after that: when it tries next.
let owes = false
let staysMuted = false
let nextTry = 0
const AGAIN_MS = 5000
// When it was last asked for its yes.
let askedAt = -Infinity
/**
 * Teams recording or transcribing: the service is told. Where the meeting's rules ask everyone to agree to it, Teams mutes
 * whoever hasn't, so the bot agrees for itself, which covers only its own voice and picture, and turns its sound on again,
 * once each time it is asked. (Its camera, which Teams stops too, is show's.)
 */
async function recorded(mine) {
  const [video, text] = [mine.feature(Features.Recording), mine.feature(Features.Transcription)]
  const on = [video.isRecordingActive ? 'recording' : '', text.isTranscriptionActive ? 'transcription' : ''].filter(Boolean).join(' and ')
  if (on !== recording) tell({ type: 'recorded', on: (recording = on) })
  if (asking(mine)) askedAt = performance.now()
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
  askedAt = performance.now()
  owes = false
}

let nextShow = 0
/** Its camera on, from when it has a picture: at the start, and again whenever Teams has turned it off. */
async function show(mine) {
  // The slides are one of these too, while it shares them.
  if (!camera || mine.localVideoStreams.some(s => s !== slides?.sent) || asking(mine) || performance.now() < nextShow) return
  nextShow = performance.now() + AGAIN_MS
  await mine.startVideo(camera)
}

/** Runs this again and again, by a clock that doesn't slow down when the window is covered. Returns how to stop it. */
function everyPicture(fps, run) {
  const clock = new Worker(URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${1000 / fps})`])))
  clock.onmessage = run
  return () => clock.terminate()
}
function newPicture() {
  const picture = document.createElement('canvas')
  picture.width = WIDTH
  picture.height = HEIGHT
  return [picture, picture.getContext('2d', { alpha: false })]
}

// --- The slides (docs/presenting.md): what Recall's bot shows of the slides page, this one draws itself, as sharp as it came,
// since Chrome can film this window only once, for the camera. The link, and what it does with it, is the page's (public/slides.js).

/** What is on the slides page now, drawn: its slides, and its frames and their words, from the page itself. */
function slidesView(page) {
  const [picture, g] = newPicture()
  const words = Object.fromEntries(['starting', 'paused', 'ended'].map(id => [id, [...page.querySelectorAll(`#${id} p`)].map(p => ({ text: p.textContent.trim(), big: p.className === 'big' }))]))
  const question = page.getElementById('questions')?.textContent.trim() ?? ''
  const font = (weight, size) => (g.font = `${weight} ${size}px system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`)
  let frame = 'starting'
  let shown = null
  let next = null
  let asking = false
  const paint = () => {
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    g.fillStyle = frame ? '#0b0d12' : '#000'
    g.fillRect(0, 0, WIDTH, HEIGHT)
    if (!frame && shown) g.drawImage(shown, 0, 0, WIDTH, HEIGHT)
    if (frame) {
      // Each line as wide as it may be, and all of them in the middle.
      const lines = words[frame].flatMap(({ text, big }) => {
        const [size, weight, colour] = big ? [52, 600, '#f6f7f9'] : [34, 400, '#b9bfca']
        font(weight, size)
        const rows = ['']
        for (const word of text.split(/\s+/)) {
          const longer = `${rows.at(-1)} ${word}`.trim()
          if (rows.at(-1) && g.measureText(longer).width > WIDTH - 160) rows.push(word)
          else rows[rows.length - 1] = longer
        }
        return rows.map((row, i) => ({ row, size, weight, colour, height: size * 1.2 + (!big && !i ? 28 : 0) }))
      })
      let y = (HEIGHT - lines.reduce((sum, l) => sum + l.height, 0)) / 2
      for (const { row, size, weight, colour, height } of lines) {
        y += height
        font(weight, size)
        g.fillStyle = colour
        g.fillText(row, WIDTH / 2, y - size * 0.6, WIDTH - 160)
      }
    } else if (asking && question) {
      font(600, 28)
      const wide = Math.min(WIDTH - 40, g.measureText(question).width + 56)
      g.beginPath()
      g.roundRect((WIDTH - wide) / 2, HEIGHT - 24 - 64, wide, 64, 32)
      g.fillStyle = '#0b0d12'
      g.fill()
      g.lineWidth = 2
      g.strokeStyle = '#ffc24b'
      g.stroke()
      g.fillStyle = '#f6f7f9'
      g.fillText(question, WIDTH / 2, HEIGHT - 24 - 32, wide - 40)
    }
  }
  paint()
  return {
    stop: everyPicture(SLIDES_FPS, paint),
    /** New each time: the kit stops for good what it was given. */
    stream() {
      const stream = picture.captureStream(SLIDES_FPS)
      // Sharp before smooth.
      for (const track of stream.getVideoTracks()) track.contentHint = 'detail'
      return stream
    },
    // --- As public/slides.js asks of its view ---
    async load(url) {
      const image = new Image()
      image.src = url
      await image.decode()
      next?.close()
      next = await createImageBitmap(image)
    },
    swap() {
      shown?.close()
      ;[shown, next, frame] = [next, null, null]
      paint()
    },
    frame(kind) {
      frame = kind
      paint()
    },
    questions(on) {
      asking = on
      paint()
    },
    clear() {
      shown?.close()
      shown = null
      paint()
    },
    diag: () => ({ w: WIDTH, h: HEIGHT, dpr: 1, visibility: document.visibilityState, ua_major: Number(/Chrome\/(\d+)/.exec(navigator.userAgent)?.[1] ?? 0) }),
  }
}

// The share under way: its view, its link, what the kit was last given, and since when it has been off though nobody here stopped it.
let slides = null
// How often it was told to share or to stop: a share that is still on its way then is given up.
let orders = 0
// When to end a share that nobody wants any more, where the first try failed.
let nextStop = 0
function stopSharing(mine) {
  nextStop = performance.now() + AGAIN_MS
  return mine.stopScreenSharing()
}
async function shareNow(mine, its) {
  its.sent = new LocalVideoStream(its.view.stream())
  await mine.startScreenSharing(its.sent)
  // Stopped while Teams was asked: that ended only what there was then.
  if (slides !== its && call === mine && mine.isScreenSharingOn) await stopSharing(mine)
}
function dropSlides(its) {
  if (slides === its) slides = null
  its.link.close()
  its.view.stop()
}
// A share is off for a moment as it starts.
const OFF_MS = 1500
// The longest it waits for Teams to let it share again.
const HELD_MS = 60_000
// Whoever takes over the screen can show a moment later than the bot's own share goes.
const SURE_MS = 4000
/** What the kit says is wrong with the connection or the pictures, by its own names: for the log. */
function signs(mine) {
  const its = mine.feature(Features.UserFacingDiagnostics)
  const found = { ...its?.network?.getLatest(), ...its?.media?.getLatest() }
  return Object.keys(found).filter(name => found[name]?.value === true || found[name]?.value > 1).join(', ')
}
const someoneShares = mine => mine.remoteParticipants.some(p => p.videoStreams?.some(s => s.mediaStreamType === 'ScreenSharing' && s.isAvailable))
/**
 * The share is over once Teams has ended it: someone else shares, or the bot may no longer. Except that Teams also ends it
 * until the bot has agreed to a recording, and then it goes on. Never otherwise by itself: it would push aside whoever has
 * just taken over the screen.
 */
async function keepSharing(mine) {
  const its = slides
  const now = performance.now()
  if (!its && mine.isScreenSharingOn && now >= nextStop) return stopSharing(mine)
  if (!its?.on) return
  const justAsked = now - askedAt < 2 * AGAIN_MS
  if (!justAsked) its.again = false
  if (mine.isScreenSharingOn) return void (its.offSince = its.heldSince = 0)
  if (held(mine)) {
    its.heldSince ||= now
    if (now - its.heldSince < HELD_MS) {
      askedAt = now
      its.offSince = 0
      return
    }
  }
  its.offSince ||= now
  if (now - its.offSince < OFF_MS) return
  const others = someoneShares(mine)
  if (justAsked && !its.again && !others) {
    its.again = true
    its.offSince = 0
    return shareNow(mine, its)
  }
  if (!others && now - its.offSince < SURE_MS) return
  dropSlides(its)
  tell({ type: 'unshared', others, signs: signs(mine) })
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
  if (slides) dropSlides(slides)
}

globalThis.agentVoiceBot = {
  // --- For the service (src/teams/bot.ts) ---

  /** Asks to join. Resolves once the kit has begun; what comes of it is told as it happens. names: whether to tell who is there. */
  async join({ link, token, name, page, names }) {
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
      if (names) follow(mine)
      void watch(mine)
    }
    mine.on('stateChanged', changed)
    mine.on('isMutedChanged', () => (mutedAt = mine.isMuted ? performance.now() : Infinity))
    changed()
  },

  /** Films this window, which the bot page fills, for the bot's camera (show). Chrome wants a person's click for it, which the service stands in for. */
  async film() {
    if (!call || camera) return
    const [picture, g] = newPicture()
    const video = document.createElement('video')
    video.muted = true
    const filming = navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: FPS, width: { max: WIDTH }, height: { max: HEIGHT } },
      audio: false,
      preferCurrentTab: true,
      selfBrowserSurface: 'include',
    })
    const shown = filming.then(stream => ((video.srcObject = stream), video.play())).then(() => true)
    // Now and then Chrome never gives the first picture of a window that stands still. The service then asks again.
    if (!(await Promise.race([shown, wait(FIRST_MS)]))) {
      shown.catch(() => {})
      filming.then(stream => stream.getTracks().forEach(track => track.stop())).catch(() => {})
      throw new Error('Chrome gave no picture of its window')
    }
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
    everyPicture(FPS, paint)
    camera = new LocalVideoStream(picture.captureStream(FPS))
  },

  /** Shares the slides page at this address as the bot's screen. '' once Teams has taken it, or why not. */
  async share(address) {
    const mine = call
    if (!mine || !admitted) return 'it is not in the meeting'
    const order = ++orders
    if (slides) dropSlides(slides)
    // Teams lets nobody share until they have agreed to a recording, which takes it a moment.
    for (let i = 0; i < 50 && call === mine && held(mine); i++) await wait(200)
    const may = mine.feature(Features.Capabilities)?.capabilities?.shareScreen
    if (may && !may.isPresent && ['UserPolicyRestricted', 'RoleRestricted', 'MeetingRestricted', 'NotCapable'].includes(may.reason)) return `the meeting doesn't let it share its screen (${may.reason})`
    const { createSlides } = await import('/slides.js')
    const page = await fetch(address)
    if (!page.ok) return 'the slides page is gone'
    const html = await page.text()
    if (order !== orders || call !== mine) return 'it was stopped'
    const view = slidesView(new DOMParser().parseFromString(html, 'text/html'))
    const link = new URL(address, location.href)
    link.pathname = '/slides-link'
    link.protocol = 'ws:'
    const its = (slides = { view, link: createSlides(link.href, view), on: false, offSince: 0, heldSince: 0, again: false, sent: null })
    try {
      if (mine.isScreenSharingOn) await stopSharing(mine)
      await shareNow(mine, its)
      its.on = true
      return slides === its ? '' : 'it was stopped'
    } catch (err) {
      dropSlides(its)
      return reason(err)
    }
  },

  /** Ends the share, if there is one. */
  async unshare() {
    orders++
    if (slides) dropSlides(slides)
    if (call?.isScreenSharingOn) await stopSharing(call)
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
  /** The assistant's voice, for the meeting to hear. A meeting where it presents to people who only listen isn't a silent one. */
  speak: voice => {
    const its = ctx.createMediaStreamSource(voice)
    its.connect(mouth)
    its.connect(meter)
  },
}
