# Naming who said what

These pages call the assistant Alex, its default name. Installed from npm, each `npm run <command> -- …` on this page is `agentvoice <command> …`, and `.env` and `data/` are in your AgentVoice folder: `~/.agentvoice/.env` and `~/.agentvoice/data/`.

Unless you turn this on, everyone but Alex is "Speaker" in the transcript and the minutes. With it on, a line has the name the meeting showed for whoever was speaking: "Priya: I'll send the draft tomorrow", and the minutes can say who took on what.

## Turning it on

1. In `.env`, list the platforms: `SPEAKER_NAMES=zoom,google_meet,microsoft_teams`, or some of them. It is off on each platform until you list it.
2. Restart the service. `npm run check` lists the platforms, and shows the chat notice those meetings get.
3. Have a meeting you host with two or three people, take turns speaking, and read the transcript in `data/transcripts/`. Keep a platform on only if the names are right there.

How well the platforms' events line up with what Alex hears isn't documented anywhere, and it differs by platform, so step 3 matters. To measure it properly, with numbers, use the [speaker probe](speaker-probe.md). A test meeting with the probe has no names.

## How a line gets its name

- Recall tells the service, live, who joins and leaves, and when each of them starts and stops speaking. Deepgram says when the first and last word of each line were said. (A [Teams bot of its own](teams-bot.md) has Microsoft's word for it instead, and no tunnel between.) A line gets someone's name when their speaking covers enough of it, and at least twice as much of it as anyone else's.
- Otherwise it stays "Speaker": two people talking at once, a line under a second ("Yes."), or no word from Recall. A missing name is better than a wrong one.
- Recall's word can come late, so each line is looked at again 3 seconds later, and its name can appear or change then. Alex's answers never wait for that.
- A phone caller is "Phone caller 1", "Phone caller 2" and so on, never the number. "Guest" and other placeholders stay "Speaker". Two people with the same name, or one that only looks the same, are told apart: "Sam Lee" and "Sam Lee (2)".
- Someone else who shows Alex's name counts as a speaker without a name, so what they say isn't credited to anyone. Alex's own entry in the participant list is told from theirs by when it speaks: only while Alex's voice plays.
- Several people around one laptop, or in a meeting room, all get the name that device shows.

## What Alex does with it

Alex also uses it to tell whoever asked from the others:

- **The rest of a question** is read from the person who asked. When someone else talks straight after it ("did you send the slides?"), Alex answers the question alone. A second question said to Alex by name is still answered with the first, whoever asks.
- **When Alex asks something back** ("Do you mean the pilot or the launch?"), it waits for the reply of whoever asked. When someone else meanwhile asks something, says a colleague's name first, or says more than eight words, Alex lets it pass, with the answer it gets, and goes on waiting, for the same 30 seconds. A shorter line ("The launch.") still counts as the reply, whoever says it.
- **After "Alex, quick question."**, Alex waits for the question: it takes one from anyone, since you may have called it for a colleague, and lets other people's remarks pass.
- **Claude is told who asked,** and now and then Alex uses their first name, as a colleague would.
- **When your session's answer comes late**, Claude knows who asked and who said what meanwhile, as it decides whether the answer is still wanted.

Anyone can still ask by name at any moment, say "never mind", or ask Alex to leave. Alex counts two lines as two people's only when it is clear who said each: when in doubt (a line under a second, two people at once), it does what it does without names, except that an unclear line straight after one it let pass is taken as the answer to that. When a name that comes a moment late shows that a line was the reply after all, Alex takes it then. People sharing one laptop or a meeting room count as one. `why_not_answered` says when Alex left a line alone for this. This has not been tried in a real meeting yet.

## What a name is worth

Anyone can show any name in a meeting, and a match can be wrong. Alex and the minutes are told so: a name says who seems to have spoken, never who someone is, and the minutes record "Priya said the budget is approved", not that it was approved. Check the minutes before relying on who said what. A name is cut to 40 characters and loses characters such as `:` and `<`, so it can't pass for something else in the transcript, and an ending such as "(in chat)" or "(2)", which the service adds itself, is taken off. A name that reads as Alex's own ("Alex", "Alex AI", or with a letter that only looks like an "a"), as "Speaker" or as "Phone caller 1" is marked "(participant)". Someone who shows Alex's whole name from the participant list stays "Speaker", and so does a line that they or someone else may have said.

## What it changes for the people in the meeting

- The chat notice says it: "I transcribe this meeting, noting who said what by the names shown here, to answer questions when asked by name". The spoken line doesn't change. Whether that is enough where you are is yours to judge: see [Responsible use](../README.md#responsible-use-consent-and-the-law).
- The participants' display names, platform ids and speaking reach the service from Recall through your tunnel, or, with a [Teams bot of its own](teams-bot.md), from Microsoft's kit on the same computer. The names then go wherever the transcript goes: to Anthropic (or the [model provider](models.md) you chose) with each answer and for the minutes, and to your coding session.
- The service keeps the names in memory while the meeting lasts, and the ids and emails not at all. The log never has a name. "Alex, please leave", or removing Alex, drops them with the transcript.
