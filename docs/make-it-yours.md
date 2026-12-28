# Make it yours

Everything the assistant says about you, and everything it, your coding session and the meeting-assistant agent are told about you, comes from two places you own. No person or company is written into the code. These pages call the assistant Alex, its default name, and you, its owner, Sam.

Installed from npm, each `npm run <command> -- …` on this page is `agentvoice <command> …` (a file you name in it is found from the folder you run it in), and `.env` and `data/` are in your AgentVoice folder: `~/.agentvoice/.env` and `~/.agentvoice/data/`.

**`.env`: short values that go into sentences.**
- `OWNER_NAME` (required): your name as the assistant says it. "Hi everyone, I'm Alex, Sam's AI assistant. ... I can't agree to anything for Sam.", "Let me check that with Sam's notes.", the participant list ("Alex (Sam's AI assistant)") and the chat notice ("afterwards I send Sam a summary to keep"). There is no default: the service and the channel refuse to start without it, so no install ever introduces itself as someone else's assistant. The wording never uses a pronoun for you, so none needs setting.
- `OWNER_FULL_NAME` (optional, `OWNER_NAME` unless set): in the assistant's rules ("You are Alex, Sam Rivera's AI assistant") and the minutes ("the minutes of a meeting for Sam Rivera").
- `COMPANY_NAME` (optional): in the assistant's rules ("Sam works at Acme." when the profile has no About, and "a question about Acme or Sam's work"), as a word Deepgram listens out for, and as a plain-text label on the bot page. Every sentence that would use it is left out when it is unset. It is never in the consent line, the chat notice or the minutes.

Each is one line of letters, spaces, apostrophes, hyphens and dots, at most 60 characters, since they go into prompts and onto the bot page; `COMPANY_NAME` may also have digits, "&", commas and brackets ("Acme 3D", "Smith & Co", "Acme, Inc.", "Acme (UK)"), which the bot page escapes. Anything else stops the service at start-up, with the reason. An assistant named as you are called (`AGENT_NAME` is your first name) gets a warning: you are in every meeting it is in, so it would answer what people say to you.

**`profile.md`: prose about you and your work.** Copy `profile.example.md` to `profile.md`, which is gitignored, or point `PROFILE_FILE` at a file of your own elsewhere (a private repository, say). Without either, every section has its generic default; but a file `PROFILE_FILE` names that isn't there, or a profile that can't be read, stops the service and the channel at start-up, since it holds your Never share and Never open. It has six sections, each optional:

| Section | What goes in it | Who uses it | Without it |
| --- | --- | --- | --- |
| `## About` | One to three sentences of standing context | The spoken answers' rules (every answer), and `get_profile` | "Sam works at Acme." when `COMPANY_NAME` is set, else nothing |
| `## Hand to the session` | Which questions go to your session | The rules' hand-off line | "current work, repos, documents, decisions, plans, design detail, positioning or how it compares with other products" |
| `## Knowledge sources` | Paths, what each is for, and any rule for a source | The meeting-assistant agent and your session, through `get_profile` | The agent answers from the brief alone |
| `## Never share` | Standing rules on what is never said or posted | The spoken answers' rules, over the brief; the agent and your session, through `get_profile` | Their own rules only |
| `## Never open` | More paths the agent must never read | The agent, through `get_profile` | Its own rules only |
| `## Backlog` | Where a meeting's action items are registered, and any rule for it (with `ACTION_ITEMS` on: [Action items](minutes-and-data.md#action-items)) | Your session, through `get_profile` | The backlog the session already uses for your project, else it asks you |

