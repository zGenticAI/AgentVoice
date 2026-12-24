// Meetings in Spanish, French, German, Portuguese and Italian (MEETING_LANGUAGE): who a line is for, leaving and
// "never mind" in each, what the assistant says and posts, and what Deepgram, ElevenLabs, Claude and the owner's session
// are asked for. English, the default, stays as it was.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { type Attention, GRAMMAR_WORDS, localRules, makeAttention } from '../src/brain/attention.ts'
import { localWords } from '../src/brain/attention-local.ts'
import { systemPrompt } from '../src/brain/brain.ts'
import { LEAVE_AND_CANCEL_WORDS, makeNameRules } from '../src/brain/text.ts'
import { slidesInLanguage } from '../src/config.ts'
import { consentLines, fixedLines, joinChatMessage } from '../src/consent.ts'
import { ALEX_PROFILE, COMMON_FIRST_NAMES, fold } from '../src/identity.ts'
import { LANGUAGE_PACKS, type LanguagePack, PAGE_PHRASES, meetingLanguage } from '../src/languages.ts'
import { minutesSystem } from '../src/minutes.ts'
import { DEFAULT_AGENT_PAGE, translatePage } from '../src/pages.ts'
import { fluxUrl } from '../src/pipeline/deepgram.ts'
import { synthesize } from '../src/pipeline/tts.ts'
import { ROOT } from '../src/env.ts'

const PACKS = Object.values(LANGUAGE_PACKS)
const SAM = { name: 'Alex', owner: 'Sam', ownerFull: 'Sam Rivera', company: 'Acme' }

