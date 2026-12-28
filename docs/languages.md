# Meetings in another language

Alex takes a meeting to be in English unless you set another language for the service: Spanish (`es`), French (`fr`), German (`de`), Portuguese (`pt`) or Italian (`it`).

It has not been tried in a real meeting in any of them, and no native speaker has reviewed the wording yet. Try it in a meeting you host before you rely on it.

## Turning it on

In a clone, commands are `npm run <command> -- …`, settings are in `.env` and data is in `data/`. Installed from npm, they are `agentvoice <command> …`, `~/.agentvoice/.env` and `~/.agentvoice/data/`.

1. Put `MEETING_LANGUAGE=es` (or `fr`, `de`, `pt`, `it`) in `.env`.
2. Run `npm run check`. It prints the consent line, the chat notice and the other lines to check in that language. Have someone who speaks it read them, against the recording and consent rules where you and the people you meet are. The wording is in `src/languages.ts`.
3. Choose an ElevenLabs voice that sounds right in that language (`ELEVENLABS_VOICE_ID`): most voices speak all five, some with an accent.
4. Restart the service, and the zoom-meeting channel, which reads the name's rules when it starts. The fixed lines are made again in the new language, which costs about what they cost the first time.

It is one language for every meeting the service joins. To go back to English, take the setting out and restart.

## What changes

- **Speech recognition:** Deepgram's multilingual Flux model, told to expect that language and English. Check its price on [Deepgram's pricing page](https://deepgram.com/pricing).
- **What Alex says:** the consent line, the goodbye, "one moment" and every answer are in that language, even to a question asked in English. Your coding session is asked to write its answers in it too. Your brief can stay in English.
- **The chat notice** is posted in that language, then in English.
- **Its camera** and **the minutes** are in that language, the minutes' headings too. The transcript's labels stay "Speaker" and "Alex".

## Speaking to it

English still works in every meeting. In the meeting's language, these do too:

| | A question | To make it leave | Never mind |
|---|---|---|---|
| Spanish | "Alex, ¿cuál es el presupuesto?" | "Alex, sal de la reunión" | "Alex, olvídalo" |
| French | "Alex, quel est le budget ?" | "Alex, quittez la réunion" | "Alex, laisse tomber" |
| German | "Alex, was ist das Budget?" | "Alex, bitte verlass das Meeting" | "Alex, vergiss es" |
| Portuguese | "Alex, qual é o orçamento?" | "Alex, saia da reunião" | "Alex, esquece" |
| Italian | "Alex, qual è il budget?" | "Alex, esci dalla riunione" | "Alex, lascia stare" |

And how it answers from then on ([Quiet, or in the chat](in-a-meeting.md#quiet-or-in-the-chat)), said with a pause after the name:

| | Stay quiet | Answer in the chat | Talk again |
|---|---|---|---|
| Spanish | "Alex, quédate en silencio" | "Alex, responde en el chat" | "Alex, puedes volver a hablar" |
| French | "Alex, restez silencieux" | "Alex, réponds dans le chat" | "Alex, vous pouvez reparler" |
| German | "Alex, bitte bleib still" | "Alex, antworte im Chat" | "Alex, du darfst wieder sprechen" |
| Portuguese | "Alex, fique em silêncio" | "Alex, responda no chat" | "Alex, pode voltar a falar" |
| Italian | "Alex, resta in silenzio" | "Alex, rispondi in chat" | "Alex, puoi parlare di nuovo" |

And jokes ([Hellos and jokes](in-a-meeting.md#hellos-and-jokes)); a hello or a goodbye by name gets one back in these languages too:

| | No jokes | Joke again |
|---|---|---|
| Spanish | "Alex, sin bromas" | "Alex, puedes volver a bromear" |
| French | "Alex, pas de blagues" | "Alex, vous pouvez plaisanter à nouveau" |
| German | "Alex, keine Witze" | "Alex, du darfst wieder scherzen" |
| Portuguese | "Alex, sem piadas" | "Alex, pode brincar de novo" |
| Italian | "Alex, niente battute" | "Alex, puoi scherzare di nuovo" |

The rules for English know its grammar. The rules for the others know where the name stands and a list of words that start a question or a request, so they miss more:

- **Say the name first, or last after a pause:** "Alex, ¿...?" or "¿Qué opinas, Alex?". With no pause after the name, a line that doesn't start with a word they know is taken as talk about Alex, and gets no answer.
- **Asking it to leave needs the same care as in English:** the name, then the request, and nothing after it. Some forms also tell of someone ("Alex quitte la réunion" is "Alex is leaving the meeting"), so they count only with a pause after the name. Removing Alex from the participant list always works.
- **[Action items](minutes-and-data.md#action-items)** work in every language: ask Alex to note one by name, with a pause after it: "Alex, anota ...", "Alex, notez ...", "Alex, notiere ...", "Alex, annota ...".
- If it misses a question, ask your coding session why Alex didn't answer, and say what was said when you report it.

## What stays in English only

- **Presenting slides.** With another language set, `SLIDES_PLATFORMS` is ignored, with a warning in the log.
- **[A raised hand](in-a-meeting.md#a-raised-hand).** With another language set, `RAISE_HAND` is ignored, with a warning in the log.
- **[Views of its own](in-a-meeting.md#views-of-its-own).** With another language set, `SHARE_VIEWS` is ignored, with a warning in the log.
- `npm run check-name` tries a name on English lines. With another language set, a name that is one of its everyday words ("Vale" in Spanish) is refused too.
- `npm run flux-probe` measures English clips.