Any other `## ` heading is ignored, with a warning at start-up, so a misspelt one is not silently lost; HTML comments are left out, so the example's notes can stay. The service builds the spoken answers' rules from the profile when it starts, so restart it after changing About, Hand to the session or Never share; `get_profile` reads the file again at every call. The spoken answers never see the knowledge sources or Never open: they come only from the brief and what your session added. They do get Never share, as rules that win over both: a question it covers is declined, and passed to you, even when the brief holds the answer. The rules are the model's to follow, not a filter, so keep what must never come out of the brief as well. Never share and Never open add to the agent's own rules (see [The meeting assistant](claude-code.md#the-meeting-assistant)), and can't loosen them.

`npm run check` prints your settings, the profile sections it found, the consent line and the chat notice, with and without slides, and the opening lines of the assistant's rules as a meeting will get them: read them before a meeting does.

### The voice

`ELEVENLABS_VOICE_ID` chooses the voice. In ElevenLabs' Voice Library, filter by Conversational and your language, and take an Infinity voice (marked ∞, which ElevenLabs says stays available) or one with a long notice period: other library voices can be withdrawn by whoever made them. Library voices need a paid ElevenLabs plan, and so does any business use. On the free plan, make a voice with Voice Design.

**Not a Default voice** (Sarah, George, Roger, Brian and 15 others). ElevenLabs says [they all expire on 31 December 2026](https://elevenlabs.io/docs/help-center/product/voices/my-voices/what-are-default-voices). Once one has gone, Alex can still greet a meeting, from the audio it keeps, but not answer in it. `npm run check` and the service's log say if yours is one of them, and which voice ElevenLabs suggests instead.

Four more settings in `.env` change how it speaks, once you restart the service:

- `VOICE_MODEL`: `flash` (Eleven Flash v2.5, unless you set another) or `v4-turbo` (Eleven v4 Turbo), below.
- `VOICE_EXPRESSIONS`: 0 for no chuckles or other expressions. v4 Turbo only, below.
- `VOICE_SPEED`: 0.7 (slow) to 1.2 (fast). 1 is the voice's usual pace. Flash only.
- `VOICE_STABILITY`: 0 to 1. Lower is livelier, higher is more even.

With one of them set, ElevenLabs may use its own defaults for the rest, rather than what you saved for the voice in your account, so listen to it before a meeting does. A value outside the range is ignored, with a warning in the log.

**Trying v4 Turbo.** ElevenLabs recommends v4 Turbo for the most expressive live speech, and publishes the same speed and price for it as for Flash. AgentVoice's support for it follows ElevenLabs' documentation and has been tested with a stand-in only, so try it before a meeting that matters:

1. Run `npm run check` with Flash and note how long the first sound took, on the ElevenLabs line.
2. Set `VOICE_MODEL=v4-turbo` in `.env` and run `npm run check` again, a few times: it speaks through v4 Turbo, or says why it can't.
3. Restart the service, which makes the fixed lines again in the new voice, and ask Alex a few questions in a test meeting you host. Compare the sound, and `voice` in the log's `[timing]` lines.
4. To go back, take the line out and restart.

Two things differ. v4 Turbo has no speed setting. And it isn't told what Alex said just before, so each sentence starts afresh, where Flash carries on from the last one.

**Expressions, with v4 Turbo.** Alex's voice can chuckle, laugh, or sound surprised, curious, thoughtful, excited, sympathetic or reassuring. Claude chooses one as it writes an answer, seldom, and Alex uses at most one in an answer.

- It laughs only when jokes are allowed ([Hellos and jokes](in-a-meeting.md#hellos-and-jokes)), at most once a minute, and is told never to laugh at a person or in serious talk.
- Only these eight work. Nobody in the meeting can make its voice do anything else, and the transcript, the chat and the minutes never show them.
- They are in Alex's own answers alone: not in your coding session's answers, the slides or the fixed lines.
- ElevenLabs says that some land less well with some voices, so listen in a test meeting: ask Alex for a joke, or tease it by name. A calm, professional voice may not laugh convincingly.
- `VOICE_EXPRESSIONS=0` in `.env` turns them off (restart the service).

### The consent line

The consent wording (`src/consent.ts`) is fixed apart from the names in it: it says the assistant is an AI, that it is transcribing, that it can agree to nothing, and how to make it leave. A meeting with slides has a consent line and a chat notice of its own, which also say it has slides to present: the consent line says how to start them, and the chat notice how to pause them. Whoever runs the assistant is responsible for it being right under the recording and consent rules where they and the people they meet are.

## The bot page

The bot's camera in the meeting is `public/agent.html`: the assistant's name, "Sam's AI assistant", your company as plain text when `COMPANY_NAME` is set, a "Transcribing" badge, and a wave while it speaks. It uses the system's fonts and embeds nothing. Should a placeholder ever go unfilled, the page shows plain text in its place, such as "AI assistant", never `{{owner}}`. To show a page of your own, set `AGENT_PAGE_FILE` to it (kept out of this repository, in `data/` or a private one). The server fills in `{{name}}`, `{{owner}}` and `{{company}}`, HTML-escaped. It reads the page once, when it starts, and serves that copy, so restart the service after changing it; a page moved or edited meanwhile changes nothing until then. The contract a page of your own keeps:
- it imports `startAgent` from `/agent.js` and calls it: that streams the meeting's audio to the service and plays the assistant's voice (the public port serves the page, `/agent.js` and `/pcm-worklet.js`, nothing else);
- it says "AI" in its visible text, as the consent line, the chat notice and the participant list do.

The service checks both when it starts, and refuses a page that breaks either; `npm run check` checks it too. Start from a copy of `public/agent.html`; if yours was copied from 0.4.0 or earlier, take over the `?preview=` lines at its end, which now draw the page's own states only. The public port never says why a request failed, so a page's path never reaches the meeting or the internet.

`startAgent({ onState })` tells the page what to show, which `public/agent.html` writes at the bottom of the page:
- `'listening'`, also while Alex is paused because someone talks over it;
- `'thinking'`, while Alex works on an answer, or waits for your session's (the default page shows "Thinking…");
- `'go ahead'`, while the next thing anyone says goes to Alex without its name: after just "Alex?", or an answer that ended on a question ("Go ahead, I'm listening.");
- `'raised hand'`, with `RAISE_HAND` on or `SHARE_VIEWS=hand`, while Alex's hand is raised ([A raised hand](in-a-meeting.md#a-raised-hand)). `onState`'s second argument is then what it is about ("the launch date"), or `''`: words from the question, so set them as text, never as HTML;
- `'staying quiet'` and `'answering in the chat'`, once someone has asked Alex for that ([Quiet, or in the chat](in-a-meeting.md#quiet-or-in-the-chat)), while it does none of the above. A page of your own that doesn't know them should show something for them, so the meeting can see why Alex says nothing;
- `'taking questions'`, in a presentation, while Alex waits for questions after "Any questions so far?" or a follow-up after an answer: anyone can then ask without its name (the default page shows "Any questions? Just ask.");
- `'speaking'`, while Alex's voice plays;
- `'reconnecting'`: the page's connection to the service dropped, and `agent.js` is getting it back by itself (the default page shows "Reconnecting…"). Alex's voice the page already had plays on meanwhile, as `'speaking'`;
- `'disconnected'`: it has stopped trying, because the meeting's session is over or the connection didn't come back within 75 seconds;
- `'error: '` followed by fixed words, while Alex is not speaking and the connection is up: "couldn't answer that" (until Alex speaks again or takes another question), "can't hear the meeting" (until speech recognition is back), or "can't start" (the meeting's session could not start, and `'disconnected'` follows).

A page must never reload or navigate, on `'disconnected'` or anything else: `agent.js` reconnects by itself, and a page loaded again has lost the secret that lets it back into the meeting, so the bot would leave the call about a minute later.
