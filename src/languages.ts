// The languages a meeting may be in besides English (MEETING_LANGUAGE in .env): what the assistant says word for word
// in each, and the words people use to speak to it, ask it to leave or tell it never mind. English is not here: its
// lines are in src/consent.ts and its rules in src/brain/attention.ts and text.ts, and they work in every meeting, so
// "Alex, please leave" is always heard. src/brain/attention-local.ts reads a line by these words.
//
// The wording says what the English one does: that it is an AI, that it is transcribing, that it can agree to nothing
// and how to make it leave (test/languages.test.ts). Whoever runs the assistant must have a speaker of the language
// review it against the rules that apply where they are, as for the English one.
//
// The rules' words are as src/identity.ts fold()s them (lower case, no accents), with a space for an apostrophe or a
// hyphen ("s'il te plait" is "s il te plait").
import './env.ts'
import { type Names, defaultBotName } from './identity.ts'
import type { ConsentLines } from './consent.ts'

export type LanguageCode = 'en' | 'es' | 'fr' | 'de' | 'pt' | 'it'
export const LANGUAGE_CODES: readonly LanguageCode[] = ['en', 'es', 'fr', 'de', 'pt', 'it']

type Id = Pick<Names, 'name' | 'owner'>

/** The words that show who a line is for. Each entry is a word or a phrase. */
export interface AddressWords {
  /** Before the name, they leave it a call: "Oye, Alex". */
  calls: readonly string[]
  /** Those that only call someone, so they set the name off as a comma does: "Oye Alex explica ...". */
  hey: readonly string[]
  /** A hello before the name: "Hola, Alex". */
  greetings: readonly string[]
  /** A goodbye to it, or to everyone (src/brain/courtesy.ts). One that is a hello too, and is in both lists, gets no answer. */
  goodbyes: readonly string[]
  /** Thanks, praise and yes: they ask nothing. */
  thanks: readonly string[]
  /** The sounds of someone thinking. */
  fillers: readonly string[]
  please: readonly string[]
  /** What starts a question or a request whoever hears it, so the name before it needs no comma: "Alex cuál es ...". */
  asks: readonly string[]
  /** The same, but only once a comma or a call sets the name off: after the name alone they can also tell of it ("Alex explica el plan"). */
  asksSetOff: readonly string[]
  /** "A question for you": the next thing said is it. */
  announcements: readonly string[]
  /** "Wait", "one moment": nothing is asked yet. */
  holds: readonly string[]
  /** What makes a remark a question without asking anything: "..., ¿no?". */
  tags: readonly string[]
  /** "And", in a list of names. */
  and: readonly string[]
  /** What people say to show they are listening: no reason for the assistant to stop talking. */
  backchannels: readonly string[]
  /** "Never mind", "stop", as all that is said to it. */
  cancels: readonly string[]
  /** "Stay quiet", "answer in the chat" and "you can talk again", as src/brain/mode.ts reads them: until the next of them. */
  quiet: readonly string[]
  inChat: readonly string[]
  aloud: readonly string[]
  /** "No jokes" and "you can joke again", as all that is said to it (src/brain/humour.ts). */
  noJokes: readonly string[]
  jokesAgain: readonly string[]
  /** What may follow a request to leave or to stop: "now", "please". */
  tails: readonly string[]
  /** After a request to stay quiet or to answer in the chat: for how long. */
  howLong: readonly string[]
  /** The request to leave, in the forms that can only be said to someone, as patterns. */
  leave: readonly string[]
  /**
   * The forms that, right after the name, also tell of it ("Alex quitte la réunion" is "Alex is leaving the meeting"):
   * they count only after a comma. The one the consent line teaches is never one of these.
   */
  leaveSetOff: readonly string[]
  /** The patterns that name the meeting: without the assistant's name, only a request with one of these or "please" counts. */
  meeting: string
}

export interface LanguagePack {
  code: Exclude<LanguageCode, 'en'>
  /** Its name in English, for Claude, the owner's session and npm run check. */
  english: string
  lines(id: Id): ConsentLines
  /** The chat notice, before the English one. */
  notice(id: Id, retentionDays: number, opts: { names?: boolean; chat?: boolean; actionItems?: boolean }): string
  timeLimit(minutes: number): string
  /** The words that make it leave, as the consent line teaches them. */
  leavePhrase(name: string): string
  /** The words that keep it quiet, and those that let it answer aloud again, as it teaches them (src/brain/mode.ts). */
  quietPhrase(name: string): string
  aloudPhrase(name: string): string
  /** A question to it, and talk about it: what name-check tries a name on. */
  samples: { question(name: string): string; mention(name: string): string }
  /** What its camera shows (public/agent.html), by the English there. name and owner are the page's own placeholders. */
  page: Record<PagePhrase, string>
  words: AddressWords
}

/** The words on public/agent.html, exactly as they stand there. */
export const PAGE_PHRASES = [
  "{{owner}}'s AI assistant</p>", 'Transcribing to answer questions<', 'Connecting…<', `'Listening. Say "' + name + '" to ask a question.'`, "'Listening.'",
  "'Thinking…'", "'Go ahead, I\\'m listening.'", "'Speaking…'", "'Reconnecting…'", "'Disconnected'",
  `'Staying quiet. Say "' + name + ', you can talk again".'`, "'Answering in the chat.'",
] as const
export type PagePhrase = (typeof PAGE_PHRASES)[number]

const page = (w: { role: string; live: string; connecting: string; listening: string; say: string; thinking: string; ahead: string; speaking: string; reconnecting: string; gone: string; quiet: string; chat: string }): Record<PagePhrase, string> => ({
  "{{owner}}'s AI assistant</p>": `${w.role}</p>`,
  'Transcribing to answer questions<': `${w.live}<`,
  'Connecting…<': `${w.connecting}<`,
  [`'Listening. Say "' + name + '" to ask a question.'`]: `'${w.listening} ${w.say.replace('NAME', `' + name + '`)}'`,
  "'Listening.'": `'${w.listening}'`,
  "'Thinking…'": `'${w.thinking}'`,
  "'Go ahead, I\\'m listening.'": `'${w.ahead}'`,
  "'Speaking…'": `'${w.speaking}'`,
  "'Reconnecting…'": `'${w.reconnecting}'`,
  "'Disconnected'": `'${w.gone}'`,
  [`'Staying quiet. Say "' + name + ', you can talk again".'`]: `'${w.quiet.replace('NAME', `' + name + '`)}'`,
  "'Answering in the chat.'": `'${w.chat}'`,
}) as Record<PagePhrase, string>