const LINES: Record<LanguagePack['code'], Partial<Record<Attention, string[]>>> = {
  es: {
    asked: [
      'Alex, ¿cuál es el presupuesto?', 'alex cuál es el presupuesto', 'Oye Alex, ¿puedes resumir la reunión?', 'Alex, resume lo que hemos dicho.', '¿Qué opinas, Alex?', '¿Y tú, Alex, qué piensas?',
      'Alex. ¿Cuándo es el lanzamiento?', 'Gracias, Alex, ¿y cuánto cuesta?', 'Hola Alex, ¿nos puedes decir la fecha?', 'Alex, por favor, dinos el plan.', 'Alex, sobre el presupuesto, ¿cuánto queda?', 'Alex, una pregunta: ¿quién lo aprobó?', 'Dinos la fecha, Alex.',
      "Alex, what's the timeline?", 'Alex, can you summarise that',
    ],
    called: ['¿Alex?', 'Oye, Alex.', 'Alex, una pregunta.', 'Alex, tengo una pregunta.', 'Eh, Alex...'],
    nothing_asked: ['Gracias, Alex.', 'Hola, Alex.', 'Muy bien, Alex.', 'Alex, gracias.', 'Alex, espera un momento.', 'Gracias, Alex. ¿Qué sigue en la agenda?', 'Alex, sobre el presupuesto.', 'Alex, muchas gracias.'],
    mentioned: ['Ayer le pregunté a Alex.', 'Alex dijo que el presupuesto está aprobado.', 'Alex explica el plan mañana.', 'Y Alex explica el plan.', '¿Qué dijo Alex?', 'Con María, Alex y Omar somos cuatro.', '¿Alex va a venir?'],
    no_name: ['¿Cuál es el presupuesto?', 'Alejandra, ¿puedes venir?'],
  },
  fr: {
    asked: [
      'Alex, quel est le budget ?', 'alex quel est le budget', 'Dis Alex, peux-tu résumer la réunion ?', "Alex, est-ce que c'est validé ?", "Qu'est-ce que tu en penses, Alex ?", 'Alex. Quand est le lancement ?', 'Merci Alex, et combien ça coûte ?', "Alex, s'il te plaît, dis-nous la date.",
      'Alex, résume ce qui a été dit.', 'Alex explique-nous le plan.', 'Bonjour Alex, pouvez-vous nous donner la date ?', "Alex, what's the timeline?",
    ],
    called: ['Alex ?', 'Hé, Alex.', "Alex, j'ai une question.", 'Alex, petite question.'],
    nothing_asked: ['Merci, Alex.', 'Bonjour Alex.', 'Alex, merci beaucoup.', 'Alex, attends une seconde.', 'Merci Alex. On passe à quoi ?', 'Alex, pour le budget.'],
    mentioned: ["J'ai demandé à Alex hier.", 'Alex a dit que le budget est validé.', "C'est l'idée d'Alex.", 'Alex explique le plan demain.', "Qu'est-ce qu'Alex a dit ?", 'Avec Priya, Alex et Omar.'],
    no_name: ['Quel est le budget ?', 'Alexandra, tu viens ?'],
  },
  de: {
    asked: [
      'Alex, was ist das Budget?', 'alex wie hoch ist das budget', 'Hey Alex, kannst du das Meeting zusammenfassen?', 'Alex, fass das bitte zusammen.', 'Was meinst du, Alex?', 'Alex. Wann ist der Start?', 'Danke Alex, und wie viel kostet das?', 'Hallo Alex, können Sie uns das Datum nennen?', 'Alex, bitte sag uns den Termin.', 'Alex, zum Budget, wie viel ist noch da?',
      "Alex, what's the timeline?",
    ],
    called: ['Alex?', 'Du, Alex.', 'Alex, ich habe eine Frage.', 'Alex, kurze Frage.'],
    nothing_asked: ['Danke, Alex.', 'Hallo Alex.', 'Alex, vielen Dank.', 'Alex, warte mal kurz.', 'Danke, Alex. Was kommt als Nächstes?', 'Alex, zum Budget.'],
    mentioned: ['Ich habe Alex gestern gefragt.', 'Alex hat gesagt, dass das Budget steht.', 'Das ist die Idee von Alex.', "Alex' Vorschlag war gut.", 'Was hat Alex gesagt?', 'Mit Priya, Alex und Omar sind wir vier.'],
    no_name: ['Was ist das Budget?', 'Alexandra, kommst du?'],
  },
  pt: {
    asked: [
      'Alex, qual é o orçamento?', 'alex qual é o orçamento', 'Olha Alex, você pode resumir a reunião?', 'Alex, resume o que foi dito.', 'O que você acha, Alex?', 'Alex. Quando é o lançamento?', 'Obrigado Alex, e quanto custa?', 'Oi Alex, você pode nos dizer a data?', 'Alex, por favor, nos diga o plano.', 'Alex, pode nos dizer a data?',
      "Alex, what's the timeline?",
    ],
    called: ['Alex?', 'Ei, Alex.', 'Alex, tenho uma pergunta.', 'Alex, uma dúvida.'],
    nothing_asked: ['Obrigado, Alex.', 'Olá, Alex.', 'Alex, muito obrigada.', 'Alex, espera um momento.', 'Obrigado, Alex. O que vem agora?', 'Alex, sobre o orçamento.'],
    mentioned: ['Perguntei ao Alex ontem.', 'Alex disse que o orçamento está aprovado.', 'Alex pode vir amanhã.', 'E Alex explica o plano.', 'O que o Alex disse?', 'Com Priya, Alex e Omar somos quatro.'],
    no_name: ['Qual é o orçamento?', 'Alexandra, você vem?'],
  },
  it: {
    asked: [
      'Alex, qual è il budget?', 'alex qual è il budget', 'Senti Alex, puoi riassumere la riunione?', 'Alex, riassumi quello che si è detto.', 'Cosa ne pensi, Alex?', "Alex. Quando è il lancio?", 'Grazie Alex, e quanto costa?', 'Ciao Alex, puoi dirci la data?', 'Alex, per favore, dicci il piano.', "Alex, può dirci la data?",
      "Alex, what's the timeline?",
    ],
    called: ['Alex?', 'Ehi, Alex.', 'Alex, ho una domanda.', 'Alex, una domanda veloce.'],
    nothing_asked: ['Grazie, Alex.', 'Ciao Alex.', 'Alex, grazie mille.', 'Alex, aspetta un attimo.', 'Grazie, Alex. Cosa viene dopo?', 'Alex, sul budget.'],
    mentioned: ['Ho chiesto ad Alex ieri.', 'Alex ha detto che il budget è approvato.', 'Alex spiega il piano domani.', 'E Alex spiega il piano.', 'Cosa ha detto Alex?', 'Con Priya, Alex e Omar siamo in quattro.'],
    no_name: ['Qual è il budget?', 'Alessandra, vieni?'],
  },
}

