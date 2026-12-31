// The trial's page: joins the meeting, runs each check when its button is pressed, and writes the report.
import { Features, Guest, LocalVideoStream, reason, wait, wall, type Call, type RemoteParticipant } from './guest.ts'
import { slides, tile } from './pictures.ts'
import { ENDINGS, QUESTIONS, emptyReport, summary, type Answer, type Attempt, type Ending, type Question, type Report } from '../src/report.ts'
import { CHIRP_S, FOUND, RATE, chirp, decibels, find, loudness, quietFrom } from '../src/signal.ts'

const $ = <T extends HTMLElement = HTMLButtonElement>(id: string) => document.getElementById(id) as T
const key = new URLSearchParams(location.search).get('k') ?? ''
const ask = async (path: string, body?: unknown) => {
  const got = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers: { 'x-trial': key, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  if (!got.ok) throw new Error((await got.text()).slice(0, 300) || `HTTP ${got.status}`)
  return got
}

interface Config { name: string; secondName: string; kit: string; headless: boolean; system: string; link: string; voice: boolean; report: Report }
const config = (await (await ask('/config')).json()) as Config
// A page that is loaded again goes on with the report it had.
const report: Report = { ...emptyReport(config.kit), ...config.report, headless: config.headless, system: config.system, browser: /Chrome\/[\d.]+/.exec(navigator.userAgent)?.[0] ?? '' }

let doing = 'Waiting'
let joined = 0
let attempt: Attempt | undefined
let second: Guest | undefined
let secondIn = false
let share: { pictures: ReturnType<typeof slides>; stream: LocalVideoStream } | undefined

let saving: ReturnType<typeof setTimeout> | undefined
// A page that was only opened leaves no empty report behind.
const save = async () => {
  if (report.attempts.length || report.notes.length || Object.keys(report.answers).length) await ask('/report', report).catch(() => {})
}
function render() {
  $<HTMLPreElement>('report').textContent = summary(report, FOUND)
  clearTimeout(saving)
  saving = setTimeout(save, 500)
}
const note = (text: string) => {
  report.notes.push({ at: joined ? (wall() - joined) / 1000 : 0, text })
  render()
}
const say = (text: string) => ($('message').textContent = text)
const show = (state: string) => ($('now').textContent = state)

const first = new Guest({
  state(state) {
    attempt?.states.push({ state, at: Math.round(wall() - Date.parse(attempt.started)) })
    show(({ Connecting: 'Connecting', InLobby: 'Waiting at the door: let it in from Teams', Connected: 'In the meeting', Disconnecting: 'Leaving' } as Record<string, string>)[state] ?? state)
    if (state === 'Connected' && attempt && !attempt.admitted) {
      attempt.admitted = true
      attempt.waited = Math.round(wall() - Date.parse(attempt.started))
      joined = wall()
      void inside(first.call!)
    }
    buttons()
    render()
  },
  ended(end) {
    if (attempt) {
      attempt.end = end
      attempt.waited ??= Math.round(wall() - Date.parse(attempt.started))
    }
    doing = 'Waiting'
    dropShare()
    $('recorded').hidden = true
    show('Out of the meeting')
    if (attempt && !attempt.admitted) say(`It never got in. Teams gave ${end.code}/${end.subCode}${end.categories.length ? `, ${end.categories.join(', ')}` : ''}. Say below what happened.`)
    $('really').hidden = false
    for (const b of $('endings').querySelectorAll('button')) b.setAttribute('aria-pressed', 'false')
    buttons()
    render()
    void second?.leave().catch(() => {})
  },
  note,
})
const camera = tile(config.name, () => doing)
$('pictures').append(camera.at)

function buttons() {
  const state = first.call?.state
  $('join').disabled = Boolean(first.call)
  $('leave').disabled = !first.call && !second?.call
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-in]')) b.disabled = state !== 'Connected'
  $('second').disabled ||= Boolean(second?.call)
  $('measure').disabled = state !== 'Connected' || !secondIn
  $('share').disabled ||= Boolean(share)
  $('next').disabled = $('unshare').disabled = !share
}

async function join(link: string) {
  if (first.call) return
  $('really').hidden = true
  say('')
  attempt = { started: new Date().toISOString(), states: [], admitted: false }
  report.attempts.push(attempt)
  $('join').disabled = true
  try {
    const { token } = await (await ask('/token', { who: 'first' })).json()
    await first.join(link, token, config.name, camera.stream)
  } catch (error) {
    note(`it could not ask to join: ${reason(error)}`)
    say(`It could not ask to join: ${reason(error)}`)
    if (!attempt.states.length) report.attempts.pop()
  }
  buttons()
  render()
}