const es: LanguagePack = {
  code: 'es',
  english: 'Spanish',
  leavePhrase: name => `${name}, sal de la reunión`,
  quietPhrase: name => `${name}, quédate en silencio`,
  aloudPhrase: name => `${name}, puedes volver a hablar`,
  lines: ({ name, owner }) => ({
    join:
      `Hola a todos, soy ${name}, asistente de IA de ${owner}. Estoy transcribiendo esta reunión para poder responder preguntas ` +
      `cuando digan mi nombre. No puedo acordar nada en nombre de ${owner}. ` +
      `Si quieren que me vaya, digan "${es.leavePhrase(name)}", o quítenme de la reunión.`,
    leave: 'De acuerdo. Salgo ahora, y borraré mi transcripción de esta reunión.',
    checking: [`Voy a consultarlo en las notas de ${owner}.`, `Un momento, reviso las notas de ${owner}.`, `Voy a buscarlo en las notas de ${owner}.`],
    progress: ['Sigo buscando. Un momento.', 'Todavía lo estoy mirando.', 'Aún no lo tengo, sigo buscando.'],
    offline: `Ahora mismo no puedo consultar las notas de ${owner}, así que le pasaré esa pregunta a ${owner}.`,
    notYet: 'No tengo esa respuesta todavía. La pondré en el chat si llega.',
    refusal: `Lo siento, con eso no puedo ayudar. Se lo dejo a ${owner}.`,
    slow: ['Un momento.', 'Déjenme pensar.', 'Un segundo.'],
    failed: 'Lo siento, algo ha fallado. Pueden volver a preguntarme.',
    back: 'De acuerdo. Vuelvo a responder en voz alta.',
    quiet: `Me quedo en silencio. Para que vuelva a responder, digan "${es.aloudPhrase(name)}".`,
    inChat: `A partir de ahora respondo en este chat. Para que vuelva a responder en voz alta, digan "${es.aloudPhrase(name)}".`,
    posted: 'Lo he puesto en el chat.',
    hello: '¡Hola!',
    goodbye: 'Hasta luego, que les vaya bien.',
    noJokes: 'Claro, sin más bromas.',
    sources: {
      brief: `Del resumen de ${owner} para esta reunión.`, session: `De las notas de ${owner}.`, slides: `De las diapositivas de ${owner}.`,
      meeting: 'De lo que se ha dicho en esta reunión.', general: `Conocimiento general, no de las notas de ${owner}.`,
    },
  }),
  notice: ({ name, owner }, days, o) =>
    `${defaultBotName(name, owner)} se ha unido: es un asistente de IA. Transcribo esta reunión${o.names ? ', anotando quién dijo qué según los nombres que se ven aquí,' : ''}${o.chat ? ' y leo este chat' : ''} ` +
    `para responder preguntas cuando me llamen por mi nombre, y después le envío a ${owner} un resumen para que lo guarde.${o.actionItems ? ` Las tareas del resumen pueden pasar a la lista de tareas de ${owner}.` : ''} No guardo ninguna grabación de la ` +
    `reunión, y borro mis transcripciones y resúmenes a los ${days} días. Para que me quede en silencio, digan "${es.quietPhrase(name)}". Para que me vaya, digan${o.chat ? ' o escriban' : ''} "${es.leavePhrase(name)}" o quítenme de la reunión.`,
  timeLimit: minutes => `He llegado al límite de tiempo de una reunión (${minutes} minutos), así que salgo ahora de la llamada.`,
  samples: { question: name => `${name}, ¿cuál es el calendario?`, mention: name => `Ayer le pregunté a ${name}.` },
  page: page({
    role: 'Asistente de IA de {{owner}}', live: 'Transcribe para responder preguntas', connecting: 'Conectando…', listening: 'Escuchando.', say: 'Di "NAME" para preguntar.',
    thinking: 'Pensando…', ahead: 'Adelante, escucho.', speaking: 'Hablando…', reconnecting: 'Reconectando…', gone: 'Sin conexión',
    quiet: 'En silencio. Di "NAME, puedes volver a hablar".', chat: 'Responde en el chat.',
  }),
  words: {
    hey: ['oye', 'oiga', 'ey', 'a ver', 'perdona', 'disculpa', 'disculpe'],
    calls: ['oye', 'oiga', 'eh', 'ey', 'a ver', 'bueno', 'entonces', 'pues', 'y', 'pero', 'ahora', 'vale', 'ok', 'perdona', 'perdon', 'disculpa', 'disculpe'],
    greetings: ['hola', 'buenas', 'buen dia', 'buenos dias', 'buenas tardes', 'buenas noches', 'bienvenido', 'bienvenida'],
    goodbyes: ['adios', 'chao', 'chau', 'hasta luego', 'hasta pronto', 'hasta manana', 'hasta la proxima', 'nos vemos', 'buenas noches', 'que tengan buen dia', 'que tengas buen dia', 'buen fin de semana'],
    thanks: ['gracias', 'muchas gracias', 'mil gracias', 'perfecto', 'genial', 'muy bien', 'bien', 'excelente', 'si', 'claro', 'de acuerdo', 'buen trabajo', 'buena pregunta', 'buena respuesta', 'buen resumen', 'adios', 'hasta luego'],
    fillers: ['eh', 'em', 'este', 'mmm'],
    please: ['por favor', 'porfa'],
    asks: [
      'cual', 'cuales', 'cuando es', 'cuanto', 'cuanta', 'cuantos', 'cuantas', 'por que', 'que es', 'que son', 'que hay', 'que piensas', 'que opinas', 'que sabes', 'puedes', 'podrias', 'sabes', 'tienes',
      'nos puedes', 'me puedes', 'nos podrias', 'me podrias', 'dime', 'dinos', 'diganos', 'digame', 'cuentanos', 'cuentame', 'explicanos', 'explicame', 'recuerdanos', 'recuerdame', 'ayudanos', 'danos', 'dame', 'haznos', 'hazme', 'muestranos', 'leenos',
    ],
    asksSetOff: ['que', 'quien', 'quienes', 'donde', 'cuando', 'como', 'puede', 'podria', 'sabe', 'tiene', 'hay', 'resume', 'resuma', 'resumen', 'explica', 'explique', 'repite', 'repita', 'lee', 'lea', 'busca', 'busque', 'di', 'haz', 'da', 'comprueba', 'confirma', 'recuerda', 'traduce', 'quiero saber', 'quisiera saber', 'me gustaria saber', 'necesito saber', 'anota', 'anote', 'apunta', 'apunte', 'toma nota', 'tome nota', 'anade', 'anada', 'agrega', 'agregue', 'pon', 'ponga', 'ponlo', 'anotalo', 'apuntalo', 'anadelo', 'agregalo', 'cambia', 'cambialo'],
    announcements: ['una pregunta', 'tengo una pregunta', 'una pregunta rapida', 'una cosa', 'otra pregunta', 'tengo otra pregunta', 'una duda', 'tengo una duda', 'una consulta', 'estas ahi', 'me oyes', 'nos oyes'],
    holds: ['espera', 'espere', 'un momento', 'un segundo', 'ahora no', 'todavia no', 'luego'],
    tags: ['no', 'verdad', 'vale', 'ok', 'si', 'cierto'],
    and: ['y', 'e', 'o'],
    backchannels: ['si', 'ya', 'vale', 'claro', 'exacto', 'exactamente', 'bueno', 'bien', 'muy bien', 'perfecto', 'genial', 'de acuerdo', 'entiendo', 'aja', 'eso es', 'por supuesto', 'ya veo', 'sigue', 'adelante', 'cierto', 'perdon'],
    cancels: ['olvidalo', 'olvidelo', 'olvida eso', 'no importa', 'da igual', 'dejalo', 'dejelo', 'para', 'pare', 'detente', 'basta', 'ya basta', 'callate', 'silencio', 'cancela', 'cancelalo', 'cancele', 'no hace falta', 'no es necesario', 'nada', 'es suficiente', 'ya esta'],
    quiet: ['quedate en silencio', 'quedese en silencio', 'quedate callado', 'quedate callada', 'quedese callado', 'quedese callada', 'permanece en silencio', 'mantente en silencio', 'guarda silencio', 'guarde silencio', 'no hables mas', 'no hables por ahora', 'silenciate'],
    inChat: ['responde en el chat', 'responda en el chat', 'contesta en el chat', 'conteste en el chat', 'responde por el chat', 'contesta por el chat', 'responde solo en el chat', 'escribe tus respuestas en el chat', 'usa el chat', 'puedes responder en el chat'],
    aloud: ['puedes volver a hablar', 'puede volver a hablar', 'ya puedes hablar', 'ya puede hablar', 'puedes hablar', 'puede hablar', 'vuelve a hablar', 'habla otra vez', 'responde en voz alta', 'contesta en voz alta', 'puedes hablar de nuevo', 'puedes hablar otra vez'],
    noJokes: ['sin bromas', 'sin chistes', 'nada de bromas', 'nada de chistes', 'no mas bromas', 'no mas chistes', 'basta de bromas', 'deja las bromas', 'deja de bromear', 'no bromees', 'no hagas bromas', 'no hagas chistes'],
    jokesAgain: ['puedes volver a bromear', 'puedes bromear', 'puedes bromear otra vez', 'puedes bromear de nuevo'],
    tails: ['ya', 'ahora', 'ahora mismo', 'por favor', 'porfa', 'gracias'],
    howLong: ['por ahora', 'de momento', 'por el momento', 'a partir de ahora', 'desde ahora', 'de ahora en adelante', 'hasta el final', 'hasta el final de la reunion', 'el resto de la reunion', 'durante el resto de la reunion', 'durante la reunion'],
    meeting: '(?:reunion|llamada|videollamada|junta)',
    leave: [
      '(?:sal|salte|salga|salgase|vete|vayase|marchate|marchese|retirate|retirese)(?: ya| ahora)?(?: de (?:la|esta) MEETING)?',
      '(?:ya )?(?:puedes|podrias)(?: ya| por favor)? (?:(?:salir|salirte|irte|marcharte|retirarte)(?: de (?:la|esta) MEETING)?|(?:abandonar|dejar) (?:la|esta) MEETING)',
    ],
    leaveSetOff: [
      '(?:abandona|abandone|deja|deje) (?:la|esta) MEETING',
      '(?:ya )?(?:puede|podria)(?: ya| por favor)? (?:(?:salir|salirse|irse|marcharse|retirarse)(?: de (?:la|esta) MEETING)?|(?:abandonar|dejar) (?:la|esta) MEETING)',
      '(?:cuelga|cuelgue)',
    ],
  },
}