const LEAVE: Record<LanguagePack['code'], { yes: string[]; no: string[]; reply: string[]; noReply: string[]; cancel: string[]; noCancel: string[] }> = {
  es: {
    yes: ['Alex, sal de la reunión.', 'alex sal de la reunión', 'Alex, por favor, vete.', 'Alex, ¿puedes salir de la llamada, por favor?', 'Gracias, Alex. Ya puedes irte.', 'No estoy cómodo con esto, Alex, sal de la reunión.', 'Alex, abandona la reunión ahora.', 'Alex, please leave.'],
    no: ['Ayer pregunté a Alex. Sal de la reunión.', 'No quiero que Alex salga de la reunión.', 'Alex, no salgas de la reunión.', 'Alex, ¿cuándo sales de la reunión?', 'Alex, sal de la reunión cuando termine María.', 'Alex, deja la reunión para mañana.', '¿Puede Alex salir de la reunión?', 'María, sal de la reunión.', 'Alex, puedes ir a la página dos.', 'Alex deja la reunión.', 'Alex puede irse.'],
    reply: ['Por favor, sal.', 'Sal de la reunión.'], noReply: ['Tengo que salir de la reunión.', 'Vete.'],
    cancel: ['Alex, olvídalo.', 'Alex, no, para.', 'Déjalo, Alex.', 'Alex, basta, por favor.'], noCancel: ['Alex, para la grabación.', 'Alex, olvídalo, ¿cuál es la fecha?', 'Déjalo así.', 'Alex, ¿para cuándo es?'],
  },
  fr: {
    yes: ['Alex, quitte la réunion.', 'alex quittez la réunion', "Alex, s'il te plaît, quitte la réunion.", 'Alex, pars maintenant.', "Alex, peux-tu quitter l'appel, s'il te plaît ?", 'Merci, Alex. Tu peux partir.', 'Alex, quittez la réunion.', 'Alex, please leave the meeting.'],
    no: ["Je ne veux pas qu'Alex quitte la réunion.", 'Alex, ne quitte pas la réunion.', 'Quand est-ce que Alex quitte la réunion ?', 'Alex, quitte la réunion quand Priya arrive.', 'Alex, peux-tu partir du budget ?', 'Omar, quitte la réunion.', 'Alex quitte la réunion.', 'Alex quitte la réunion maintenant.'],
    reply: ["S'il te plaît, pars.", 'Quitte la réunion.'], noReply: ['Je dois quitter la réunion.', 'Pars.'],
    cancel: ['Alex, laisse tomber.', 'Alex, arrête.', 'Alex, non, oublie.', 'Laisse tomber, Alex.'], noCancel: ["Alex, arrête l'enregistrement.", 'Alex, oublie, quelle est la date ?', 'Laisse tomber.'],
  },
  de: {
    yes: ['Alex, bitte verlass das Meeting.', 'alex verlass bitte das meeting', 'Alex, geh bitte.', 'Alex, kannst du bitte das Meeting verlassen?', 'Danke, Alex. Du kannst jetzt gehen.', 'Alex, verlassen Sie bitte die Besprechung.', 'Alex, please leave.'],
    no: ['Ich will nicht, dass Alex das Meeting verlässt.', 'Alex, verlass das Meeting nicht.', 'Alex, wann verlässt du das Meeting?', 'Kann Alex das Meeting verlassen?', 'Alex, geh bitte zur nächsten Folie.', 'Omar, verlass bitte das Meeting.', 'Alex, kannst du auf das Budget eingehen?'],
    reply: ['Bitte geh.', 'Verlass das Meeting.'], noReply: ['Ich muss das Meeting verlassen.', 'Geh.'],
    cancel: ['Alex, vergiss es.', 'Alex, stopp.', 'Alex, nein, schon gut.', 'Vergiss es, Alex.'], noCancel: ['Alex, stopp die Aufnahme.', 'Alex, vergiss es, wann ist der Termin?', 'Schon gut.'],
  },
  pt: {
    yes: ['Alex, saia da reunião.', 'alex saia da reunião', 'Alex, sai da reunião.', 'Alex, não, saia da reunião.', 'Alex, por favor, saia.', 'Alex, você pode sair da chamada, por favor?', 'Obrigado, Alex. Pode sair.', 'Alex, please leave.'],
    no: ['Não quero que o Alex saia da reunião.', 'Alex, não saia da reunião.', 'Alex, quando você sai da reunião?', 'Alex, saia da reunião quando a Priya chegar.', 'O Alex pode sair da reunião?', 'Omar, saia da reunião.', 'Alex, deixa a reunião para amanhã.', 'Alex sai da reunião.', 'Alex pode sair da reunião.'],
    reply: ['Por favor, saia.', 'Saia da reunião.'], noReply: ['Tenho que sair da reunião.', 'Saia.'],
    cancel: ['Alex, esquece.', 'Alex, deixa pra lá.', 'Alex, não, para.', 'Esquece, Alex.'], noCancel: ['Alex, para a gravação.', 'Alex, esquece, qual é a data?', 'Esquece.'],
  },
  it: {
    yes: ['Alex, esci dalla riunione.', 'alex esci dalla riunione', 'Alex, per favore, esci.', 'Alex, puoi uscire dalla chiamata, per favore?', 'Grazie, Alex. Puoi andare.', 'Alex, lascia la riunione.', 'Alex, please leave.'],
    no: ['Non voglio che Alex esca dalla riunione.', 'Alex, non uscire dalla riunione.', 'Alex, quando esci dalla riunione?', 'Alex, esci dalla riunione quando arriva Priya.', 'Omar, esci dalla riunione.', 'Alex, puoi andare avanti?', 'Alex lascia la riunione.', 'Alex può uscire.'],
    reply: ['Per favore, esci.', 'Esci dalla riunione.'], noReply: ['Devo uscire dalla riunione.', 'Esci.'],
    cancel: ['Alex, lascia stare.', 'Alex, basta.', 'Alex, no, fermati.', 'Lascia stare, Alex.'], noCancel: ['Alex, ferma la registrazione.', 'Alex, lascia stare, qual è la data?', 'Lascia stare.'],
  },
}

