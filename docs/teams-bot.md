# A Teams bot of your own

Alex joins meetings with Recall.ai's bot. For Microsoft Teams you can use AgentVoice's own bot instead, which runs on your computer (`TEAMS_BOT=own`). Recall.ai stays the default, and Zoom and Google Meet always use it.

It is new in 0.9.0. It has been in two real meetings, of 4 and 15 minutes. In the second it presented slides, answered a question typed in the chat and named a speaker. The slides stopped twice. Once someone else shared their screen, which ends Alex's share in Teams, and they went on when it was asked to start again; the other time was a fault since fixed. Try it in a test meeting of your own before you rely on it.

Installed from npm, each `npm run <command> -- …` on this page is `agentvoice <command> …`, and `.env` and `data/` are in your AgentVoice folder: `~/.agentvoice/.env` and `~/.agentvoice/data/`.

## What changes

| | Recall.ai's bot (the default) | The bot of its own |
| --- | --- | --- |
| **Where it runs** | At Recall.ai | In a Google Chrome window on the computer the service runs on, which has to stay awake |
| **Who gets the meeting's sound** | Microsoft, Recall.ai, your tunnel provider, then your computer | Microsoft, then your computer |
| **Public address** | Needed | Not needed |
| **Cost** | Recall.ai's price | Microsoft's, by the minute for each guest in a call ([Azure's prices](https://azure.microsoft.com/pricing/details/communication-services/)): about $0.24 an hour when we looked, in December 2026 |
| **Listening, answering, leaving, minutes** | Yes | Yes |
| **[Slides](presenting.md)** | Yes, once the [share test](share-test.md) has passed and `SLIDES_PLATFORMS` lists the platform | Yes, with neither |
| **[Questions typed in the chat](in-a-meeting.md#questions-typed-in-the-chat), [speaker names](speaker-names.md)** | Yes, with `CHAT_QUESTIONS` and `SPEAKER_NAMES` | Yes, with the same settings |
| **The [speaker probe](speaker-probe.md) and the share test** | Yes | No: they measure Recall.ai's bot |
| **Teams for personal use** (`teams.live.com` links) | Yes | No: Microsoft doesn't let these guests in |

What Alex hears still goes to Deepgram, and the rest to the other services, as [Where meeting data goes](../README.md#where-meeting-data-goes) lists.

## Before you start

- **Google Chrome** on the computer the service runs on. Chromium and Microsoft Edge work the same way, but have not been tried in a real meeting. Installed from npm, Ubuntu's own Chromium can't be used: it is a snap, which may not write to a hidden folder such as `~/.agentvoice`. Install Google Chrome's own package there.
- **An Azure account** with billing set up. Microsoft is changing the service this uses: on 30 September 2028 it ends the part that posts in the meeting's chat, and by then it asks for a new version of the calling kit. It may not give the chat part to resources made since 23 October 2026 ([Microsoft's guide](https://learn.microsoft.com/azure/communication-services/acs-retirement-and-breaking-changes-guide)). Keep AgentVoice up to date.
- **Microsoft's licence.** The part that joins the call is Microsoft's calling kit, [`@azure/communication-calling`](https://www.npmjs.com/package/@azure/communication-calling), which has a licence of its own. AgentVoice doesn't include it: `npm run teams-bot` downloads it to your computer once you accept that licence. The licence lets you use it "to develop and test your applications", and doesn't say plainly whether everyday use is covered. Read it, and ask Microsoft if you are not sure.
- **Meetings that let guests in.** Alex waits in the lobby until someone lets it in. Teams may warn people that it is a bot, and an organisation can keep out guests without an account, or bots. If yours does, ask its administrator. AgentVoice does nothing to get round either.

## Set it up

1. **Make the Azure resource.** Sign in at [portal.azure.com](https://portal.azure.com).
   1. Search for **Resource groups**, choose **Create**, and name it, say, `agentvoice`. Make it first: it can't always be made together with the resource.
   2. Choose **Create a resource**, search for **Communication Services**, and create one in that group, with any name and the data location nearest you.
   3. Open the resource, then **Settings > Keys**, and copy the **Connection string** under the primary key. It starts with `endpoint=https://`. You need no phone number, and nothing has to be connected to Teams.
2. **Put it in `.env`.** The connection string is a password: keep it out of chats and commits.

   ```ini
   TEAMS_BOT=own
   ACS_CONNECTION_STRING=endpoint=https://...;accesskey=...
   ```

3. **Download Microsoft's kit.** It says what it does and asks once.

   ```bash
   npm run teams-bot
   # installed from npm:
   agentvoice teams-bot
   ```

4. **Restart the voice service:** run `scripts/install-service.sh` again (from npm, `agentvoice service install`), or, if you start it yourself, stop it with Ctrl-C and start it again. Then check: `npm run check` has a line for the Teams bot, and `npm run teams-bot -- status` says what is still missing.
5. **Try it in a Teams meeting you host,** with people who know it is a test. Send Alex in as always, with `npm run join -- "<link>"` or from your coding session, and let it in from the lobby.

To go back to Recall.ai, take `TEAMS_BOT` out of `.env` and restart the service. `npm run teams-bot -- off` deletes the kit.

If you use only Teams, leave `RECALL_API_KEY` and `RECALL_REGION` empty: the service then runs without Recall.ai, and refuses Zoom and Google Meet links.

## In the meeting

- **The window.** Each meeting has a Chrome window of its own, with an empty profile, so none of your sign-ins are in it. It can be behind other windows, but closing it takes Alex out of the meeting. It makes no sound on your computer, and never uses your microphone or camera. On a computer without a screen, such as a server, Chrome runs without a window. So it can on a Linux desktop, when the service starts by itself at login, before the desktop does: restart the service once you are logged in if you want the window. `TEAMS_BOT_WINDOW=false` has it run without one anywhere. No meeting without a window has been tried yet.
- **The chat.** In a channel meeting, where guests may not use the meeting's chat, or where Azure gives your resource no chat, Alex can't post there, neither its notice as it joins nor anything later, or read what is typed there. It still says its consent line, and the service's log has a line about the meeting chat. Tell people beforehand what the notice would have said, which `npm run check` prints.
- **Questions typed in the chat** (`CHAT_QUESTIONS`). The service reads the chat about every second and a half. It starts once Alex's notice, which tells people so, is in the chat, and passes over what was there before. An edited message isn't read again. If Azure stops answering, it asks less often, the log says so once, and Alex answers what was typed meanwhile when it can read the chat again.
- **Who is speaking** (`SPEAKER_NAMES`, with `microsoft_teams` in it). Microsoft's kit tells it who is there and who is speaking, on your computer. In the trial its word came within a second of the sound.
- **Slides.** Alex shares them as its screen, beside its camera, and nothing of them passes through Recall.ai or a tunnel. Alex may share only where the meeting lets guests do so: if "Who can present" in the meeting's options doesn't include it, make it a presenter once it is in. Otherwise Alex says it couldn't share its slides, and the log has Teams' reason. Teams shows one shared screen at a time: when someone else starts sharing, Alex's share ends, and it says "Someone else is sharing now, so I've stopped my slides. Say 'Alex, start the presentation' when you want them back." It never takes the screen back by itself. When its share ends for another reason, it says "My slides have stopped sharing. Say 'Alex, try again' to bring them back." Either way it goes on from where it stopped. The log says whether someone else was sharing, and what Microsoft's kit says was wrong, such as `networkReconnect`.
- **If Teams records the meeting.** Where the meeting's rules ask everyone to agree to being recorded or transcribed, Teams mutes whoever hasn't agreed. Alex agrees by itself, which covers only its own voice and picture, so that it can be heard. If someone had muted it before, it stays muted. Everyone else is asked by Teams, as always. Slides that Teams takes down for it come back once Alex has agreed. The service's log says when a recording or a transcription starts and ends, and Alex knows of it if someone asks. It is Teams' recording, not Alex's: Alex keeps only its own transcript.
- **When it leaves by itself.** After 10 minutes in the lobby; after 5 minutes if nobody else comes; about 10 seconds after everyone else has left; and after 15 minutes in which nobody has said anything, Alex included, counted from its tenth minute in the meeting, or longer in one with slides (the script's `minutes` plus 15, from 15 to 60). Unlike Recall.ai's, it counts other bots, such as note-takers, as people.
- **If someone removes it,** its transcript and minutes of the meeting are deleted, as always.
- **If the service is killed,** Chrome closes with it, and Alex drops out of the meeting.

## What Microsoft gets and keeps

Each meeting gets a guest identity in your Azure resource: a random id, with a token that ends within a day. The service makes it as Alex joins and deletes it once Alex is out. Microsoft gets Alex's voice, its picture (the [bot page](make-it-yours.md#the-bot-page)), its slides while it presents, and its chat messages, as it does for anyone in a Teams meeting. With `CHAT_QUESTIONS` on, the service asks Azure for the meeting's chat messages; it keeps only the questions put to Alex, in the transcript. The chat messages stay in the meeting's chat, and Microsoft keeps a copy of Alex's last one in your resource's region, until the retention policy of Teams deletes it, or for 30 days without one. Microsoft's kit also sends usage data to Microsoft, as its licence says.

If the service is killed during a meeting, that meeting's guest identity stays in your resource: a random id that nobody can use once its token has ended.

Your Azure key stays in the service: Chrome is given only the guest's token, through a private pipe, and never in an address. The window's page is served to this computer only ([Ports and security](security.md)).

## If it doesn't work

| What you see | What to do |
| --- | --- |
| "Azure refused the key in ACS_CONNECTION_STRING" | Copy the connection string again. If you made new keys in Azure, the old ones have stopped working. |
| It never shows up in the lobby | See the service's log. An organisation that refuses guests without an account often turns them away without a word to the people in the meeting. |
| It is in the meeting, but nobody hears it | Look for the microphone sign beside its name. If someone muted it (Mute all does), Teams lets nobody else turn its sound on. It still listens, so you can leave it there for the minutes. If the meeting has microphones turned off for attendees, first have the organiser allow Alex's, or make it a presenter: otherwise it comes back muted. To have it speak again, close its Chrome window: that keeps the transcript, and writes the minutes so far. If it has no window, restart the voice service, which takes Alex out of every meeting it is in. That keeps the transcript too, but gives the minutes only about 10 seconds. Then send it in again, which starts a new transcript. Don't say "Alex, please leave" or remove it for this: either deletes the transcript of the meeting so far. |
| The camera shows nothing | The service's log has a line about the camera. Alex still hears and speaks. |
| "The Teams bot could not start" | Update Chrome (on Ubuntu, use Google Chrome, not the Chromium snap), or set `CHROME_PATH` in `.env` to the Chrome you want it to use. |