/** "de Sam", "d'Omar". */
const deFr = (owner: string) => (/^[aeiouyàâäéèêëîïôöùûü]/i.test(owner) ? `d'${owner}` : `de ${owner}`)

const fr: LanguagePack = {
  code: 'fr',
  english: 'French',
  // "Quittez", not "quitte", which without its comma is "Alex is leaving the meeting".
  leavePhrase: name => `${name}, quittez la réunion`,
  quietPhrase: name => `${name}, restez silencieux`,
  aloudPhrase: name => `${name}, vous pouvez reparler`,
  lines: ({ name, owner }) => ({
    join:
      `Bonjour à tous, je suis ${name}, l'assistant IA ${deFr(owner)}. Je transcris cette réunion pour pouvoir répondre aux questions ` +
      `quand vous dites mon nom. Je ne peux rien accepter au nom ${deFr(owner)}. ` +
      `Si vous voulez que je parte, dites "${fr.leavePhrase(name)}", ou retirez-moi de la réunion.`,
    leave: "D'accord. Je pars maintenant, et je supprimerai ma transcription de cette réunion.",
    checking: [`Je vérifie dans les notes ${deFr(owner)}.`, `Un instant, je consulte les notes ${deFr(owner)}.`, `Je cherche dans les notes ${deFr(owner)}.`],
    progress: ['Je cherche encore. Un instant.', 'Je suis encore en train de regarder.', "Je ne l'ai pas encore, je continue à chercher."],
    offline: `Je n'arrive pas à consulter les notes ${deFr(owner)} pour le moment, alors je transmettrai cette question à ${owner}.`,
    notYet: "Je n'ai pas encore cette réponse. Je la mettrai dans le chat si elle arrive.",
    refusal: `Désolé, je ne peux pas aider sur ce point. Je laisse ${owner} y répondre.`,
    slow: ['Un instant.', 'Laissez-moi réfléchir.', 'Une seconde.'],
    failed: 'Désolé, il y a eu un problème. Vous pouvez me reposer la question.',
    back: "D'accord. Je réponds de nouveau à voix haute.",
    quiet: `Je reste silencieux. Pour que je réponde de nouveau, dites "${fr.aloudPhrase(name)}".`,
    inChat: `Je réponds désormais dans ce chat. Pour que je réponde de nouveau à voix haute, dites "${fr.aloudPhrase(name)}".`,
    posted: "Je l'ai mis dans le chat.",
    hello: 'Bonjour !',
    goodbye: 'Au revoir, bonne continuation.',
    noJokes: "D'accord, plus de blagues.",
    sources: {
      brief: `D'après le brief ${deFr(owner)} pour cette réunion.`, session: `D'après les notes ${deFr(owner)}.`, slides: `D'après les diapositives ${deFr(owner)}.`,
      meeting: "D'après ce qui a été dit dans cette réunion.", general: `Connaissances générales, pas les notes ${deFr(owner)}.`,
    },
  }),
  notice: ({ name, owner }, days, o) =>
    `${defaultBotName(name, owner)} a rejoint la réunion : c'est un assistant IA. Je transcris cette réunion${o.names ? ", en notant qui a dit quoi d'après les noms affichés ici," : ''}${o.chat ? ' et je lis ce chat' : ''} ` +
    `pour répondre aux questions quand on m'appelle par mon nom, puis j'envoie à ${owner} un résumé à conserver.${o.actionItems ? ` Les actions du résumé peuvent être ajoutées à la liste de tâches de ${owner}.` : ''} Je ne garde aucun enregistrement de la ` +
    `réunion, et je supprime mes transcriptions et résumés au bout de ${days} jours. Pour que je me taise, dites "${fr.quietPhrase(name)}". Pour me faire partir, dites${o.chat ? ' ou écrivez' : ''} "${fr.leavePhrase(name)}" ou retirez-moi de la réunion.`,
  timeLimit: minutes => `J'ai atteint la durée maximale d'une réunion (${minutes} minutes), alors je quitte l'appel maintenant.`,
  samples: { question: name => `${name}, quel est le calendrier ?`, mention: name => `J'ai demandé à ${name} hier.` },
  page: page({
    role: 'Assistant IA de {{owner}}', live: 'Transcription pour répondre aux questions', connecting: 'Connexion…', listening: 'À l’écoute.', say: 'Dites "NAME" pour poser une question.',
    thinking: 'Réflexion…', ahead: 'Allez-y, j’écoute.', speaking: 'Parle…', reconnecting: 'Reconnexion…', gone: 'Déconnecté',
    quiet: 'En silence. Dites "NAME, vous pouvez reparler".', chat: 'Répond dans le chat.',
  }),
  words: {
    hey: ['he', 'hey', 'dis', 'dites', 'dis moi', 'excuse moi', 'excusez moi', 'pardon'],
    calls: ['he', 'hey', 'dis', 'dites', 'dis moi', 'alors', 'donc', 'bon', 'et', 'mais', 'ok', 'excuse moi', 'excusez moi', 'pardon', 'maintenant'],
    greetings: ['bonjour', 'bonsoir', 'salut', 'coucou', 'bienvenue', 're bonjour'],
    goodbyes: ['au revoir', 'salut', 'a bientot', 'a demain', 'a la prochaine', 'a plus', 'a plus tard', 'bonne journee', 'bonne soiree', 'bon week end', 'bonne nuit'],
    thanks: ['merci', 'merci beaucoup', 'merci bien', 'parfait', 'super', 'genial', 'tres bien', 'bien', 'excellent', 'oui', 'd accord', 'bravo', 'bonne question', 'bonne reponse', 'bon resume', 'beau travail', 'bon travail', 'au revoir', 'a bientot'],
    fillers: ['euh', 'heu', 'hum', 'ben', 'bah', 'mmm'],
    please: ['s il te plait', 's il vous plait', 'stp', 'svp'],
    asks: [
      'quel', 'quelle', 'quels', 'quelles', 'qu est ce', 'est ce que', 'combien', 'pourquoi', 'c est quoi', 'c est quand', 'peux tu', 'pouvez vous', 'pourrais tu', 'pourriez vous', 'tu peux', 'vous pouvez', 'tu pourrais', 'sais tu', 'savez vous', 'tu sais',
      'as tu', 'avez vous', 'que penses tu', 'qu en penses tu', 'dis nous', 'dites nous', 'dites moi', 'explique nous', 'explique moi', 'expliquez nous', 'rappelle nous', 'rappelle moi', 'donne nous', 'donne moi', 'donnez nous', 'aide nous', 'fais nous', 'fais moi', 'resume nous', 'montre nous',
    ],
    asksSetOff: ['que', 'qu', 'qui', 'quand', 'ou', 'comment', 'quoi', 'y a t il', 'il y a', 'resume', 'resumez', 'un resume', 'explique', 'expliquez', 'repete', 'repetez', 'lis', 'lisez', 'cherche', 'cherchez', 'donne', 'donnez', 'verifie', 'verifiez', 'confirme', 'rappelle', 'traduis', 'traduisez', 'je voudrais savoir', 'j aimerais savoir', 'on voudrait savoir', 'a ton avis', 'note', 'notez', 'ajoute', 'ajoutez', 'prends note', 'prenez note', 'mets', 'mettez', 'change', 'changez'],
    announcements: ['une question', 'j ai une question', 'petite question', 'une petite question', 'j ai une petite question', 'une autre question', 'j ai une autre question', 'une question rapide', 'tu es la', 'vous etes la', 'tu m entends', 'vous m entendez', 'tu nous entends'],
    holds: ['attends', 'attendez', 'un instant', 'un moment', 'une seconde', 'une minute', 'pas maintenant', 'pas encore', 'plus tard'],
    tags: ['non', 'hein', 'n est ce pas', 'd accord', 'ok', 'oui', 'pas vrai'],
    and: ['et', 'ou'],
    backchannels: ['oui', 'ouais', 'ouaip', 'd accord', 'ok', 'bien', 'tres bien', 'bien sur', 'exact', 'exactement', 'tout a fait', 'parfait', 'super', 'je vois', 'ah oui', 'ca marche', 'vas y', 'allez y', 'continue', 'continuez', 'absolument', 'pardon', 'desole', 'c est vrai', 'c est ca', 'voila'],
    cancels: ['laisse tomber', 'laissez tomber', 'oublie', 'oubliez', 'oublie ca', 'oubliez ca', 'peu importe', 'c est bon', 'arrete', 'arretez', 'arrete toi', 'stop', 'ca suffit', 'annule', 'annulez', 'tais toi', 'taisez vous', 'silence', 'pas la peine', 'ce n est pas grave', 'c est pas grave', 'ce n est pas la peine', 'rien', 'non merci'],
    quiet: ['restez silencieux', 'reste silencieux', 'restez silencieuse', 'reste silencieuse', 'restez muet', 'reste muet', 'reste en silence', 'restez en silence', 'garde le silence', 'gardez le silence', 'ne parle plus', 'ne parlez plus', 'ne dis plus rien', 'ne dites plus rien', 'mets toi en sourdine', 'mettez vous en sourdine'],
    inChat: ['reponds dans le chat', 'repondez dans le chat', 'reponds dans la conversation', 'repondez dans la conversation', 'reponds sur le chat', 'repondez sur le chat', 'reponds par chat', 'repondez par chat', 'reponds uniquement dans le chat', 'repondez uniquement dans le chat', 'utilise le chat', 'utilisez le chat', 'tu peux repondre dans le chat', 'vous pouvez repondre dans le chat', 'peux tu repondre dans le chat', 'pouvez vous repondre dans le chat'],
    aloud: ['vous pouvez reparler', 'tu peux reparler', 'vous pouvez parler', 'tu peux parler', 'vous pouvez parler de nouveau', 'tu peux parler de nouveau', 'vous pouvez parler a nouveau', 'tu peux parler a nouveau', 'tu peux de nouveau parler', 'vous pouvez de nouveau parler', 'reponds a voix haute', 'repondez a voix haute', 'reparle', 'reparlez'],
    noJokes: ['pas de blagues', 'plus de blagues', 'pas d humour', 'arrete de plaisanter', 'arretez de plaisanter', 'arrete les blagues', 'arretez les blagues', 'ne plaisante pas', 'ne plaisantez pas', 'sois serieux', 'soyez serieux', 'reste serieux', 'restez serieux'],
    jokesAgain: ['tu peux plaisanter', 'vous pouvez plaisanter', 'tu peux plaisanter a nouveau', 'vous pouvez plaisanter a nouveau', 'tu peux de nouveau plaisanter', 'vous pouvez de nouveau plaisanter'],
    tails: ['maintenant', 'tout de suite', 's il te plait', 's il vous plait', 'stp', 'svp', 'merci'],
    howLong: ['pour l instant', 'pour le moment', 'a partir de maintenant', 'desormais', 'dorenavant', 'jusqu a la fin', 'jusqu a la fin de la reunion', 'pour le reste de la reunion', 'pendant le reste de la reunion', 'pendant la reunion'],
    meeting: '(?:(?:la|cette) (?:reunion|visio|visioconference|conference)|(?:l|cet) appel|le (?:call|meeting))',
    leave: [
      'quittez MEETING',
      '(?:pars|partez|va t en|allez vous en|raccrochez|deconnecte toi|deconnectez vous)',
      '(?:sors|sortez)(?: de MEETING)?',
      '(?:peux tu|tu peux|pouvez vous|vous pouvez|pourrais tu|pourriez vous)(?: maintenant| s il te plait| s il vous plait)* (?:partir|sortir(?: de MEETING)?|raccrocher|quitter MEETING|t en aller|vous en aller|te deconnecter|vous deconnecter)',
    ],
    leaveSetOff: ['quitte MEETING', 'raccroche'],
  },
}