/** Once in the call: the sound, the people, and what Teams says about recording, muting and quality. */
async function inside(call: Call) {
  watchPeople(call)
  look()
  call.on('isMutedChanged', () => note(call.isMuted ? 'its sound was muted' : 'its sound was unmuted'))
  call.on('mutedByOthers', () => note('someone in the meeting muted it'))
  const troubles = call.feature(Features.UserFacingDiagnostics)
  troubles.media.on('diagnosticChanged', d => note(`Microsoft's kit: ${d.diagnostic} is ${d.value}`))
  troubles.network.on('diagnosticChanged', d => note(`Microsoft's kit: ${d.diagnostic} is ${d.value}`))
  call.feature(Features.MediaStats).createCollector({ aggregationInterval: 5, dataPointsPerAggregation: 1 }).on('summaryReported', ({ video, screenShare }) => {
    const last = (v?: { raw: number[] }) => v?.raw.at(-1) ?? 0
    const read = (sent: typeof video.send) => sent.map(s => ({ width: last(s.frameWidthSent), height: last(s.frameHeightSent), fps: last(s.frameRateSent) })).filter(s => s.width).sort((a, b) => b.width - a.width)[0]
    report.camera = read(video.send) ?? report.camera
    report.screen = read(screenShare.send) ?? report.screen
    render()
  })
  try {
    await first.listen()
    if (report.sound !== 'yes') report.sound = 'silent so far'
    say('Its sound works both ways, as far as the page can tell. Ask someone to speak: the bar moves.')
  } catch (error) {
    if (first.call === call) report.sound = `none: ${reason(error)}`
    say(`The meeting's sound does not reach it: ${reason(error)}`)
  }
  render()
}

const people = new Map<string, { spoke: boolean; off: number }>()
let measuring = false
function watchPeople(call: Call) {
  const add = (who: RemoteParticipant) => {
    const id = JSON.stringify(who.identifier)
    if ('communicationUserId' in who.identifier && who.identifier.communicationUserId === secondId) return
    const known = people.get(id) ?? { spoke: false, off: 0 }
    if (!people.has(id)) people.set(id, known)
    const label = `Person ${[...people.keys()].indexOf(id) + 1}`
    report.people = Math.max(report.people, people.size)
    note(`${label} is in the meeting${who.displayName ? '' : ', with no name given'}`)
    who.on('isSpeakingChanged', async () => {
      const now = wall()
      if (!who.isSpeaking) return void (known.off = now)
      known.spoke = true
      report.speakers = Math.max(report.speakers, [...people.values()].filter(p => p.spoke).length)
      // Only a mark that starts someone's turn says how late marks are: not one that flickers, or comes as others talk.
      const clear = now - known.off > 1000 && !measuring && !call.remoteParticipants.some(p => p !== who && p.isSpeaking)
      const began = clear ? onset(await first.between(now - 3000, now)) : null
      if (began !== null && 3000 - began < 1500) report.marks.push(Math.round(3000 - began))
      render()
    })
  }
  call.remoteParticipants.forEach(add)
  call.on('remoteParticipantsUpdated', ({ added, removed }) => {
    added.forEach(add)
    for (const who of removed) {
      const n = [...people.keys()].indexOf(JSON.stringify(who.identifier))
      if (n >= 0) note(`Person ${n + 1} left`)
    }
  })
}

/** When the sound that is on now began (ms into the piece), or null when it was on from the start, or is not on. */
function onset(heard: Float32Array): number | null {
  const step = RATE / 50
  let quiet = 0
  for (let i = heard.length - step; i >= 0; i -= step) {
    if (loudness(heard.subarray(i, i + step)) > 0.01) quiet = 0
    else if (++quiet === 15) {
      const at = ((i + 15 * step) * 1000) / RATE
      return at < 2990 ? at : null
    }
  }
  return null
}

// Teams recording, who still has to agree to it, and who is muted: looked at every second, for both guests.
const recorded = new Set<string>()
const all = async (what: (guest: Guest) => Promise<void>) => {
  const failed = (await Promise.allSettled([first, second].map(async guest => guest && what(guest)))).find(r => r.status === 'rejected')
  if (failed) throw failed.reason
}
function look() {
  const [one, two] = [first.recorded(), second?.recorded()]
  const asked = one.asked || Boolean(two?.asked)
  const before = report.recording
  for (const what of one.on) recorded.add(what)
  if (asked) recorded.add('Teams asked it to agree')
  if (recorded.size) report.recording = [...recorded].join(', ')
  if (report.recording !== before) render()
  $('recorded').hidden = !one.on.length
  $('agree').hidden = !asked
  $('consent').textContent = asked ? 'A test guest may not send sound or pictures until you agree for it.' : ''
  $('unmute').hidden = asked || ![first, second].some(guest => guest?.call?.state === 'Connected' && guest.call.isMuted)
}
setInterval(look, 1000)
$('agree').onclick = () => void run('Agreeing', async () => {
  await all(guest => guest.agree())
  if (!first.call?.isScreenSharingOn) dropShare()
  look()
})
$('unmute').onclick = () => void run('Unmuting', async () => {
  await all(guest => guest.unmute())
  look()
})