for (const pack of PACKS) {
  test(`${pack.english}: who a line is for`, () => {
    const { attention } = makeAttention(ALEX_PROFILE, pack)
    const wrong = Object.entries(LINES[pack.code]).flatMap(([want, lines]) => lines.map(l => [l, attention(l), want]).filter(([, got]) => got !== want))
    assert.deepEqual(wrong, [])
  })

  test(`${pack.english}: leaving and "never mind", which need its name and nothing else said`, () => {
    const rules = { ...makeNameRules(ALEX_PROFILE, pack), isLeaveReply: localRules(ALEX_PROFILE, pack)!.isLeaveReply }
    const t = LEAVE[pack.code]
    const wrong = [
      ...t.yes.filter(l => !rules.isLeaveRequest(l)).map(l => `leave: ${l}`), ...t.no.filter(l => rules.isLeaveRequest(l)).map(l => `not leave: ${l}`),
      ...t.reply.filter(l => !rules.isLeaveReply(l)).map(l => `reply: ${l}`), ...t.noReply.filter(l => rules.isLeaveReply(l)).map(l => `not reply: ${l}`),
      ...t.cancel.filter(l => !rules.isCancelRequest(l)).map(l => `cancel: ${l}`), ...t.noCancel.filter(l => rules.isCancelRequest(l)).map(l => `not cancel: ${l}`),
    ]
    assert.deepEqual(wrong, [])
    // What it says and posts is never a request to it, and what it teaches always is.
    for (const line of [...fixedLines(pack.lines(SAM))]) assert.equal(rules.isLeaveRequest(line), false, line)
    for (const line of [pack.leavePhrase('Alex'), pack.leavePhrase('Alex').replace(',', ''), pack.leavePhrase('alex').toLowerCase().replace(',', '')]) assert.equal(rules.isLeaveRequest(line), true, line)
  })

  test(`${pack.english}: the consent line and the notice say what the English ones do`, () => {
    const lines = pack.lines(SAM)
    const english = consentLines(SAM)
    assert.deepEqual(Object.keys(lines).sort(), Object.keys(english).sort())
    assert.equal(lines.checking.length, 3)
    for (const line of fixedLines(lines)) {
      assert.ok(line.trim() && !/undefined|NAME|MEETING/.test(line), line)
      assert.ok(!fixedLines(english).includes(line), `still in English: ${line}`)
    }
    const ai = pack.code === 'de' ? /KI-Assistent/ : /\bIA\b/
    assert.match(lines.join, ai)
    assert.match(lines.join, /transcri|transcrev|transkri|trascri/i)
    assert.ok(lines.join.includes('Sam') && lines.join.includes(`"${pack.leavePhrase('Alex')}"`))
    for (const names of [false, true]) for (const chat of [false, true]) {
      const notice = joinChatMessage(SAM, 30, { names, chat }, pack)
      const [own, inEnglish] = notice.split('\n\n')
      assert.match(own, ai)
      assert.match(own, /30/)
      assert.ok(own.includes(`"${pack.leavePhrase('Alex')}"`) && !/,,| {2}| ,/.test(own), own)
      assert.equal(inEnglish, joinChatMessage(SAM, 30, { names, chat }, null))
      assert.ok(notice.length < 3900)
    }
    assert.notEqual(pack.notice(SAM, 30, { names: true }), pack.notice(SAM, 30, {}))
    assert.notEqual(pack.notice(SAM, 30, { chat: true }), pack.notice(SAM, 30, {}))
  })
}