const de: LanguagePack = {
  code: 'de',
  english: 'German',
  leavePhrase: name => `${name}, bitte verlass das Meeting`,
  quietPhrase: name => `${name}, bitte bleib still`,
  aloudPhrase: name => `${name}, du darfst wieder sprechen`,
  lines: ({ name, owner }) => ({
    join:
      `Hallo zusammen, ich bin ${name}, der KI-Assistent von ${owner}. Ich transkribiere dieses Meeting, damit ich Fragen beantworten kann, ` +
      `wenn Sie meinen Namen sagen. Ich kann nichts für ${owner} zusagen. ` +
      `Wenn ich gehen soll, sagen Sie "${de.leavePhrase(name)}", oder entfernen Sie mich aus dem Meeting.`,
    leave: 'In Ordnung. Ich gehe jetzt und lösche mein Transkript dieses Meetings.',
    checking: [`Das schaue ich in den Notizen von ${owner} nach.`, `Einen Moment, ich prüfe die Notizen von ${owner}.`, `Ich suche das in den Notizen von ${owner}.`],
    progress: ['Ich suche noch. Einen Moment.', 'Ich bin noch dran.', 'Ich habe es noch nicht, ich suche weiter.'],
    offline: `Ich komme gerade nicht an die Notizen von ${owner}, deshalb gebe ich die Frage an ${owner} weiter.`,
    notYet: 'Ich habe diese Antwort noch nicht. Wenn sie kommt, schreibe ich sie in den Chat.',
    refusal: `Tut mir leid, dabei kann ich nicht helfen. Das überlasse ich ${owner}.`,
    slow: ['Einen Moment.', 'Lassen Sie mich kurz überlegen.', 'Eine Sekunde.'],
    failed: 'Tut mir leid, da ist etwas schiefgegangen. Sie können mich noch einmal fragen.',
    back: 'Gut. Ich antworte wieder laut.',
    quiet: `Ich bleibe still. Wenn ich wieder antworten soll, sagen Sie "${de.aloudPhrase(name)}".`,
    inChat: `Ich antworte ab jetzt in diesem Chat. Wenn ich wieder laut antworten soll, sagen Sie "${de.aloudPhrase(name)}".`,
    posted: 'Ich habe es in den Chat geschrieben.',
    hello: 'Hallo!',
    goodbye: "Tschüss, macht's gut.",
    noJokes: 'In Ordnung, keine Witze mehr.',
    sources: {
      brief: `Aus dem Briefing von ${owner} für dieses Meeting.`, session: `Aus den Notizen von ${owner}.`, slides: `Aus den Folien von ${owner}.`,
      meeting: 'Aus dem, was in diesem Meeting gesagt wurde.', general: `Allgemeinwissen, nicht aus den Notizen von ${owner}.`,
    },
  }),
  notice: ({ name, owner }, days, o) =>
    `${defaultBotName(name, owner)} ist beigetreten: ein KI-Assistent. Ich transkribiere dieses Meeting${o.names ? `${o.chat ? ', vermerke' : ' und vermerke'} anhand der hier angezeigten Namen, wer was gesagt hat` : ''}${o.chat ? `${o.names ? ', und' : ' und'} lese diesen Chat` : ''}, ` +
    `um Fragen zu beantworten, wenn man mich beim Namen nennt, und danach schicke ich ${owner} eine Zusammenfassung zum Aufbewahren.${o.actionItems ? ` Die Aufgaben daraus können in die Aufgabenliste von ${owner} kommen.` : ''} Ich behalte keine Aufzeichnung des ` +
    `Meetings, und ich lösche meine Transkripte und Zusammenfassungen nach ${days} Tagen. Wenn ich still sein soll, sagen Sie "${de.quietPhrase(name)}". Wenn ich gehen soll, sagen${o.chat ? ' oder schreiben' : ''} Sie "${de.leavePhrase(name)}" oder entfernen Sie mich.`,
  timeLimit: minutes => `Ich habe die Höchstdauer für ein Meeting erreicht (${minutes} Minuten), deshalb verlasse ich jetzt den Anruf.`,
  samples: { question: name => `${name}, wie sieht der Zeitplan aus?`, mention: name => `Ich habe ${name} gestern gefragt.` },
  page: page({
    role: 'KI-Assistent von {{owner}}', live: 'Transkribiert, um Fragen zu beantworten', connecting: 'Verbinden…', listening: 'Hört zu.', say: 'Sagen Sie "NAME", um zu fragen.',
    thinking: 'Denkt nach…', ahead: 'Ja, bitte?', speaking: 'Spricht…', reconnecting: 'Neu verbinden…', gone: 'Getrennt',
    quiet: 'Bleibt still. Sagen Sie "NAME, du darfst wieder sprechen".', chat: 'Antwortet im Chat.',
  }),
  words: {
    hey: ['he', 'hey', 'du', 'sag mal', 'sagen sie mal', 'entschuldigung'],
    calls: ['he', 'hey', 'du', 'also', 'so', 'gut', 'und', 'aber', 'ok', 'okay', 'sag mal', 'sagen sie mal', 'entschuldigung', 'jetzt', 'nun'],
    greetings: ['hallo', 'hi', 'guten tag', 'guten morgen', 'guten abend', 'morgen', 'moin', 'servus', 'willkommen', 'gruss gott'],
    goodbyes: ['tschuss', 'servus', 'morgen', 'tschau', 'ciao', 'auf wiedersehen', 'auf wiederhoren', 'bis bald', 'bis dann', 'bis spater', 'bis morgen', 'bis zum nachsten mal', 'schonen tag', 'schonen tag noch', 'einen schonen tag', 'schonen abend', 'schonen feierabend', 'schones wochenende', 'gute nacht', 'machs gut'],
    thanks: ['danke', 'vielen dank', 'danke schon', 'dankeschon', 'danke sehr', 'super', 'perfekt', 'prima', 'toll', 'sehr gut', 'klasse', 'ja', 'genau', 'gute frage', 'gute antwort', 'gute zusammenfassung', 'gute arbeit', 'tschuss', 'auf wiedersehen'],
    fillers: ['ahm', 'ehm', 'hm', 'mmm', 'tja', 'na'],
    please: ['bitte'],
    asks: [
      'was ist', 'was sind', 'was war', 'was kostet', 'was kosten', 'was meinst', 'was denkst', 'was weisst', 'wie viel', 'wieviel', 'wie viele', 'wie hoch', 'wie lange', 'wie ist', 'wie sieht', 'wie war', 'wie weit', 'wann', 'warum', 'wieso', 'welche', 'welcher', 'welches', 'welchen', 'kannst du', 'konntest du', 'konnen sie', 'konnten sie', 'wurdest du', 'weisst du', 'wissen sie',
      'hast du', 'haben sie', 'gibt es', 'sag uns', 'sag mir', 'sagen sie', 'erklar', 'erklare', 'erklaren sie', 'fass', 'fasse', 'fassen sie', 'gib uns', 'gib mir', 'geben sie', 'zeig', 'zeige', 'lies', 'such', 'suche', 'wiederhol', 'wiederhole', 'wiederholen sie', 'erinnere uns', 'hilf uns', 'nenn', 'nenne', 'ubersetz', 'ubersetze',
    ],
    asksSetOff: ['was', 'wer', 'wen', 'wem', 'wo', 'wie', 'woher', 'wohin', 'womit', 'eine zusammenfassung', 'ich wurde gern wissen', 'ich mochte wissen', 'wir wollten wissen', 'prufe', 'pruf', 'stimmt es', 'ist es', 'notier', 'notiere', 'notieren sie', 'schreib', 'schreibe', 'schreiben sie', 'halt fest', 'halt das', 'halte fest', 'halte das', 'halten sie', 'nimm', 'nehmen sie', 'setz', 'setze', 'andere das', 'andern sie'],
    announcements: ['eine frage', 'ich habe eine frage', 'ich hab eine frage', 'kurze frage', 'eine kurze frage', 'ich habe eine kurze frage', 'noch eine frage', 'ich habe noch eine frage', 'bist du da', 'sind sie da', 'horst du mich', 'horen sie mich', 'horst du uns'],
    holds: ['warte', 'warten sie', 'moment', 'einen moment', 'eine sekunde', 'einen augenblick', 'jetzt nicht', 'noch nicht', 'spater'],
    tags: ['oder', 'nicht wahr', 'ja', 'okay', 'ok', 'ne', 'gell', 'richtig'],
    and: ['und', 'oder'],
    backchannels: ['ja', 'jo', 'jawohl', 'genau', 'klar', 'gut', 'sehr gut', 'okay', 'ok', 'stimmt', 'richtig', 'verstehe', 'ich verstehe', 'alles klar', 'super', 'prima', 'natirlich', 'naturlich', 'ach so', 'achso', 'mach weiter', 'weiter', 'aha', 'na klar', 'in ordnung', 'entschuldigung', 'das stimmt'],
    cancels: ['vergiss es', 'vergessen sie es', 'vergiss das', 'egal', 'schon gut', 'stopp', 'stop', 'halt', 'hor auf', 'horen sie auf', 'abbrechen', 'brich ab', 'das reicht', 'reicht', 'genug', 'nicht notig', 'nicht mehr notig', 'lass es', 'lass gut sein', 'sei still', 'ruhe', 'passt schon', 'nein danke', 'macht nichts', 'hat sich erledigt', 'nichts'],
    quiet: ['bleib still', 'bleib bitte still', 'bleiben sie bitte still', 'bleib bitte ruhig', 'bleiben sie bitte ruhig', 'bleiben sie still', 'bleib ruhig', 'bleiben sie ruhig', 'bleib stumm', 'bleiben sie stumm', 'bleib leise', 'sei bis auf weiteres still', 'sag nichts mehr', 'sagen sie nichts mehr', 'sprich nicht mehr', 'sprechen sie nicht mehr', 'schalte dich stumm', 'schalten sie sich stumm', 'kannst du still bleiben', 'konnen sie still bleiben'],
    inChat: ['antworte im chat', 'antworten sie im chat', 'antworte nur im chat', 'antworten sie nur im chat', 'antworte bitte im chat', 'antworten sie bitte im chat', 'schreib deine antworten in den chat', 'schreiben sie ihre antworten in den chat', 'nutze den chat', 'nutzen sie den chat', 'kannst du im chat antworten', 'konnen sie im chat antworten', 'du kannst im chat antworten', 'sie konnen im chat antworten'],
    aloud: ['du darfst wieder sprechen', 'du darfst jetzt wieder sprechen', 'sie durfen jetzt wieder sprechen', 'du kannst jetzt wieder sprechen', 'sie konnen jetzt wieder sprechen', 'sie durfen wieder sprechen', 'du kannst wieder sprechen', 'sie konnen wieder sprechen', 'du darfst wieder reden', 'sie durfen wieder reden', 'du kannst wieder reden', 'sie konnen wieder reden', 'du darfst sprechen', 'sie durfen sprechen', 'du kannst sprechen', 'sie konnen sprechen', 'sprich wieder', 'sprechen sie wieder', 'rede wieder', 'antworte wieder laut', 'antworten sie wieder laut', 'antworte laut', 'antworten sie laut'],
    noJokes: ['keine witze', 'keine witze mehr', 'keine scherze', 'keine scherze mehr', 'hor auf zu scherzen', 'horen sie auf zu scherzen', 'lass die witze', 'lassen sie die witze', 'lass die scherze', 'lassen sie die scherze', 'bleib ernst', 'bleiben sie ernst'],
    jokesAgain: ['du darfst wieder scherzen', 'sie durfen wieder scherzen', 'du kannst wieder scherzen', 'sie konnen wieder scherzen', 'du darfst wieder witze machen', 'sie durfen wieder witze machen'],
    tails: ['jetzt', 'sofort', 'bitte', 'danke'],
    howLong: ['ab jetzt', 'ab sofort', 'von jetzt an', 'vorerst', 'erst mal', 'erstmal', 'furs erste', 'bis zum ende', 'bis zum schluss', 'bis zum ende des meetings', 'bis zum ende der besprechung', 'fur den rest des meetings', 'fur den rest der besprechung'],
    meeting: '(?:(?:das|dieses) (?:meeting|gesprach|treffen)|(?:die|diese) (?:besprechung|sitzung|konferenz|videokonferenz)|(?:den|diesen) (?:anruf|call))',
    leave: [
      '(?:verlass|verlasse|verlassen sie)(?: bitte| jetzt)* MEETING',
      '(?:geh|gehe|gehen sie|leg auf|legen sie auf)(?: bitte| jetzt)*(?: raus)?',
      '(?:du kannst|kannst du|konntest du|wurdest du|sie konnen|konnen sie|konnten sie|wurden sie)(?: bitte| jetzt| gern| gerne)* (?:MEETING(?: bitte| jetzt)* verlassen|gehen|auflegen)',
    ],
    leaveSetOff: ['(?:MEETING verlassen|gehen|auflegen)'],
  },
}