setInterval(async () => {
  if (first.call?.state !== 'Connected') return void ($<HTMLMeterElement>('level').value = 0)
  const now = wall()
  const level = loudness(await first.between(now - 400, now - 100))
  $<HTMLMeterElement>('level').value = level
  if (level > 0.005 && report.sound === 'silent so far') {
    report.sound = 'yes'
    render()
  }
}, 250)

/** Runs one check, with its name on the camera, one at a time. */
let busy = false
async function run(what: string, check: () => Promise<unknown>) {
  if (busy) return void say(`Not now: ${doing.toLowerCase()}. Press it again after that.`)
  busy = true
  doing = what
  say(`${what}...`)
  try {
    await check()
    say(`${what}: done`)
  } catch (error) {
    note(`${what.toLowerCase()} failed: ${reason(error)}`)
    say(`${what} failed: ${reason(error)}`)
  }
  doing = 'Listening'
  busy = false
  buttons()
  render()
}

const hello = () => run('Introducing itself', async () => {
  first.fit()
  if (!config.voice) throw new Error('this computer has no voice program (say on a Mac, espeak-ng on Linux)')
  const sound = await first.ctx.decodeAudioData(await (await ask('/voice')).arrayBuffer())
  await (await first.say(sound)).done
})

const repeat = () => run('Listening for 5 seconds', async () => {
  first.fit()
  const from = wall()
  await wait(5000)
  const heard = await first.between(from, from + 5000)
  if (loudness(heard) < 0.001) throw new Error('nobody was heard')
  doing = 'Repeating what it heard'
  await (await first.say(first.sound(heard, RATE))).done
})

let secondId = ''
const letSecond = () => run('Letting in the second test guest', async () => {
  const { token, userId } = await (await ask('/token', { who: 'second' })).json()
  secondId = userId
  const frame = $<HTMLIFrameElement>('other')
  if (!second) {
    if (!frame.src) {
      frame.src = `/listener?k=${encodeURIComponent(key)}`
      await new Promise(done => (frame.onload = done))
    }
    second = frame.contentWindow!.second!({
      state: state => void (state === 'InLobby' && say('The second test guest is waiting at the door: let it in from Teams')),
      ended: end => {
        secondIn = false
        if (first.call) note(`the second guest is out of the meeting: Teams gave ${end.code}/${end.subCode}`)
        buttons()
      },
      note: text => note(`second guest: ${text}`),
    })
  }
  // It is never in the meeting without the first one.
  const alone = async () => {
    if (first.call?.state === 'Connected') return
    await second!.leave()
    throw new Error('the first guest is no longer in the meeting')
  }
  await alone()
  await second.join(meeting, token, config.secondName)
  buttons()
  while (second.call && second.call.state !== 'Connected') {
    await alone()
    await wait(200)
  }
  await alone()
  if (!second.call) throw new Error('it was not let in')
  await second.listen()
  secondIn = true
})

const sweep = chirp(RATE)
async function hop(from: Guest, to: Guest) {
  const { start } = await from.say(from.sound(chirp(48000), 48000))
  await wait(start + 2600 + CHIRP_S * 1000 - wall())
  const hear = async (guest: Guest) => {
    const heard = await guest.between(start - 100, start + 2500)
    const { at, match } = find(heard, sweep)!
    return { match, level: decibels(loudness(heard.subarray(at, at + sweep.length))), all: decibels(loudness(heard)), after: Math.round((at * 1000) / RATE - 100) }
  }
  const other = await hear(to)
  const { match, level, after } = await hear(from)
  return { delay: other.match >= FOUND ? other.after : null, other, own: { match, level, after } }
}
async function cutOff(from: Guest, to: Guest) {
  const one = chirp(48000)
  const long = new Float32Array(one.length * 12)
  for (let i = 0; i < 12; i++) long.set(one, i * one.length)
  const { start } = await from.say(from.sound(long, 48000))
  await wait(start + 1500 - wall())
  const stopped = from.hush()
  await wait(2700)
  const quiet = quietFrom(await to.between(stopped - 500, stopped + 2500), RATE / 2)
  return quiet === null ? null : Math.round((quiet * 1000) / RATE - 500)
}
const measure = () => run('Measuring the delay', async () => {
  // A try counts only while both guests are there and can be heard: else it would say that Teams lost the sound.
  const both = async <T>(attempt: () => Promise<T>) => {
    const fit = () => (first.fit(), second!.fit('The second guest'))
    fit()
    const got = await attempt()
    fit()
    return got
  }
  measuring = true
  try {
    const missed = (way: 'out' | 'in', { delay, other }: Awaited<ReturnType<typeof hop>>) => {
      if (delay === null) report.missed.push({ way, match: other.match, level: other.all })
    }
    for (let i = 0; i < 8; i++) {
      const out = await both(() => hop(first, second!))
      report.out.push(out.delay)
      report.own.push(out.own)
      missed('out', out)
      const back = await both(() => hop(second!, first))
      report.in.push(back.delay)
      missed('in', back)
      render()
    }
    for (let i = 0; i < 3; i++) report.tail.push(await both(() => cutOff(first, second!)))
  } finally {
    measuring = false
  }
})

