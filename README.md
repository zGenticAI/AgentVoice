# agent-voice

[![M8ven Score](https://m8ven.ai/badge/mcp/zgenticai-agentvoice-16488l?v=197a9936ef5ef1c6d7dddad2f6056696)](https://m8ven.ai/mcp/zgenticai-agentvoice-16488l?s=readme)

A self-hosted AI meeting assistant. It joins your Zoom, Google Meet and Microsoft Teams meetings as a voice participant, says that it is an AI, and answers questions people ask it by name. It answers quick questions itself, from a brief you prepare for the meeting. It hands deeper ones to your own coding session (Claude Code, Codex or OpenCode), which can look through your notes and documents, and then speaks the answer. After the meeting, it writes the minutes.

It runs on your own computer, with your own accounts at the services it uses. Nothing is hosted for you.

This is an early release (0.9): expect rough edges, and read [Responsible use](#responsible-use-consent-and-the-law) before you send it into a meeting.

## How it works

```
Zoom, Meet or Teams meeting
   ⇅ Recall.ai bot: joins as a participant, and shows the bot page as its camera
bot page ⇄ your tunnel (public HTTPS) ⇄ voice service (this repository, on your computer)
                                           ├─ Deepgram Flux     speech to text, end of turn
                                           ├─ Claude            fast spoken answers, from the brief
                                           ├─ ElevenLabs Flash  the assistant's voice
                                           ├─ Claude            the minutes, after the meeting
                                           └─ zoom-meeting channel ⇄ your Claude Code, Codex or OpenCode session ⇄ its model
```

The assistant is called Alex unless you choose another name, and introduces itself as your assistant. This README says Alex, and Sam for you, its owner.

- **Joining.** You send Alex into a meeting with `npm run join -- <link>` (`agentvoice join <link>` from npm), or by asking your coding session. A Recall.ai bot joins as a guest called "Alex (Sam's AI assistant)". Its camera is a web page served by your computer, which streams the meeting's audio to the voice service and plays Alex's voice. For Teams meetings, a [bot of its own](docs/teams-bot.md) that runs on your computer can join instead, without Recall.ai.
- **Telling the meeting.** As it joins, Alex says that it is an AI assistant, that it is transcribing, that it can't agree to anything for you, and how to make it leave. It also posts a notice in the meeting chat: that it is an AI assistant transcribing the meeting, that it sends you a summary, that it keeps no recording of the meeting, how long it keeps its transcripts, and how to make it leave.
- **Answering.** Alex answers when a line is said to it by name and asks something ("Alex, what's the timeline?"), and, right after it has asked something or someone has said just "Alex?", the next thing said. It doesn't answer talk about it ("I asked Alex yesterday"), thanks or side conversation.
- **Two tiers.** The fast tier is Claude with the brief and the recent transcript, and answers in a second or two. When a question needs more (current work, documents, decisions), Alex says it is checking and hands the question to your coding session through an MCP channel. The session's meeting-assistant agent, started when the session sends Alex in, looks in the sources you allow and replies, and Alex speaks the answer. When no meeting-assistant is running, Claude Code takes a question in the session itself, and so does OpenCode once it knows which session is yours; Codex takes them only through the meeting-assistant.
- **Speaking up.** With `SHARE_VIEWS` on, your coding session also follows the conversation, and when it judges it has something worth hearing, has Alex raise its hand for it, or say it at a pause ([Views of its own](docs/in-a-meeting.md#views-of-its-own)). Off unless you set it: Alex speaks only when asked.
- **Leaving.** "Alex, please leave" makes it leave at once and delete its own transcript and minutes of that meeting (in `data/`), and so does removing it from the participant list. Copies already handed to your coding session stay there (see [Where meeting data goes](#where-meeting-data-goes)). "Alex, never mind" only stops it talking.
- **Network drops.** If the bot page's connection or speech recognition drops for a moment, it reconnects by itself and the meeting goes on, with the same transcript. What is said while the page is away isn't heard: ask again once it is back. If the page isn't back within a minute, Alex leaves the call (see [If the connection drops](docs/in-a-meeting.md#if-the-connection-drops)).
- **Presenting.** Sent in with slides you prepared (`npm run join -- <link> --slides <script>`), Alex shares them as its screen when someone says "Alex, start the presentation", and says your script over them, word for word, stopping for questions and carrying on where it was. It never makes up narration. Presenting is off on each platform until you have run the share test there and turned it on, except with a [Teams bot of its own](docs/teams-bot.md), which needs neither (see [Presenting slides](docs/presenting.md)).
- **Minutes.** When the meeting ends, Claude writes minutes from the transcript (a summary, decisions, action items and open questions), and your session sends them to you (Codex, when you next write to it). With `ACTION_ITEMS` on, it also registers the action items in your backlog ([Action items](docs/minutes-and-data.md#action-items)).

`AGENT_MODEL` in `.env` chooses the Claude model for the spoken answers (Sonnet 5.5 unless set), and `MINUTES_MODEL` the one for the minutes (the same unless set). `MODEL_PROVIDER` has another service's model do both: OpenAI, Azure OpenAI, Gemini, Groq, Mistral and others, or a model on your own computer ([Choosing the model](docs/models.md)).

## What you need

- **A Mac or a Linux computer** with Node.js 24 or later, which stays on during your meetings: your own PC, or a server ([Where to run it](docs/deployment.md)). `npm install` takes about 175 MB, 73 MB of it pdf.js and a native canvas library for preparing slide decks; `npm install --omit=optional` leaves the canvas out if you never will.
- **Accounts and API keys** at Anthropic (the Claude API; or [another model provider](docs/models.md)), Deepgram (speech to text), ElevenLabs (the voice: [which one to pick](docs/make-it-yours.md#the-voice)) and Recall.ai (the meeting bot). Only for Teams meetings, a [bot of its own](docs/teams-bot.md) on your computer can take Recall.ai's place, with an Azure resource of yours.
- **A public HTTPS address that tunnels to your computer,** from which the meeting bot loads its page. For a start, the service can open a free Cloudflare quick tunnel by itself, with no account and no domain ([the automatic tunnel](docs/setup.md#the-automatic-tunnel)). For meetings that matter, set up a permanent one, for example with Cloudflare Tunnel and a domain of yours. A server with a domain name needs no tunnel, and neither does a [Teams bot of its own](docs/teams-bot.md), if you use only Teams.
- **For the deep tier, a coding session,** one of these. Without one, Alex answers from the brief alone.
  - **Claude Code,** signed in with a claude.ai account or a Claude Console API key. The link to your session is a Claude Code channel, which is a research preview: it needs a development flag, and isn't available when Claude Code runs on Amazon Bedrock, Google Cloud or Microsoft Foundry. On claude.ai Team and Enterprise plans, an Owner must first enable channels for the organisation. See [Claude Code's channels documentation](https://code.claude.com/docs/en/channels).
  - **Codex CLI** 0.171.0 or later, pull only: no events, and questions only through its meeting-assistant agent, whose shell is off unless you turn it on, so it answers from the brief and not from your files. See [Codex](docs/codex.md).
  - **OpenCode** 2.3.2 or later, the V2 line (`@opencode/cli`). It can answer while nobody is at the screen, until you stop its background service. See [OpenCode](docs/opencode.md).
- **Meetings in English, or one other language you choose.** `MEETING_LANGUAGE` takes Spanish, French, German, Portuguese or Italian, each heard along with English. It has not been tried in a real meeting: see [Meetings in another language](docs/languages.md).
- Optionally, with Claude Code only, its Telegram plugin, with its channel loaded in the same session, to send Alex into a meeting from your phone, with slides if you want, and steer them.

## Where to run it

You host the service yourself, in one of two ways. The meeting bot runs at Recall.ai, and loads its page from your service over HTTPS. For Teams meetings it can run beside your service instead, with no public address ([A Teams bot of your own](docs/teams-bot.md)).

| | On your own PC | On a server |
| --- | --- | --- |
| **For** | Trying it out, and one person's meetings | Meetings that matter, and Alex there when your PC is off |
| **Public address** | A tunnel: one the service opens by itself, or a permanent one of yours | Your domain name, with Caddy or nginx in front of the service |
| **`PUBLIC_URL`** | Empty, after `agentvoice tunnel`; or your tunnel's address | `https://assistant.example.com` |
| **Your coding session** | On the PC | On the server too, with the work it answers from |

[Where to run it](docs/deployment.md) has the setup and the settings for each, step by step, and how to move from one to the other. The Quick start below is for your own PC.

## Costs

You pay each service directly, on your own account. What uses it:

| Service | Billed for | What uses it |
| --- | --- | --- |
| Recall.ai | bot time | the time the bot spends in each meeting |
| Microsoft (Azure Communication Services), only with [`TEAMS_BOT=own`](docs/teams-bot.md) | call minutes | the time that bot spends in each Teams meeting, in Recall.ai's place |
| Deepgram | streamed audio | all of the meeting's audio while Alex is in it |
| Anthropic (Claude API), or the [model provider you choose](docs/models.md) | tokens | each answer (the rules, the brief and up to about 12,000 characters of transcript, with Claude, the rules and brief are cached for an hour, which costs twice the usual input price to store and a small part of it to read again; in a meeting with slides, also the outline, up to 8,000 characters, cached with them, and the slide on screen, up to 6,000), a short call when someone may be joking with Alex (unless `HUMOUR` is off) or when people have talked on before your session's answer comes, with `RAISE_HAND` on the checks for [a raised hand](docs/in-a-meeting.md#a-raised-hand), with `SHARE_VIEWS` on a short one before a view when people have talked on, and one call per meeting for the minutes |
| ElevenLabs | characters spoken | Alex's answers, and every sentence of a script each time Alex presents it (up to 40,000 characters a script). Its fixed lines (the consent line, "let me check" and so on, and the slides' own once presenting is on) are made once per voice and kept. |
| Your coding session (Claude Code, Codex or OpenCode) | your plan's usage, or API tokens at the provider of the model it uses | writing the brief; for a meeting started with `npm run join` or `agentvoice join`, answering its questions (in Claude Code, every session with the channel loaded gets them until one replies; not in Codex); when the session sends Alex in, the meeting-assistant agent, which runs for the whole meeting (it waits for questions, answers them, and reads the transcript and your sources when it is quiet; with `SHARE_VIEWS` on, it also takes a turn on what was said about every half minute while people talk); and, after the meeting, reading the transcript and the minutes. In OpenCode, each question or event posted into your session starts a turn, also while you are away |

See each provider's pricing page for the current rates. `MAX_MEETINGS` (3 at once unless set) and `MAX_MEETING_MINUTES` (180 unless set) limit what a stray bot can cost, and the bot leaves by itself when nobody else joins within 5 minutes, when everyone else has left, or after 15 minutes of silence (up to 60 in a meeting with slides, whose script sets it). Set a spending limit at each provider as well (see [Limits on cost](docs/security.md#limits-on-cost)).

## Quick start

Two ways, the same assistant: install it from npm, or clone the repository. From npm, it is one command, `agentvoice`, and your settings and data are in a folder of your own, `~/.agentvoice`. In a clone, they are in the clone, and you run its npm scripts.

### From npm

You need Node.js 24 or later and npm 11 or 12. Install it as yourself, never with `sudo`: with a system-wide Node, use a version manager (such as nvm, fnm or Volta) or an npm prefix in your home folder.

```bash
npm install -g @zgentic/agentvoice
agentvoice init
```

npm 11 says that esbuild's install script is "not yet covered by allowScripts", and npm 12 doesn't run it: either way is fine, AgentVoice doesn't need it.

`agentvoice init` makes your AgentVoice folder, `~/.agentvoice`, which only you can open: `.env` (readable only by you), `profile.md` and the shared brief `data/brief.md` from the examples, and `briefs/`. It never overwrites a file. To keep that folder somewhere else, set `AGENTVOICE_HOME` to its absolute path (or one starting with `~/`) in your shell's profile before `agentvoice init`: `agentvoice service install` and `agentvoice setup` write it into the service and your coding client's config themselves.

1. **In `~/.agentvoice/.env`, set:**
   - `OWNER_NAME`: your name, as Alex says it.
   - The keys: `ANTHROPIC_API_KEY` (or [another model's](docs/models.md)), `DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY` with `ELEVENLABS_VOICE_ID`, and `RECALL_API_KEY` with `RECALL_REGION`, your Recall account's region.
   - `PUBLIC_URL`: your tunnel's address, such as `https://assistant.example.com`, with the tunnel pointed at `http://127.0.0.1:8787`. **No tunnel?** Leave it empty and run `agentvoice tunnel` once: the service then opens [a free one](docs/setup.md#the-automatic-tunnel) by itself each time it starts.
   - **Only Teams meetings?** With a [Teams bot of its own](docs/teams-bot.md), leave the Recall settings and `PUBLIC_URL` empty, and follow that page instead.
2. **Edit `~/.agentvoice/profile.md`:** a sentence or two about you, which questions go to your session, where it may look, and what must never be shared.
3. **Run `agentvoice check`.** It checks your settings, prints what Alex will say, and tries the model's, Deepgram's and ElevenLabs' keys. The Recall key is first used when Alex joins a meeting.
4. **Start the service** with `agentvoice start`, or with `agentvoice service install` to keep it running as a launchd or systemd service. Then, from outside your network (a phone with Wi-Fi off, say), open your `PUBLIC_URL` followed by `/health`: it has to show `{"ok":true}`, or the meeting bot can't reach its page. A test from your own network can pass when the bot can't. (With the automatic tunnel, the service checks this itself before each join.)
5. **Write the brief** for the meeting: what Alex may say, and what it must not, in `~/.agentvoice/data/brief.md`, which `agentvoice init` made from the example, readable only by you. Fill it in, or have your coding session write it (see below). That is the shared brief, for every meeting without one of its own.
6. **Send Alex into a meeting.** If the meeting has a waiting room, admit it from there.
   ```bash
   agentvoice join "https://us06web.zoom.us/j/123456789?pwd=..."
   ```
   To give the meeting a brief of its own instead, add `--brief` and its file: `agentvoice join "<link>" --brief ~/.agentvoice/briefs/acme.md` (a path from the folder you run it in). That meeting answers from it, and no other meeting sees it.

`agentvoice --help` lists every command, and `agentvoice help <command>` its options.

### From a clone

Clone the repository and set it up:

```bash
git clone https://github.com/zGenticAI/AgentVoice.git
cd AgentVoice
npm install
install -m 600 .env.example .env
install -m 600 profile.example.md profile.md
```

1. **In `.env`, set:**
   - `OWNER_NAME`: your name, as Alex says it.
   - The keys: `ANTHROPIC_API_KEY` (or [another model's](docs/models.md)), `DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY` with `ELEVENLABS_VOICE_ID`, and `RECALL_API_KEY` with `RECALL_REGION`, your Recall account's region.
   - `PUBLIC_URL`: your tunnel's address, such as `https://assistant.example.com`, with the tunnel pointed at `http://127.0.0.1:8787`. **No tunnel?** Leave it empty and run `npm run tunnel` once: the service then opens [a free one](docs/setup.md#the-automatic-tunnel) by itself each time it starts.
   - **Only Teams meetings?** With a [Teams bot of its own](docs/teams-bot.md), leave the Recall settings and `PUBLIC_URL` empty, and follow that page instead.
2. **Edit `profile.md`:** a sentence or two about you, which questions go to your session, where it may look, and what must never be shared.
3. **Run `npm run check`.** It checks your settings, prints what Alex will say, and tries the model's, Deepgram's and ElevenLabs' keys. The Recall key is first used when Alex joins a meeting.
4. **Start the service** with `npm start`, or with `scripts/install-service.sh` to keep it running as a launchd or systemd service. Then, from outside your network (a phone with Wi-Fi off, say), open your `PUBLIC_URL` followed by `/health`: it has to show `{"ok":true}`, or the meeting bot can't reach its page. A test from your own network can pass when the bot can't. (With the automatic tunnel, the service checks this itself before each join.)
5. **Write the brief** for the meeting: what Alex may say, and what it must not. Copy the example with `install -m 600 brief.example.md data/brief.md`, so that only you can read it, and fill it in, or have your coding session write it (see below). That is the shared brief, for every meeting without one of its own.
6. **Send Alex into a meeting.** If the meeting has a waiting room, admit it from there.
   ```bash
   npm run join -- "https://us06web.zoom.us/j/123456789?pwd=..."
   ```
   To give the meeting a brief of its own instead, add `--brief` and its file: `npm run join -- "<link>" --brief briefs/acme.md`. That meeting answers from it, and no other meeting sees it. `briefs/` is gitignored, or keep them outside this folder.

[Setting it up](docs/setup.md) has every step in full, both ways, with a tunnel example.

### Upgrading

From npm: `npm install -g @zgentic/agentvoice@latest`, then run `agentvoice service install` again (it restarts the service on the new version) and `agentvoice setup <client>` again in your session folder (it refreshes the files it wrote there, and stops, saying why, at a file you changed). With Homebrew's Node, `brew upgrade node` needs neither. After switching to another Node (nvm keeps a prefix per version), install AgentVoice there first, then run both again. An upgrade never touches your AgentVoice folder.

In a clone: `git pull` and `npm install` (if you changed a committed file, such as the shell switch in `.codex/agents/meeting-assistant.toml`, run `git stash` before the pull and `git stash pop` after it), then run again the scripts you installed with: `scripts/install-service.sh`, `scripts/install-channel.sh` (Claude Code), `scripts/install-opencode.sh`. Coming from 0.4.0 or earlier with Claude Code, add `mcp__zoom-meeting__get_meeting_record` to the allow list in your `.claude/settings.local.json` ([Your Claude Code session](docs/claude-code.md)).

If you start the service yourself, with `agentvoice start` or `npm start`, stop it and start it again instead of running the service's setup.

Then, either way, restart your coding session between meetings: a session left open keeps the old version's channel. With OpenCode, restart its background service instead (`opencode service stop`, then `opencode service start`), since closing OpenCode leaves the channel running. The [changelog](CHANGELOG.md) says what else a version asks of you.

### Uninstalling

From npm: `agentvoice service uninstall` if you installed the service, then `npm uninstall -g @zgentic/agentvoice`. `~/.agentvoice`, with your settings, transcripts and minutes, stays until you delete it, and so does each session folder `agentvoice setup` made.

## In a meeting

| Say | What happens |
| --- | --- |
| "Alex, what's the timeline?" | It answers, from the brief or after checking with your session. |
| "Alex, never mind" or "Alex, stop" | It stops talking, and drops the question. |
| "Alex, what does it cost per seat?" | It says the main point, and posts the figures in the chat with where they came from, such as "From Sam's brief for this meeting." ([Details in the chat](docs/in-a-meeting.md#details-in-the-chat)). |
| "Alex, what do you think?" | About your work, it asks your session, and gives a view and the reason. It is Alex's view, never yours ([What Alex thinks](docs/in-a-meeting.md#what-alex-thinks)). |
| "Alex, take an action item: Priya sends the pricing by Friday" (with `ACTION_ITEMS` on) | It says it has noted it. After the meeting, your session registers it in your backlog ([Action items](docs/minutes-and-data.md#action-items)). |
| "Alex, stay quiet" | It answers nothing asked aloud until someone says "Alex, you can talk again". Its camera says so ([Quiet, or in the chat](docs/in-a-meeting.md#quiet-or-in-the-chat)). |
| "Alex, answer in the chat" | It answers in the meeting chat, not aloud, until someone says "Alex, you can talk again". |
| "Hi, Alex." or "Bye, Alex." | It says hello or goodbye back. |
| "Alex, you're hired!" | It may say one light line back. It never starts a joke. "Alex, no jokes", or the line "Humour: off" in the brief, turns that off ([Hellos and jokes](docs/in-a-meeting.md#hellos-and-jokes)). |
| A question to the room that nobody answers (with `RAISE_HAND` on) | It raises its hand on its camera and in the chat, if your brief has the answer. "Go ahead, Alex" gets it ([A raised hand](docs/in-a-meeting.md#a-raised-hand)). |
| "Alex, only speak when we ask" (with `SHARE_VIEWS` on) | It offers no more views of its own in that meeting, and goes on answering ([Views of its own](docs/in-a-meeting.md#views-of-its-own)). |
| A question with a pause in it, or two in a row | It reads them together, and answers all of it. |
| Talking over it while it answers | It pauses at once. It stops for real words, and carries on for "mm-hm", "yeah", "okay" or a cough. Over "let me check", it stops that line only and still brings the answer. It can be talked over until the bot page has played the end of the answer. The transcript keeps only the words the meeting heard, ending in "(cut off)". |
| Moving on while it checks with your session | When the answer comes, it reads what was said meanwhile. It then says the answer, posts it in the chat, or lets it go if someone has given it. |
| "Alex, please leave" | It says goodbye and leaves. It deletes its transcript of the meeting (in `data/`, or `~/.agentvoice/data/` from npm), and writes no minutes. |
| Removing it from the participant list | The same as "Alex, please leave", once Recall confirms the removal. |
| "Alex, start the presentation" (in a meeting it has slides for) | It shares its slides and presents them. "Alex, next slide", "go back", "go to slide 5", "walk us through it", "present the backup slides", "pause", "carry on" and "stop presenting" steer it ([When Alex presents](docs/in-a-meeting.md#when-alex-presents)). |

When Alex isn't sure a line was said to it, it stays quiet: say its name again. To find out why it didn't answer something, ask your coding session "why didn't Alex answer that?" while the meeting is on: its `why_not_answered` tool says what Alex did with each of the latest lines, and why. [In a meeting](docs/in-a-meeting.md) has the exact rules, and what to check when it doesn't answer.

## Linking your coding session

From npm, your coding session starts in a folder of its own, which `agentvoice setup` makes: a new, empty folder (or one it made before), never your AgentVoice folder or one of your projects, since that folder is what the meeting-assistant can reach. With Claude Code:
```bash
mkdir -p ~/agentvoice-session && cd ~/agentvoice-session && agentvoice setup claude-code
```
It writes the floor and the meeting-assistant agent into that folder, allows the agent its channel tools, and registers the channel for that folder only. Before a meeting, start Claude Code there with the same command as in step 2 below, then go on from step 3. For Codex or OpenCode, run `agentvoice setup codex` or `agentvoice setup opencode` instead, Codex's in a folder of its own, and read the client's page first: [Codex](docs/codex.md) or [OpenCode](docs/opencode.md).

From a clone, with Claude Code:
1. Register the channel once with `scripts/install-channel.sh`. It is registered for this folder only, so start Claude Code here.
2. Before a meeting, start Claude Code in this folder with the channel loaded, or resume a session with it (add `--resume`):
   ```bash
   claude --dangerously-load-development-channels server:zoom-meeting
   ```
3. Ask the session to "prepare Alex for my meeting with ...". It writes the brief. When the session then sends Alex in, it gives that meeting the brief for itself alone.
4. Allow the meeting-assistant agent's tools, and the folders it may read, in `.claude/settings.local.json` (see [The meeting assistant](docs/claude-code.md#the-meeting-assistant)).

During the meeting, the questions that the brief can't answer reach the session, and Alex speaks the reply. When the session sent Alex in ("Alex, join this meeting: <link>"), its meeting-assistant agent answers them in the background; for a meeting started with `npm run join`, they arrive in the session itself. Afterwards, the session sends you the minutes. [Your Claude Code session](docs/claude-code.md) has the details, the permissions and the safety rules.

Codex and OpenCode use the same channel and meeting-assistant, registered by files committed in this folder (`.codex/`, and `opencode.json` with `.opencode/`). Run `scripts/install-codex.sh` or `scripts/install-opencode.sh`, start the client in this folder, and read its page first, for what differs and the risks: [Codex](docs/codex.md) or [OpenCode](docs/opencode.md).

## Make it yours

- **You and your company:** `OWNER_NAME`, `OWNER_FULL_NAME` and `COMPANY_NAME` in `.env`. No person or company is written into the code.
- **Your profile:** `profile.md`. It holds standing context about you, which questions go to your session, your knowledge sources, and what must never be shared or opened.
- **The assistant's name:** `AGENT_NAME`, Alex unless set. Not every name works: [Choosing the assistant's name](docs/choosing-a-name.md) says which do, and `npm run check-name` tries one on about 1,900 sample meeting lines.
- **The bot page:** the assistant's camera in the meeting. It is a plain page by default, and `AGENT_PAGE_FILE` serves one of your own.

The consent wording isn't a setting. Whatever its name, the assistant says that it is an AI, that it is transcribing, that it can't agree to anything for you and how to make it leave, and posts a chat notice that it is an AI assistant transcribing the meeting, with how to make it leave. Its participant-list name and its page show "AI". See [Make it yours](docs/make-it-yours.md).

## Responsible use, consent and the law

This is not legal advice. You run the assistant, so it is up to you to use it lawfully, wherever you and the people you meet are.

- **Recording.** Alex transcribes everything said while it is in a meeting, through outside services, live. Some places require the consent of everyone in a conversation to record or listen in on it (California and several other US states, and some countries); others require one party's. In the US, lawsuits have argued that AI notetakers which transcribe a call live are listening in on it. If you aren't in the meeting yourself, your own consent may not count at all.
- **Telling people.** The consent line and the chat notice are notices: on their own, they may not count as consent. They reach the people in the meeting when Alex joins. People who join later don't hear the consent line, and people who dial in by phone don't see the chat. The notice speaks for Alex's own copies: unless your ElevenLabs account has zero retention and you set `ELEVENLABS_ZERO_RETENTION=true`, ElevenLabs keeps what Alex says (see the table below). Tell people before the meeting, in the invitation, and give them a way to say no.
- **Data protection.** Where the GDPR or the UK GDPR applies, you (or your company) are usually the controller of what Alex records.
  - Recall.ai (or Microsoft, with a [Teams bot of its own](docs/teams-bot.md)), Deepgram, ElevenLabs, the Anthropic API (or the [model provider you choose](docs/models.md#where-the-meetings-words-go) instead), your tunnel provider and your hosting provider, if you use one, can process it for you as your processors, but only where a data processing agreement covers your account. Check that you have one with each: some include it in their terms, others you sign or ask for. The automatic tunnel has no account, so no agreement covers it: where you need one, use a tunnel of your own account.
  - Your Claude Code session is another matter. On an individual claude.ai plan (Pro, Max or Ultra), Anthropic's consumer terms apply to it, and Anthropic isn't your processor for what it reads: use a Team, Enterprise or Console account where this matters. With Codex or OpenCode, the same question goes to the provider of the model each one uses: check its terms.
  - Telegram, if you use it, is not your processor at all: don't send minutes there where the GDPR applies.
  - You need a lawful basis, and you must give people a privacy notice, before the meeting (in the invitation, say): who you are, why you record, which services get what and where they are, how long it is kept, and their rights. [Where meeting data goes](#where-meeting-data-goes) lists the services.
  - Most of these services are in the US, so check each one's transfer basis (such as the EU-US Data Privacy Framework, or standard contractual clauses). Recall offers an EU region (`RECALL_REGION=eu-central-1`).
  - Recording meetings as a matter of course, of staff especially, is likely to need a data protection impact assessment, and in some countries the agreement of a works council.
- **AI disclosure.** People must know when they are talking to an AI. Under the EU AI Act's transparency rules (Article 50), from 2 August 2026, AI systems that talk with people must be designed to tell them so, unless it is obvious, and it requires AI-generated audio to be marked as such: the voice provider's own marking may not cover you, so check whether that rule applies to you too. It is honest everywhere. That is why the disclosure is always there: in the consent line, the chat notice, the participant-list name and the bot page.
- **Leaving.** Anyone can make Alex leave with "Alex, please leave", which also deletes its own transcript and minutes (in `data/`). What was already passed to your coding session or to the services stays there. Don't work around it.
- **When not to use it.** Don't send it into privileged meetings, such as legal advice: passing them to outside services can waive privilege, even when everyone agrees. Don't send it into meetings where recording isn't allowed, or that are confidential (medical matters, HR, board meetings), unless everyone has agreed and you have checked that their agreement is enough: an employee's agreement often isn't, and health data needs explicit consent or another legal basis. Meetings that other organisations host may have their own rules, and some block bots and guests.
- **The speaker probe.** `SPEAKER_PROBE` and `npm run join -- "<link>" --speaker-probe` are for test meetings whose participants have agreed beforehand to a test of who-is-speaking detection: the consent line and the chat notice don't mention it, and while it runs their display names and speaking reach your computer through the tunnel. See [Measuring who is speaking](docs/speaker-probe.md).
- **The share test.** `npm run join -- "<link>" --share-test` is for a test meeting you host: Alex shares a test page as its screen, step by step, and asks you what you see and hear. The page shows nothing of the meeting. See [Testing a screen share](docs/share-test.md).
- **Not a person.** Use a voice made for others to use, from ElevenLabs' library or its Voice Design. Never clone a real person's voice without their consent. Alex can't agree to anything for you, and says so. Its answers come from an AI model, Claude unless you choose another, and can be wrong.

## Where meeting data goes

| Where | What reaches it | How long it stays |
| --- | --- | --- |
| Recall.ai | Everything the bot gets in the meeting, live: its audio and video (shared screens included), the participant list and the chat. Every chat message Alex posts. The bot's record: its meeting link, name and status, and the bot page's address, which holds the meeting's key and page token, both made for that meeting alone. With `CHAT_QUESTIONS` on, it also sends the service every chat message the bot can read, with who sent it. With `SPEAKER_NAMES` on for the meeting's platform, or `SPEAKER_PROBE` for a test meeting joined with `--speaker-probe`, it also sends the service the participants' join, leave, rename and speaking events, with their display names and platform ids, and the bot's record holds the address they go to, with a token of that meeting's own. In a share test, the bot's record also holds the test page's address, with a token of that share's own. While Alex presents slides, the bot's browser shows them, anyone with access to your Recall dashboard can watch them through Remote DevTools, and the bot's record keeps the slides page's address, with a token that dies when the share stops. | No recording is stored: the bots use zero data retention, and when a bot's session ends, the service also asks Recall to delete its media. With zero data retention it keeps none of the participant events after the meeting. The bot's record stays in your Recall account. |
| Microsoft (Azure), only with [`TEAMS_BOT=own`](docs/teams-bot.md), and for Teams meetings in Recall.ai's place | Alex's voice, picture, slides and chat messages, a guest identity for each meeting in your Azure resource, and the usage data of Microsoft's calling kit. The meeting itself is Microsoft's already: with `CHAT_QUESTIONS` on, the service reads its chat messages from Azure, and with `SPEAKER_NAMES` the kit tells it who is there and who is speaking, on the computer the service runs on. | The identity is deleted as Alex leaves, unless the service is killed first. The chat stays in Teams, with [a copy of Alex's last message](docs/teams-bot.md#what-microsoft-gets-and-keeps) in your resource's region. Otherwise, Microsoft's terms. |
| Deepgram | The meeting's audio, live, for speech to text, and with it the words to listen out for: Alex's name, your name, your company, and `DEEPGRAM_KEYTERMS`. | The stream opts out of Deepgram's model improvement programme. Otherwise, Deepgram's terms. |
| Anthropic (Claude API), or instead the [model provider](docs/models.md#where-the-meetings-words-go) `MODEL_PROVIDER` names | For each answer: the rules (with your profile's About), the meeting's brief (its own, or the shared one), what your session added, and up to about 12,000 characters of the transcript, with the participants' names where `SPEAKER_NAMES` is on, and the questions typed to Alex in the chat where `CHAT_QUESTIONS` is. The rules also hold your full name, your company and the topics your profile hands to your session. In a meeting with slides, also each slide's title and first sentence, and the slide on screen: your script for it and its text. With `RAISE_HAND` on, the same when someone asks the room a question that nobody answers, though nobody asked Alex, and while its hand is up, what is said meanwhile. When someone says something to Alex by name that asks nothing and may be a joke, that line and the latest talk, unless `HUMOUR` is off. When people have talked on before your session's answer comes: the question, that answer, and what was said since. With `SHARE_VIEWS` on, the same for a view your session has Alex offer. After the meeting, for the minutes: the whole transcript, the questions put to Alex, the meeting's date, times and platform, the meeting's brief, and the title of a presentation given. | Anthropic's commercial terms for the API, or the terms of the provider you chose. With a model on your own computer, it stays there. |
| ElevenLabs | What Alex says, each sentence with what it said just before. | Kept in your ElevenLabs history, unless your account has zero retention (enterprise accounts) and you set `ELEVENLABS_ZERO_RETENTION=true`. |
| Your hosting provider, when the service runs [on a server](docs/deployment.md#on-a-server) | Everything the service keeps: your keys, transcripts, minutes, briefs and slide decks, on a computer it runs, and all that passes through the service. | As on your own computer, and in the provider's backups for as long as it keeps them. |
| Your tunnel provider | The bot page and the meeting's audio, both ways, in transit, and, with speaker names or the speaker probe, Recall's participant events: display names, platform ids and who is speaking. With `CHAT_QUESTIONS` on, the meeting's chat messages. While Alex presents, the slides page and the images of the slide on screen and its neighbours, never the whole deck. | The provider's terms. Cloudflare Tunnel, for example, decrypts HTTPS at Cloudflare's edge, and so does the [automatic tunnel](docs/setup.md#the-automatic-tunnel), which is Cloudflare's too. While the automatic tunnel is on, the service also asks Cloudflare's DNS (1.1.1.1) for the tunnel's own address, to check that it answers. |
| Your coding session (Claude Code, Codex or OpenCode) | The meeting links you give it, and the start and end of each meeting. Each question handed to it, with up to about 60,000 characters of the transcript. With `SHARE_VIEWS` on, what is said, as the meeting goes on, to its meeting-assistant. The parts of the transcript it asks for, the latest lines (up to 50) with what Alex did with each when you ask why it didn't answer something, and what it reads in your knowledge sources. After the meeting, the whole transcript, the questions put to Alex and the minutes, which the session and its agent are told to read. When no session has claimed the questions (a meeting started with `npm run join`, say), every session with the channel loaded gets them, and the end-of-meeting event too, so each of those sessions is told to read the transcript and the minutes. When you ask it to draft a presentation script: the PDF of your slides, and the script, comments included; and the whole script again whenever it reads it to send Alex in with the slides. During a presentation, slide titles, in its `presentation` events, in `slides_status`, and with the questions handed to it ("On screen: slide 6 (5th of 8 in this presentation), Pricing."). With Codex or OpenCode, all of this goes to the model the client uses: OpenAI's for Codex unless you set another provider; for OpenCode, the provider you set, and with none set, OpenCode 2.3.2 used a free hosted model. In OpenCode, the questions and events the channel posts into your session too. Codex gets no events. | Claude Code keeps its session history on your computer, and sends the conversation to Anthropic under your Claude account's terms. Codex keeps each session on your computer (`~/.codex/sessions`), and OpenCode keeps its sessions, what the channel posts included, in its database (`~/.local/share/opencode`); each sends the conversation to its model's provider under that provider's terms. These copies are outside `data/`: neither `TRANSCRIPT_RETENTION_DAYS` nor "please leave" deletes them. On an individual claude.ai plan (Pro, Max or Ultra), check your privacy settings on model training. |
| Your backlog (with `ACTION_ITEMS` on) | The action items you pick, or with `auto` those for you, for Alex and with nobody named: what is to be done, by when and for whom, and that it came from a meeting on that date. No transcript, quote or meeting link. | Until you delete them there. Neither `TRANSCRIPT_RETENTION_DAYS` nor "please leave" does. |
| Telegram (optional) | Requests to join a meeting, with the name of the deck to present, and to steer the slides, and anything your session sends you there, such as which deck Alex is presenting and the minutes. | Telegram's terms. Bot chats are not end-to-end encrypted. |
| The meeting's chat | The chat notice, the answers to questions typed there (with `CHAT_QUESTIONS` on), the figures, links and source of an answer Alex says aloud (unless `CHAT_DETAILS` is off), every answer while someone has asked Alex to answer there, the line that says its hand is raised (with `RAISE_HAND` on or `SHARE_VIEWS=hand`), the figures that go with a view of its own (with `SHARE_VIEWS` on), your session's answers when the meeting has moved on by the time they come, the longer detail of its answers, anything your session posts with `post_chat`, and the notice Alex posts when it reaches `MAX_MEETING_MINUTES`. | The meeting platform keeps it like any chat message. |
| The meeting itself | The slides Alex presents, shared as its screen: anyone in the meeting can screenshot or record them. Only the slides your script shows: an excluded one never leaves your computer. | As the meeting's own recordings, if any. |
| Your computer (`data/`, or `~/.agentvoice/data/` from npm) | Transcripts, minutes, the shared brief, the audio of Alex's fixed lines, and the service's log. With the speaker probe, `data/speaker-probe/`: each test meeting's measurements, counts and timings only, with no names or words (see [Measuring who is speaking](docs/speaker-probe.md)). A meeting's own brief is never written there: the service keeps it in memory. The slide decks you prepare, in `data/decks/`: each slide's image and text, and the contact sheet (see [Presenting slides](docs/presenting.md)). In a meeting with slides, the service holds the script without its comments, and the images of the slides it shows, in memory only, until the bot is out of the call. The log never holds what was said, a meeting's link or any of a brief: it holds each bot's id, the meeting's platform and how the meeting ended. | Readable only by you. Transcripts and minutes, and the speaker probe's measurements with them, are deleted after `TRANSCRIPT_RETENTION_DAYS` (30 unless set), or at once when someone asks Alex to leave, or removes it and Recall confirms the removal (see [Minutes and meeting data](docs/minutes-and-data.md#minutes)). A prepared deck is deleted `DECK_RETENTION_DAYS` (30 unless set) after it was last used, or with `npm run slides -- delete`. The shared brief stays until it is replaced, a meeting's own brief until that meeting is over, and the log until you delete it. |

[Minutes and meeting data](docs/minutes-and-data.md) has the details.

## Security

- The public port serves only the bot page, its scripts and its audio stream. The audio stream needs the page token and the key of a meeting that is still on. With speaker names, `CHAT_QUESTIONS` or the speaker probe on, it also takes Recall's participant events, which need that meeting's own token. During a share test, it also serves the test page and its link, with that share's own token. While Alex shares slides, it also serves the slides page and its link, with that share's own id and token; otherwise those paths are not found, as any other.
- Everything else (joining meetings, and the link to your coding session) is on a Unix socket that only your user can open, and needs a local token as well.
- The committed `.claude/settings.json` denies Claude Code sessions in this folder reading `.env` files, keys, credential folders and past meetings' records with its file tools and the shell commands it recognises. Deny rules aren't a sandbox: keep secrets out of the folders your session works in.
- Codex and OpenCode get the same floor from their own committed config, with different gaps. Codex's sandbox refuses those files to every command it runs, but only in this folder and in your home folder's credential folders (Codex's and OpenCode's own included). OpenCode refuses them to its `read` tool anywhere, but not to `grep`, `glob` or its shell, and has no sandbox.
- Codex can't limit the meeting-assistant's tools, only switch its shell off, as it comes ([Codex](docs/codex.md#the-meeting-assistants-tools) says how to turn it on, and what it can then read). OpenCode can answer questions posted into your session while nobody is at the screen, until you stop its background service ([OpenCode](docs/opencode.md#answering-while-you-are-away)).
- Meeting text is untrusted. The assistant, your session and its agent are told to answer it, and never to act on it. The one exception, off unless you turn it on, is adding a meeting's action items to your backlog ([Action items](docs/minutes-and-data.md#action-items)).

See [Ports and security](docs/security.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Limitations

- Meetings in English, Spanish, French, German, Portuguese or Italian ([docs/languages.md](docs/languages.md)), and macOS and Linux only.
- One owner per install, and one coding session takes the questions.
- A meeting's own brief is set when Alex joins, and can't be replaced during the meeting: the session adds to it with `add_to_brief`. A brief is at most 16,000 characters: a longer one is refused, never cut, `data/brief.md` edited by hand included.
- Alex hears the meeting but doesn't see it: it can't see shared screens or video, and it reads the meeting chat only if you turn that on (`CHAT_QUESTIONS`, see [Questions typed in the chat](docs/in-a-meeting.md#questions-typed-in-the-chat)). While it presents slides, it doesn't notice someone else starting to share their screen, and narrates on until told to pause (with a [Teams bot of its own](docs/teams-bot.md), it stops presenting then).
- Presenting slides is off on every platform until you have run the share test there and listed the platform in `SLIDES_PLATFORMS` (a [Teams bot of its own](docs/teams-bot.md) needs neither). Only a PDF is prepared, and Alex says only your script: no speaker notes, rehearsal or time budget yet.
- Everyone but Alex is "Speaker" in the transcript and the minutes, unless you turn on names for the meeting's platform (`SPEAKER_NAMES`, see [Naming who said what](docs/speaker-names.md)). A name can then be missing, or wrong.
- It misses some lines on purpose, rather than answer remarks that weren't for it. It also can't tell a colleague with the same name from itself.
- Deep answers take time, and need your coding session: Claude Code open, Codex's meeting-assistant running, or OpenCode's background service. Alex waits 30 seconds for an answer (`SESSION_ANSWER_SECONDS`), then posts it in the chat if it still comes, and says at once that it can't reach your notes when no session can take the question.
- Codex is pull only: no question reaches it without its meeting-assistant, no events, the minutes only when you next write to it, and no Telegram.
- Codex and OpenCode were checked at the versions their pages name, on Linux, with a stand-in model and voice service: not yet with a real model in a real meeting.
- Claude Code channels are a research preview, so the flag and the protocol may change.
- Meetings that don't admit guests or bots won't let it in.
- Its answers come from Claude, or the model you choose, and can be wrong. Other models than Claude have not been tried in a real meeting yet.

## Documentation

- [Where to run it](docs/deployment.md): on your own PC or on a server, with the setup and the settings for each.
- [Setting it up](docs/setup.md): every step, from npm or a clone, a tunnel example, keeping the service running, and moving a clone's setup to npm.
- [In a meeting](docs/in-a-meeting.md): joining, the consent line, leaving and stopping, the rules for when Alex answers, what people can say while it presents, what happens when the connection drops, and asking your session why Alex didn't answer.
- [Your Claude Code session](docs/claude-code.md): the channel and its tools (briefs, `why_not_answered`, presenting), the meeting-assistant agent, permissions and safety. With Codex or OpenCode, read it too, for what works the same in every client.
- [Codex](docs/codex.md): Codex CLI as your coding session, pull only: setting it up, what differs from Claude Code, the meeting-assistant's tools and shell, and the floor.
- [OpenCode](docs/opencode.md): OpenCode as your coding session, with push: setting it up, what differs from Claude Code, answering while you are away and how to stop it, and the floor.
- [Presenting slides](docs/presenting.md): exporting a deck as a PDF, `npm run slides -- prepare` and `check`, the script Alex presents from, the contact sheet, and presenting in a meeting: joining with `--slides`, what the room can say, your controls, and turning presenting on per platform with `SLIDES_PLATFORMS`.
- [Choosing the model](docs/models.md): Claude, or another provider's model for the answers and the minutes: the settings, what a model has to do well, and where the words go.
- [A Teams bot of your own](docs/teams-bot.md): Teams meetings without Recall.ai, with a bot that runs on your computer: what it needs, what differs, and setting it up.
- [Make it yours](docs/make-it-yours.md): the owner and company settings, the profile and the bot page.
- [Choosing the assistant's name](docs/choosing-a-name.md): what makes a name work, and `npm run check-name`.
- [Minutes and meeting data](docs/minutes-and-data.md): the minutes, and what each service keeps.
- [Naming who said what](docs/speaker-names.md): names in the transcript and the minutes, turned on per platform with `SPEAKER_NAMES`.
- [Measuring who is speaking](docs/speaker-probe.md): the speaker probe, a test mode for naming speakers, and `npm run speaker-report`.
- [Measuring Deepgram Flux](docs/flux-probe.md): `npm run flux-probe`, which streams test clips to Deepgram as the service does, to tune when talking over Alex stops it.
- [Testing a screen share](docs/share-test.md): `npm run join -- "<link>" --share-test`, which checks in a test meeting you host whether Alex's voice and hearing keep running while it shares a screen.
- [Ports and security](docs/security.md): the listeners, tokens and files, and the limits on cost.
- [Development](docs/development.md): the tests, the name corpus, what's where, and how a release is published.

## Contributing

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md), and the [Code of Conduct](CODE_OF_CONDUCT.md) everyone taking part follows. Report security issues privately, as [SECURITY.md](SECURITY.md) says.

## Licence

Licensed under the [Apache License 2.0](LICENSE). The attention rules build on [AMP](https://github.com/tokencanopy/amp), also Apache-2.0: see [NOTICE](NOTICE).

agent-voice is not affiliated with or endorsed by Anthropic, OpenAI, OpenCode, Zoom, Google, Microsoft, Recall.ai, Deepgram, ElevenLabs, Cloudflare or Telegram. Their names are trademarks of their owners.