const pt: LanguagePack = {
  code: 'pt',
  english: 'Portuguese',
  leavePhrase: name => `${name}, saia da reunião`,
  quietPhrase: name => `${name}, fique em silêncio`,
  aloudPhrase: name => `${name}, pode voltar a falar`,
  lines: ({ name, owner }) => ({
    join:
      `Olá a todos, eu sou ${name}, assistente de IA de ${owner}. Estou transcrevendo esta reunião para poder responder a perguntas ` +
      `quando disserem meu nome. Não posso concordar com nada em nome de ${owner}. ` +
      `Se quiserem que eu saia, digam "${pt.leavePhrase(name)}", ou me removam da reunião.`,
    leave: 'Tudo bem. Vou sair agora e apagar minha transcrição desta reunião.',
    checking: [`Vou verificar nas notas de ${owner}.`, `Um momento, vou consultar as notas de ${owner}.`, `Vou procurar isso nas notas de ${owner}.`],
    progress: ['Ainda estou procurando. Um momento.', 'Ainda estou verificando.', 'Ainda não encontrei, continuo procurando.'],
    offline: `Não consigo acessar as notas de ${owner} agora, então vou passar essa pergunta para ${owner}.`,
    notYet: 'Ainda não tenho essa resposta. Se ela chegar, coloco no chat.',
    refusal: `Desculpem, não posso ajudar com isso. Vou deixar para ${owner}.`,
    slow: ['Um momento.', 'Estou pensando.', 'Um segundo.'],
    failed: 'Desculpem, algo deu errado. Podem me perguntar de novo.',
    back: 'Certo. Volto a responder em voz alta.',
    quiet: `Vou ficar em silêncio. Para que eu volte a responder, digam "${pt.aloudPhrase(name)}".`,
    inChat: `A partir de agora respondo neste chat. Para que eu volte a responder em voz alta, digam "${pt.aloudPhrase(name)}".`,
    posted: 'Coloquei no chat.',
    hello: 'Olá!',
    goodbye: 'Tchau, até a próxima.',
    noJokes: 'Claro, sem mais piadas.',
    sources: {
      brief: `Do resumo de ${owner} para esta reunião.`, session: `Das notas de ${owner}.`, slides: `Dos slides de ${owner}.`,
      meeting: 'Do que foi dito nesta reunião.', general: `Conhecimento geral, não das notas de ${owner}.`,
    },
  }),
  notice: ({ name, owner }, days, o) =>
    `${defaultBotName(name, owner)} entrou: é um assistente de IA. Eu transcrevo esta reunião${o.names ? ', anotando quem disse o quê pelos nomes mostrados aqui,' : ''}${o.chat ? ' e leio este chat' : ''} ` +
    `para responder a perguntas quando me chamam pelo nome, e depois envio a ${owner} um resumo para guardar.${o.actionItems ? ` As tarefas do resumo podem ir para a lista de tarefas de ${owner}.` : ''} Não guardo nenhuma gravação da ` +
    `reunião, e apago minhas transcrições e resumos após ${days} dias. Para que eu fique em silêncio, digam "${pt.quietPhrase(name)}". Para que eu saia, digam${o.chat ? ' ou escrevam' : ''} "${pt.leavePhrase(name)}" ou me removam.`,
  timeLimit: minutes => `Cheguei ao limite de tempo de uma reunião (${minutes} minutos), então vou sair da chamada agora.`,
  samples: { question: name => `${name}, qual é o cronograma?`, mention: name => `Perguntei ao ${name} ontem.` },
  page: page({
    role: 'Assistente de IA de {{owner}}', live: 'Transcreve para responder a perguntas', connecting: 'Conectando…', listening: 'Ouvindo.', say: 'Diga "NAME" para perguntar.',
    thinking: 'Pensando…', ahead: 'Pode falar, estou ouvindo.', speaking: 'Falando…', reconnecting: 'Reconectando…', gone: 'Desconectado',
    quiet: 'Em silêncio. Diga "NAME, pode voltar a falar".', chat: 'Responde no chat.',
  }),
  words: {
    hey: ['ei', 'olha', 'olhe', 'escuta', 'desculpa', 'desculpe', 'com licenca'],
    calls: ['ei', 'e ai', 'olha', 'olhe', 'escuta', 'entao', 'bom', 'bem', 'e', 'mas', 'agora', 'ok', 'desculpa', 'desculpe', 'com licenca'],
    greetings: ['ola', 'oi', 'bom dia', 'boa tarde', 'boa noite', 'bem vindo', 'bem vinda'],
    goodbyes: ['tchau', 'adeus', 'ate logo', 'ate mais', 'ate breve', 'ate amanha', 'ate a proxima', 'boa noite', 'tenham um bom dia', 'bom fim de semana'],
    thanks: ['obrigado', 'obrigada', 'muito obrigado', 'muito obrigada', 'valeu', 'perfeito', 'otimo', 'optimo', 'muito bem', 'muito bom', 'excelente', 'sim', 'claro', 'boa pergunta', 'boa resposta', 'bom resumo', 'bom trabalho', 'tchau', 'adeus', 'ate logo'],
    fillers: ['eh', 'hum', 'hmm', 'mmm', 'ne', 'tipo'],
    please: ['por favor', 'se faz favor', 'faz favor'],
    asks: [
      'qual', 'quais', 'quanto', 'quanta', 'quantos', 'quantas', 'por que', 'porque e que', 'o que e', 'o que sao', 'o que voce', 'o que achas', 'o que sabes', 'voce pode', 'voce poderia', 'voce sabe', 'voce tem', 'podes', 'podias', 'sabes', 'tens', 'consegues', 'voce consegue',
      'diga nos', 'diga me', 'nos diga', 'me diga', 'diz nos', 'diz me', 'me fala', 'nos fala', 'conte nos', 'nos conte', 'explique', 'nos explique', 'me explique', 'nos lembre', 'lembre nos', 'nos ajude', 'ajude nos', 'nos de', 'resuma', 'repita', 'mostre',
    ],
    asksSetOff: ['o que', 'que', 'quem', 'onde', 'quando', 'como', 'pode', 'poderia', 'sabe', 'tem', 'ha', 'consegue', 'resume', 'um resumo', 'explica', 'repete', 'le', 'leia', 'procura', 'procure', 'diz', 'diga', 'fala', 'fale', 'da', 'de', 'verifica', 'verifique', 'confirma', 'confirme', 'lembra', 'lembre', 'traduza', 'traduz', 'quero saber', 'queria saber', 'gostaria de saber', 'gostava de saber', 'anota', 'anote', 'toma nota', 'tome nota', 'adiciona', 'adicione', 'acrescenta', 'acrescente', 'poe', 'ponha', 'coloca', 'coloque', 'muda', 'mude'],
    announcements: ['uma pergunta', 'tenho uma pergunta', 'uma pergunta rapida', 'tenho uma pergunta rapida', 'outra pergunta', 'tenho outra pergunta', 'uma duvida', 'tenho uma duvida', 'uma coisa', 'voce esta ai', 'estas ai', 'esta me ouvindo', 'voce me ouve', 'ouves me'],
    holds: ['espera', 'espere', 'um momento', 'um segundo', 'um minuto', 'agora nao', 'ainda nao', 'depois'],
    tags: ['nao', 'nao e', 'certo', 'ok', 'sim', 'ne', 'verdade', 'esta bem', 'ta'],
    and: ['e', 'ou'],
    backchannels: ['sim', 'e', 'isso', 'claro', 'certo', 'exato', 'exatamente', 'exacto', 'ok', 'ta', 'ta bom', 'bom', 'muito bem', 'perfeito', 'otimo', 'entendi', 'percebi', 'entendo', 'com certeza', 'legal', 'beleza', 'pode continuar', 'continue', 'pois', 'pois e', 'aham', 'verdade', 'desculpa', 'desculpe'],
    cancels: ['esquece', 'esqueca', 'esquece isso', 'esqueca isso', 'deixa pra la', 'deixa para la', 'deixe pra la', 'deixe para la', 'deixa', 'nao importa', 'para', 'pare', 'chega', 'cancela', 'cancele', 'nao precisa', 'nao e preciso', 'silencio', 'nada', 'ja chega', 'e suficiente'],
    quiet: ['fique em silencio', 'fica em silencio', 'fique quieto', 'fica quieto', 'fique quieta', 'fica quieta', 'fique calado', 'fica calado', 'permaneca em silencio', 'mantenha silencio', 'nao fale mais', 'nao fales mais', 'nao fale por enquanto', 'silencia te'],
    inChat: ['responda no chat', 'responde no chat', 'responda pelo chat', 'responde pelo chat', 'responda so no chat', 'responde so no chat', 'responda apenas no chat', 'escreva as respostas no chat', 'use o chat', 'usa o chat', 'pode responder no chat', 'podes responder no chat', 'voce pode responder no chat'],
    aloud: ['pode voltar a falar', 'podes voltar a falar', 'voce pode voltar a falar', 'pode falar', 'podes falar', 'voce pode falar', 'pode falar de novo', 'podes falar de novo', 'pode falar novamente', 'volte a falar', 'volta a falar', 'ja pode falar', 'ja podes falar', 'responda em voz alta', 'responde em voz alta'],
    noJokes: ['sem piadas', 'sem brincadeiras', 'nada de piadas', 'nada de brincadeiras', 'chega de piadas', 'chega de brincadeiras', 'para com as piadas', 'pare com as piadas', 'para de brincar', 'pare de brincar', 'nao brinque', 'nao faca piadas'],
    jokesAgain: ['pode brincar', 'voce pode brincar', 'pode brincar de novo', 'voce pode brincar de novo', 'pode voltar a brincar', 'voce pode voltar a brincar'],
    tails: ['agora', 'ja', 'por favor', 'se faz favor', 'obrigado', 'obrigada'],
    howLong: ['por agora', 'por enquanto', 'a partir de agora', 'daqui em diante', 'ate o fim', 'ate ao fim', 'ate o final', 'ate o fim da reuniao', 'ate ao fim da reuniao', 'ate o final da reuniao', 'pelo resto da reuniao', 'durante o resto da reuniao'],
    meeting: '(?:reuniao|chamada|ligacao|call|videochamada|videoconferencia)',
    leave: [
      '(?:saia|retira te|retire se|se retire|va embora)(?: agora| ja)?(?: (?:da|desta) MEETING)?',
      '(?:voce (?:ja )?(?:pode|poderia)|(?:ja )?(?:podes|podias))(?: por favor| ja| agora)* (?:(?:sair|ir embora|se retirar|retirar se)(?: (?:da|desta) MEETING)?|desligar|(?:deixar|abandonar) (?:a|esta) MEETING)',
    ],
    leaveSetOff: [
      '(?:sai|vai embora)(?: agora| ja)?(?: (?:da|desta) MEETING)?',
      '(?:deixa|deixe|abandona|abandone) (?:a|esta) MEETING',
      '(?:ja )?(?:pode|poderia)(?: por favor| ja| agora)* (?:(?:sair|ir embora|se retirar|retirar se)(?: (?:da|desta) MEETING)?|desligar|(?:deixar|abandonar) (?:a|esta) MEETING)',
      '(?:desliga|desligue)',
    ],
  },
}