const startShare = () => run('Sharing a slide', async () => {
  const may = first.call!.feature(Features.Capabilities).capabilities.shareScreen
  if (may && !may.isPresent) note(`Teams says it may not share: ${may.reason}`)
  const pictures = slides()
  try {
    const stream = new LocalVideoStream(pictures.stream)
    await first.call!.startScreenSharing(stream)
    share = { pictures, stream }
    $('pictures').append(pictures.at)
    report.share = 'shared'
  } catch (error) {
    pictures.stop()
    report.share = `refused: ${reason(error)}`
    throw error
  }
})
function dropShare() {
  share?.pictures.stop()
  share?.pictures.at.remove()
  share = undefined
}
const stopShare = () => run('Stopping the slide', async () => {
  await first.call?.stopScreenSharing()
  dropShare()
})

const chat = (what: 'write' | 'read') => run(what === 'write' ? 'Writing in the chat' : 'Reading the chat', async () => {
  const threadId = first.call?.info.threadId
  report.chat ??= {}
  if (!threadId) {
    report.chat[what] = 'Teams gave it no chat'
    throw new Error('Teams gave it no chat')
  }
  try {
    report.chat[what] = (await (await ask('/chat', { what, threadId })).json()).result
  } catch (error) {
    report.chat[what] = `failed: ${reason(error)}`
    throw error
  }
  note(`chat, ${what}: ${report.chat[what]}`)
})

let meeting = config.link
$('join').onclick = () => {
  meeting = $<HTMLInputElement>('link').value.trim()
  if (!/^https:\/\/([\w-]+\.)*teams\.(microsoft\.com|microsoft\.us|cloud\.microsoft)\//.test(meeting)) return void say('That is not a link to a Teams work or school meeting.')
  void join(meeting)
}
$('leave').onclick = () => void all(guest => guest.leave()).catch(error => say(reason(error)))
$('hello').onclick = hello
$('repeat').onclick = repeat
$('second').onclick = letSecond
$('measure').onclick = measure
$('share').onclick = startShare
$('next').onclick = () => share?.pictures.next()
$('unshare').onclick = stopShare
$('write').onclick = () => void chat('write')
$('read').onclick = () => void chat('read')
$('copy').onclick = () => void navigator.clipboard.writeText(summary(report, FOUND)).then(() => say('Copied'), () => say('Select the report below and copy it'))

const pick = (box: HTMLElement, options: [string, string][], picked: (value: string) => void) => {
  for (const [value, label] of options) {
    const b = document.createElement('button')
    b.textContent = label
    b.setAttribute('aria-pressed', 'false')
    b.onclick = () => {
      for (const other of box.querySelectorAll('button')) other.setAttribute('aria-pressed', String(other === b))
      picked(value)
      render()
    }
    box.append(b)
  }
}
for (const [question, text] of Object.entries(QUESTIONS)) {
  const row = document.createElement('p')
  row.append(`${text} `)
  pick(row, [['yes', 'Yes'], ['no', 'No']], value => (report.answers[question as Question] = value as Answer))
  $('questions').append(row)
}
pick($('endings'), Object.entries(ENDINGS), value => attempt && (attempt.really = value as Ending))

// When the program behind the page stops, both guests leave.
const bye = async () => {
  await Promise.allSettled([first.leave(), second?.leave()])
  await save()
}
const link = new EventSource(`/events?k=${encodeURIComponent(key)}`)
link.addEventListener('bye', () => void bye().then(() => ask('/done', {}).catch(() => {})))
link.onerror = () => void bye()
addEventListener('pagehide', () => void bye())

buttons()
render()

// Without a window there are no buttons: it does everything by itself, and stops.
if (config.headless) {
  await join(meeting)
  while (first.call && first.call.state !== 'Connected') await wait(200)
  if (first.call) {
    await wait(2000)
    if (config.voice) await hello()
    if (first.call) await letSecond()
    if (secondIn) await measure()
    await startShare()
    await wait(12_000)
    await chat('write')
    if (first.call && attempt) attempt.really = 'left'
    await bye()
    await wait(1000)
  }
  await save()
  await ask('/done', {}).catch(() => {})
}