test('what people say to show they listen does not stop it, in any of them; its name and real words do', () => {
  const quiet = { es: 'sí, claro, de acuerdo', fr: "oui, d'accord, je vois", de: 'ja, genau, alles klar', pt: 'sim, claro, entendi', it: 'sì, certo, ho capito' }
  const loud = { es: 'no, espera, eso no es así', fr: 'non, attendez, ce est faux', de: 'nein, warte, das ist falsch', pt: 'não, espera, isso está errado', it: 'no, aspetta, è sbagliato' }
  for (const pack of PACKS) {
    const rules = makeAttention(ALEX_PROFILE, pack)
    assert.equal(rules.wordsThatCount(quiet[pack.code]), 0, pack.code)
    assert.ok(rules.wordsThatCount(loud[pack.code]) >= 3, pack.code)
    assert.equal(rules.wordsThatCount('Alex'), 1)
    assert.equal(rules.wordsThatCount('yeah, uh-huh'), 0)
    assert.equal(rules.followOn(quiet[pack.code]), 'nothing')
  }
  const es = makeAttention(ALEX_PROFILE, LANGUAGE_PACKS.es)
  assert.equal(es.followOn('para el proyecto piloto, quiero decir'), 'nothing')
  assert.equal(es.followOn('el del proyecto piloto, quiero decir'), 'more')
  assert.equal(es.goesOn('Alex, sobre el presupuesto.', '¿cuánto queda?'), true)
  assert.equal(es.goesOn('Hola, Alex.', '¿Qué tal el fin de semana?'), false)
})