const it: LanguagePack = {
  code: 'it',
  english: 'Italian',
  leavePhrase: name => `${name}, esci dalla riunione`,
  quietPhrase: name => `${name}, resta in silenzio`,
  aloudPhrase: name => `${name}, puoi parlare di nuovo`,
  lines: ({ name, owner }) => ({
    join:
      `Ciao a tutti, sono ${name}, l'assistente IA di ${owner}. Sto trascrivendo questa riunione per poter rispondere alle domande ` +
      `quando dite il mio nome. Non posso accettare nulla a nome di ${owner}. ` +
      `Se volete che me ne vada, dite "${it.leavePhrase(name)}", oppure rimuovetemi dalla riunione.`,
    leave: 'Va bene. Esco adesso, e cancellerò la mia trascrizione di questa riunione.',
    checking: [`Controllo negli appunti di ${owner}.`, `Un momento, guardo gli appunti di ${owner}.`, `Lo cerco negli appunti di ${owner}.`],
    progress: ['Sto ancora cercando. Un momento.', 'Sto ancora controllando.', "Non l'ho ancora trovato, continuo a cercare."],
    offline: `In questo momento non riesco a consultare gli appunti di ${owner}, quindi passerò la domanda a ${owner}.`,
    notYet: 'Non ho ancora questa risposta. Se arriva, la scrivo nella chat.',
    refusal: `Mi dispiace, su questo non posso aiutare. Lo lascio a ${owner}.`,
    slow: ['Un momento.', 'Fatemi pensare.', 'Un secondo.'],
    failed: 'Mi dispiace, qualcosa è andato storto. Potete farmi di nuovo la domanda.',
    back: 'Va bene. Torno a rispondere a voce.',
    quiet: `Resto in silenzio. Per farmi rispondere di nuovo, dite "${it.aloudPhrase(name)}".`,
    inChat: `Da ora rispondo in questa chat. Per farmi rispondere di nuovo a voce, dite "${it.aloudPhrase(name)}".`,
    posted: "L'ho scritto in chat.",
    hello: 'Ciao!',
    goodbye: 'Arrivederci, buon proseguimento.',
    noJokes: 'Certo, niente più battute.',
    sources: {
      brief: `Dal brief di ${owner} per questa riunione.`, session: `Dalle note di ${owner}.`, slides: `Dalle slide di ${owner}.`,
      meeting: 'Da quanto detto in questa riunione.', general: `Conoscenza generale, non dalle note di ${owner}.`,
    },
  }),
  notice: ({ name, owner }, days, o) =>
    `${defaultBotName(name, owner)} è entrato: è un assistente IA. Trascrivo questa riunione${o.names ? ', annotando chi ha detto cosa in base ai nomi mostrati qui,' : ''}${o.chat ? ' e leggo questa chat' : ''} ` +
    `per rispondere alle domande quando mi chiamate per nome, e poi invio a ${owner} un riassunto da conservare.${o.actionItems ? ` Le attività del riassunto possono finire nella lista delle attività di ${owner}.` : ''} Non conservo alcuna registrazione della ` +
    `riunione, e cancello le mie trascrizioni e i miei riassunti dopo ${days} giorni. Per farmi restare in silenzio, dite "${it.quietPhrase(name)}". Per farmi uscire, dite${o.chat ? ' o scrivete' : ''} "${it.leavePhrase(name)}" oppure rimuovetemi.`,
  timeLimit: minutes => `Ho raggiunto il limite di tempo per una riunione (${minutes} minuti), quindi esco adesso dalla chiamata.`,
  samples: { question: name => `${name}, qual è la tempistica?`, mention: name => `Ho chiesto a ${name} ieri.` },
  page: page({
    role: 'Assistente IA di {{owner}}', live: 'Trascrive per rispondere alle domande', connecting: 'Connessione…', listening: 'In ascolto.', say: 'Di’ "NAME" per fare una domanda.',
    thinking: 'Sto pensando…', ahead: 'Prego, ascolto.', speaking: 'Sto parlando…', reconnecting: 'Riconnessione…', gone: 'Disconnesso',
    quiet: 'In silenzio. Di’ "NAME, puoi parlare di nuovo".', chat: 'Risponde in chat.',
  }),
  words: {
    hey: ['ehi', 'hey', 'senti', 'senta', 'scusa', 'scusi'],
    calls: ['ehi', 'hey', 'senti', 'senta', 'scusa', 'scusi', 'allora', 'dunque', 'quindi', 'e', 'ma', 'ok', 'bene', 'ora', 'adesso'],
    greetings: ['ciao', 'salve', 'buongiorno', 'buonasera', 'buon pomeriggio', 'benvenuto', 'benvenuta'],
    goodbyes: ['arrivederci', 'ciao', 'a presto', 'a domani', 'alla prossima', 'ci vediamo', 'ci sentiamo', 'buona giornata', 'buona serata', 'buon fine settimana', 'buonanotte', 'buona notte'],
    thanks: ['grazie', 'grazie mille', 'molte grazie', 'perfetto', 'ottimo', 'benissimo', 'molto bene', 'eccellente', 'si', 'certo', 'bravo', 'brava', 'bella domanda', 'buona domanda', 'buona risposta', 'bel riassunto', 'buon lavoro', 'ottimo lavoro', 'arrivederci', 'va bene'],
    fillers: ['eh', 'ehm', 'mmm', 'beh', 'mah', 'boh'],
    please: ['per favore', 'per piacere', 'per cortesia'],
    asks: [
      'qual', 'quale', 'quali', 'quanto', 'quanta', 'quanti', 'quante', 'perche', 'cos e', 'cosa ne pensi', 'che ne pensi', 'cosa pensi', 'cosa sai', 'che cosa', 'puoi', 'potresti', 'sai', 'hai', 'riesci',
      'dimmi', 'dicci', 'ci dica', 'mi dica', 'spiegaci', 'spiegami', 'ci spieghi', 'ricordaci', 'ricordami', 'aiutaci', 'dacci', 'dammi', 'facci', 'fammi', 'mostraci', 'leggici', 'ci puoi', 'mi puoi', 'ci potresti',
    ],
    asksSetOff: ['cosa', 'che', 'chi', 'dove', 'quando', 'come', 'com e', 'quand e', 'puo', 'potrebbe', 'sa', 'ha', 'c e', 'ci sono', 'riassumi', 'riassuma', 'un riassunto', 'spiega', 'spieghi', 'ripeti', 'ripeta', 'leggi', 'legga', 'cerca', 'cerchi', 'controlla', 'controlli', 'conferma', 'confermi', 'ricorda', 'traduci', 'traduca', 'vorrei sapere', 'vorremmo sapere', 'volevo sapere', 'annota', 'annoti', 'segna', 'segni', 'prendi nota', 'prenda nota', 'aggiungi', 'aggiunga', 'metti', 'metta', 'mettilo', 'segnalo', 'segnati', 'scrivi', 'cambia', 'cambialo'],
    announcements: ['una domanda', 'ho una domanda', 'una domanda veloce', 'ho una domanda veloce', 'un altra domanda', 'ho un altra domanda', 'una cosa', 'un dubbio', 'ci sei', 'mi senti', 'ci senti'],
    holds: ['aspetta', 'aspetti', 'un momento', 'un attimo', 'un secondo', 'non ora', 'non adesso', 'non ancora', 'dopo'],
    tags: ['no', 'vero', 'giusto', 'ok', 'si', 'va bene', 'certo'],
    and: ['e', 'ed', 'o'],
    backchannels: ['si', 'certo', 'esatto', 'esattamente', 'giusto', 'ok', 'va bene', 'bene', 'benissimo', 'perfetto', 'ottimo', 'capisco', 'ho capito', 'capito', 'chiaro', 'd accordo', 'vero', 'gia', 'ah si', 'vai', 'vai avanti', 'continua', 'assolutamente', 'scusa', 'scusi', 'ecco'],
    cancels: ['lascia stare', 'lasci stare', 'lascia perdere', 'lasci perdere', 'non importa', 'fermati', 'si fermi', 'basta', 'basta cosi', 'stop', 'annulla', 'annulli', 'non serve', 'fa niente', 'non fa niente', 'silenzio', 'niente', 'va bene cosi', 'dimentica', 'dimenticalo', 'lascia', 'no grazie'],
    quiet: ['resta in silenzio', 'resti in silenzio', 'rimani in silenzio', 'rimanga in silenzio', 'stai in silenzio', 'stia in silenzio', 'stai zitto', 'stai zitta', 'resta zitto', 'resta zitta', 'non parlare piu', 'non parli piu', 'non parlare per ora', 'silenziati'],
    inChat: ['rispondi in chat', 'risponda in chat', 'rispondi nella chat', 'risponda nella chat', 'rispondi solo in chat', 'risponda solo in chat', 'rispondi solo nella chat', 'scrivi le risposte in chat', 'scrivi le risposte nella chat', 'usa la chat', 'usi la chat', 'puoi rispondere in chat', 'puo rispondere in chat', 'puoi rispondere nella chat'],
    aloud: ['puoi parlare di nuovo', 'puo parlare di nuovo', 'puoi parlare', 'puo parlare', 'puoi tornare a parlare', 'puo tornare a parlare', 'torna a parlare', 'torni a parlare', 'parla di nuovo', 'ora puoi parlare', 'adesso puoi parlare', 'rispondi a voce', 'risponda a voce', 'rispondi ad alta voce', 'risponda ad alta voce'],
    noJokes: ['niente battute', 'niente scherzi', 'basta battute', 'basta scherzi', 'basta con le battute', 'basta con gli scherzi', 'smettila di scherzare', 'smetti di scherzare', 'la smetta di scherzare', 'non scherzare', 'non scherzi', 'non fare battute'],
    jokesAgain: ['puoi scherzare', 'puo scherzare', 'puoi scherzare di nuovo', 'puo scherzare di nuovo', 'puoi tornare a scherzare', 'puo tornare a scherzare'],
    tails: ['ora', 'adesso', 'subito', 'per favore', 'per piacere', 'grazie'],
    howLong: ['per ora', 'per adesso', 'per il momento', 'd ora in poi', 'da ora in poi', 'da adesso in poi', 'fino alla fine', 'fino alla fine della riunione', 'per il resto della riunione', 'durante la riunione'],
    meeting: '(?:riunione|chiamata|videochiamata|call|conferenza|meeting)',
    leave: [
      '(?:esci|esca|vattene|se ne vada|vai via|vada via|scollegati|si scolleghi|riattacchi)(?: ora| adesso| subito)?(?: (?:dalla|da questa|dal) MEETING)?',
      '(?:puoi|potresti)(?: per favore| ora| adesso)* (?:(?:uscire|andare|andartene|andare via|scollegarti)(?: (?:dalla|da questa|dal) MEETING)?|(?:lasciare|abbandonare) (?:la|questa|il) MEETING)',
    ],
    leaveSetOff: [
      '(?:lascia|lasci|abbandona|abbandoni) (?:la|questa|il) MEETING',
      '(?:puo|potrebbe)(?: per favore| ora| adesso)* (?:(?:uscire|andare|andarsene|andare via)(?: (?:dalla|da questa|dal) MEETING)?|(?:lasciare|abbandonare) (?:la|questa|il) MEETING)',
      'riattacca',
    ],
  },
}

export const LANGUAGE_PACKS: Readonly<Record<Exclude<LanguageCode, 'en'>, LanguagePack>> = { es, fr, de, pt, it }

/** The language a code names, or null for English. */
export const packFor = (code: LanguageCode): LanguagePack | null => (code === 'en' ? null : LANGUAGE_PACKS[code])

/** MEETING_LANGUAGE: the language the meetings are in. English unless it is one of the codes above. */
export function meetingLanguage(raw: string | undefined, warn: (message: string) => void = console.warn): LanguageCode {
  const value = (raw ?? '').trim().toLowerCase()
  if (!value) return 'en'
  const code = LANGUAGE_CODES.find(c => c === value)
  if (!code) warn(`[config] MEETING_LANGUAGE=${value} is not one of ${LANGUAGE_CODES.join(', ')}, so meetings are taken to be in English`)
  return code ?? 'en'
}

/** The language of this process's meetings, read once at start-up. */
export const LANGUAGE: LanguageCode = meetingLanguage(process.env.MEETING_LANGUAGE)
/** Its lines and words, or null for English. */
export const PACK: LanguagePack | null = packFor(LANGUAGE)