test('hostile lines are read at once', () => {
  for (const pack of PACKS) {
    const rules = { ...makeNameRules(ALEX_PROFILE, pack), isLeaveReply: localRules(ALEX_PROFILE, pack)!.isLeaveReply }
    const { attention } = makeAttention(ALEX_PROFILE, pack)
    const words = `${pack.words.please[0]} ${pack.words.fillers[0]} no `
    const start = performance.now()
    for (const line of [`Alex, ${words.repeat(400)}`, 'Alex, '.repeat(400), `${pack.words.tails[0]} `.repeat(1500)]) {
      attention(line)
      rules.isLeaveRequest(line)
      rules.isLeaveReply(line)
      rules.isCancelRequest(line)
    }
    assert.ok(performance.now() - start < 2000, `${pack.code}: ${performance.now() - start} ms`)
  }
})

test('the words are written as the rules compare them, and English ones stay out of the way', () => {
  for (const pack of PACKS) {
    const { leave: _l, leaveSetOff: _s, meeting: _m, ...lists } = pack.words
    for (const word of Object.values(lists).flat()) assert.match(word, /^[\p{Ll}\p{N}]+(?: [\p{Ll}\p{N}]+)*$/u, `${pack.code}: ${word}`)
    for (const word of Object.values(lists).flat()) assert.equal(word, fold(word), `${pack.code}: ${word}`)
    assert.equal(localWords(pack.words).has('alex'), false)
    // A name the rules would take for one of their words is refused: few that people have are.
    const refused = [...localWords(pack.words)].filter(w => COMMON_FIRST_NAMES.has(w) && !GRAMMAR_WORDS.has(w) && !LEAVE_AND_CANCEL_WORDS.has(w))
    assert.deepEqual(refused, { es: ['lee'], fr: ['ben'], de: [], pt: [], it: [] }[pack.code], pack.code)
  }
})

test('MEETING_LANGUAGE is English unless it names one of the others, with a warning for anything else', () => {
  const warned: string[] = []
  assert.deepEqual([undefined, '', 'en', ' ES ', 'de', 'spanish'].map(v => meetingLanguage(v, m => void warned.push(m))), ['en', 'en', 'en', 'es', 'de', 'en'])
  assert.deepEqual(warned, ['[config] MEETING_LANGUAGE=spanish is not one of en, es, fr, de, pt, it, so meetings are taken to be in English'])
  assert.deepEqual(slidesInLanguage(['zoom'], 'en', m => void warned.push(m)), ['zoom'])
  assert.deepEqual(slidesInLanguage(['zoom'], 'fr', m => void warned.push(m)), [])
  assert.match(warned[1], /MEETING_LANGUAGE is fr, and slides are presented in English only/)
})

test('Deepgram listens for the language and English; for English alone it is asked what it always was', () => {
  const es = new URL(fluxUrl({ keyterms: ['Alex'], language: 'es' })).searchParams
  assert.equal(es.get('model'), 'flux-general-multi')
  assert.deepEqual(es.getAll('language_hint'), ['es', 'en'])
  assert.equal(es.get('mip_opt_out'), 'true')
  const en = new URL(fluxUrl({ keyterms: ['Alex'] })).searchParams
  assert.equal(en.get('model'), 'flux-general-en')
  assert.equal(en.has('language_hint'), false, 'the English model refuses one')
})

test('ElevenLabs is told the language, except for English', async t => {
  for (const [key, value] of [['ELEVENLABS_API_KEY', 'k'], ['ELEVENLABS_VOICE_ID', 'v']]) {
    const was = process.env[key]
    process.env[key] = value
    t.after(() => (was === undefined ? delete process.env[key] : (process.env[key] = was)))
  }
  const bodies: Record<string, unknown>[] = []
  const fetch = (async (_url: string, init: RequestInit) => (bodies.push(JSON.parse(init.body as string)), new Response(new Uint8Array(4)))) as unknown as typeof globalThis.fetch
  for (const language of ['de', undefined] as const) for await (const _ of synthesize('Hallo.', undefined, undefined, { fetch, language }));
  assert.equal(bodies[0].language_code, 'de')
  assert.equal('language_code' in bodies[1], false)
})

test('Claude answers and writes the minutes in the language, and teaches its words for leaving', () => {
  const pack = LANGUAGE_PACKS.fr
  assert.match(systemPrompt(SAM, undefined, { pack }), /Always answer in French, whatever language/)
  assert.match(systemPrompt(SAM, undefined, { pack }), /tell them to say "Alex, quittez la réunion"/)
  assert.match(minutesSystem(SAM, { pack }), /all of it in French, the headings and "None recorded\." too:/)
  assert.doesNotMatch(systemPrompt(SAM) + minutesSystem(SAM), /French|Always answer in/)
})

test("the camera's words are translated, every one of them, and still say it is an AI", () => {
  const html = fs.readFileSync(DEFAULT_AGENT_PAGE, 'utf8')
  for (const phrase of PAGE_PHRASES) assert.ok(html.includes(phrase), `public/agent.html no longer has ${phrase}: change src/languages.ts with it`)
  assert.equal(translatePage(html, null), html)
  for (const pack of PACKS) {
    const page = translatePage(html, pack)
    for (const phrase of PAGE_PHRASES) assert.ok(!page.includes(phrase), `${pack.code}: ${phrase}`)
    assert.match(page, pack.code === 'de' ? /KI-Assistent von \{\{owner\}\}<\/p>/ : /IA de \{\{owner\}\}<\/p>|IA di \{\{owner\}\}<\/p>/)
    assert.ok(page.includes(`<html lang="${pack.code}"`))
    for (const [, script] of page.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new Function(script.replace(/^\s*import .*$/gm, '')))
  }
})

test('a process set to Spanish uses all of it', () => {
  const script = `
    const c = await import('./src/consent.ts'), a = await import('./src/brain/attention.ts'), t = await import('./src/brain/text.ts'), n = await import('./src/name-check.ts')
    const f = await import('./src/pipeline/deepgram.ts'), chat = await import('./src/chat.ts'), s = await import('./src/pipeline/session.ts'), id = await import('./src/identity.ts'), p = await import('./src/pages.ts')
    process.stdout.write(JSON.stringify({
      join: c.JOIN_LINE, how: a.attention('Alex, ¿cuál es el presupuesto?'), leave: t.isLeaveRequest('Alex, sal de la reunión'), url: f.fluxUrl(), limit: s.timeLimitLine(180),
      own: chat.ownMessage({ name: null }, chat.chatText(c.joinChatMessage())), typed: chat.typedToAgent('@Alex el presupuesto, por favor'), errors: n.checkName(id.identity).errors,
      vale: n.checkName({ ...id.identity, name: 'Vale', botName: 'Vale (AI)' }).errors.length, page: p.loadAgentPage('', id.identity),
    }))`
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, OWNER_NAME: 'Sam', AGENT_NAME: 'Alex', AGENT_NAME_VARIANTS: '', AGENT_NAME_MISHEARD: '', AGENT_BOT_NAME: '', ALEX_BOT_NAME: '', COMPANY_NAME: '', SLIDES_PLATFORMS: '', MEETING_LANGUAGE: 'es' }
  const got = JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: ROOT, env: env as NodeJS.ProcessEnv, encoding: 'utf8' }))
  assert.match(got.join, /^Hola a todos, soy Alex, asistente de IA de Sam\./)
  assert.deepEqual([got.how, got.leave, got.own, got.typed, got.errors], ['asked', true, true, true, []])
  assert.match(got.url, /flux-general-multi.*language_hint=es&language_hint=en/)
  assert.match(got.limit, /^He llegado al límite/)
  assert.ok(got.vale > 0, '"vale" is a word the Spanish rules use')
  assert.equal(got.page.problem, '')
  assert.match(got.page.page, /Asistente de IA de Sam/)
})
