# In a meeting

What the assistant does in a meeting, and the rules it goes by to decide whether a line was said to it. These pages call it Alex, its default name, and you, its owner, Sam; with another name, the rules are the same (see [Choosing the assistant's name](choosing-a-name.md)).

Installed from npm, each `npm run <command> -- …` on this page is `agentvoice <command> …` (a file you name in it is found from the folder you run it in), and `.env` and `data/` are in your AgentVoice folder: `~/.agentvoice/.env` and `~/.agentvoice/data/`.

## Joining, leaving and stopping

When Alex joins, it says the consent line and posts the chat notice. Talking over the consent line doesn't cut it off, so everyone in the meeting when Alex joins hears how to make it leave (people who join later don't, so tell them yourself); a question asked during it is answered once it is over, and if someone says just "Alex?" during it, the 10 seconds for the next line count from when it is over. It leaves when someone says "Alex, please leave" (or "Alex? Please leave.", or "Alex, could you leave the meeting now?"): whatever it was saying stops at once, the consent line included, along with what the page still had queued to play, so the goodbye is heard straight away and in full, and the bot drops from the call half a second after the goodbye has played. From the moment of the request it records and answers nothing more, sends no more of the meeting's audio to speech recognition, deletes its transcript (and any minutes of the meeting), and writes no minutes. That holds even when the request is among the last words speech recognition delivers after the meeting has ended. Because that can't be undone, the rule is strict:
- The name has to be said **to** Alex: at the start of a sentence (perhaps after "hey", "thanks", "um", "no" or "excuse me"), or set off by commas ("I'm not comfortable with this, Alex, please leave."). Talk **about** Alex never counts: "I don't want Alex to leave the call.", "Should we ask Alex to leave the meeting?", "When does Alex drop off?".
- Only the exact name counts (and "Ionics", a mishearing, as the first word; with another name, the mishearings in `AGENT_NAME_MISHEARD`): "Alec, please hang up" doesn't.
- The request has to end the sentence, however politely put ("Alex, could you please leave the meeting?", "Alex, it's time to go."): "Alex, please leave a note in the chat" doesn't count. "Alex, I think you should leave." counts as a plain statement, but not "Alex, I don't think you should leave.", "Alex, do you have to leave?" or "Alex, before you have to leave, can you recap?".
- Right after someone said just "Alex?", or Alex asked something, an explicit "Please leave." or "Leave the meeting." on its own counts without the name. A bare "Can you leave now?" doesn't, since it may be said to a colleague.

The transcript and minutes it deletes are its own copies, in `data/`: what was already handed to your coding session stays in that session's history (see the README's [Where meeting data goes](../README.md#where-meeting-data-goes)).

When someone starts talking over Alex, it pauses at once, whether the answer is still going out to the page or the page is playing the end of it. It stops if they say more than a sound of agreement: two words while they are still talking, or one by the time they finish, not counting "mm-hm", "uh-huh", "yeah", "okay", "right", "sure", "I see", "sorry, go ahead" and the like. A cough, a laugh or "mm-hm" lets it carry on from where it paused, and so does saying nothing more for a second and a half (if they then say more, it stops after all). Its name always counts, so "Alex?" or "Alex, never mind" stops it. Someone who starts in the last moment of an answer lets it finish, so answering its question as it ends works. Talk to someone else over the first second or so of an answer stops it, but Alex then gives the answer again from the start (at most three times), and talk over "let me check" stops only that line: your session still has the question. What was said is then heard like any other line: after an answer that ends on a question, "Yes, go ahead." is the reply, whether or not it paused Alex. The consent line and the goodbye are never paused or stopped: they are said in full. A line that is stopped keeps, in the transcript, the words heard before the pause.

The transcript keeps what the meeting heard of Alex, not what it meant to say. When Alex is cut off, its line keeps the words the page had played by then, whole words only, and ends in "(cut off)" ("The pilot starts in… (cut off)"). A line it never got to is left out. The same goes when you say "Alex, never mind", when a new question stops an answer, when the page goes, and when ElevenLabs fails partway through a line. How much was heard is worked out from when each piece of Alex's voice reached the page, and for a line whose voice did not all go out, from about how long the line takes to say (figures and signs such as % and $ count for more than letters). So it can be a word or so out, and it rounds down. The minutes, the next answers, and the transcript your session reads all follow it.

Alex also leaves by itself, through Recall's automatic leave (with a [Teams bot of its own](teams-bot.md#in-the-meeting), by rules much like these):
- after 10 minutes in a waiting room or lobby without being let in;
- 5 minutes after it got in, if nobody else has joined;
- as soon as everyone else has left, and when only other bots (such as note-takers) are left, by Recall's own checks;
- after 15 minutes in which nobody has said anything, counted once it has been in the call 10 minutes. A longer silent break ends Alex's part of the meeting, so send it in again after one. In a meeting it has slides to present in, Alex's own voice doesn't count as sound, so the silence allowed is longer: the script's `minutes` plus 15, from 15 to 60 minutes (60 when the script gives no `minutes`).

Each of these ends the meeting as usual: Alex keeps the transcript, and Claude writes minutes if anyone spoke (see [Minutes](minutes-and-data.md#minutes)).

To stop Alex without making it leave, say "Alex, never mind" (or "Alex, stop", "Alex, cancel that", "Alex, don't worry about it", "Alex, leave it", "Never mind, Alex"; "um", "uh", "er", "hmm" or "ah" after the name doesn't matter: "Alex, uh, never mind"). It stops talking at once, even the end of an answer the page is still playing, drops a question it is still checking with your session (the answer is still kept, so asking again gets it at once), and says nothing. A question that only contains such a word, such as "Alex, can you stop the recording?", is answered like any other. It doesn't stop the consent line, which is always said in full.

## Quiet, or in the chat

Anyone can say how Alex answers from then on, and it holds for everyone until someone says otherwise:

| Say | What happens |
| --- | --- |
| "Alex, stay quiet" (or "keep quiet", "mute yourself", "don't talk for now", "be quiet for the rest of the meeting") | It stops what it is doing, and answers nothing it is asked aloud. The slides pause too, or wait if they are still loading. |
| "Alex, answer in the chat" (or "reply in the chat", "put your answers in the chat", "chat only") | It answers questions asked aloud in the meeting chat, and says nothing. An answer it was in the middle of goes there too. |
| "Alex, you can talk again" (or "start talking again", "unmute", "answer out loud") | It answers aloud again, and says so. |

- **It has to be the whole request, said by name**, as "never mind" does. More may follow after a comma or a full stop ("Alex, stay quiet, this part is private."), and so may how long ("until the end of the call"). Alex keeps no clock: "for ten minutes" also holds until someone says it can talk again. "Alex, be quiet" with no length still only stops what it is saying, once. "Alex, stay quiet until we ask you something" changes nothing, since that is what Alex does anyway. With `SHARE_VIEWS` on, it stops [views of its own](#views-of-its-own), as "Alex, only speak when we ask" does.
- **One answer in the chat:** "Alex, can you answer that in the chat?" or "Alex, answer in the chat, what's the timeline?" is a question, and changes nothing for the next one.
- **What people see:** Alex confirms the first two in the chat, with the words that undo them (without that line for someone who has typed too much in a minute), and its camera shows "Staying quiet. Say "Alex, you can talk again"." or "Answering in the chat.". The chat notice says how to keep it quiet.
- **While it is quiet** it goes on transcribing. Questions it is asked are kept for the minutes, and `why_not_answered` says why it didn't answer them. Questions typed in the chat are still answered there, if you have turned those on. It still says goodbye when asked to leave. "Alex, carry on", "Alex, next slide" or "Alex, start the presentation" makes it talk again.
- **"Alex, you can talk again" with a question** ("... What's the timeline?") gets the answer aloud. While Alex is still writing an answer for the chat, that one goes there, and so does the line that says it talks again.
- **Links:** what Claude writes for the chat follows the rule under [Details in the chat](#details-in-the-chat).
- **When the chat takes no messages** (the host has turned it off, say), Alex says an answer meant for the chat aloud.
- With `CHAT_QUESTIONS` on, all three can be typed in the chat too.

This has not been tried in a real meeting yet.

## Hellos and jokes

- **A hello or a goodbye by name** gets a short one back: "Hi, Alex." gets "Hi there.", and "Bye everyone, bye Alex." gets "Bye, take care.". That goodbye is for the people going: Alex stays and goes on transcribing until the meeting ends or someone says "Alex, please leave". The line has to be nothing but greetings and names, and each is said at most once in two minutes. A hello without its name, and thanks, get nothing, nor does a word that is both a hello and a goodbye ("Ciao, Alex." in Italian).
- **A joke or a tease** said to it by name that asks nothing ("Alex, you're hired!") may get one light line back. Claude reads the line and the latest talk, and says nothing unless it is plainly a joke. The line is about Alex itself, never about anyone else. It is dropped if someone starts talking first, and there are at most five in a meeting, a minute or more apart. In an answer, Alex may take a joke in a few words too. It never starts one, unless someone asks for a joke.
- **"Alex, no jokes"** turns that off for the rest of the meeting ("Sure, no more jokes."), and "Alex, you can joke again" turns it back on. With `CHAT_QUESTIONS` on, both can be typed in the chat too.
- **For one meeting**, with customers say, put the line `Humour: off` in its brief. `HUMOUR=0` in `.env` turns jokes off in every meeting (restart the service). Nobody in the meeting can overrule either. Hellos are still returned.
- **Not while** it is told to stay quiet or answer in the chat, while it presents, while its hand is up, or while it is saying or looking up something.
- **In the minutes**, a joke is not a decision, an action or a fact. Claude writes them and can get that wrong, so read them.

This has not been tried in a real meeting yet.

## Being removed

Removing Alex from the meeting (from the participant list, or from the waiting room) counts the same as "Alex, please leave": once Recall says the host removed the bot, the transcript and any minutes of the meeting are deleted and no minutes are written. See "How it ended" under [Minutes](minutes-and-data.md#minutes).

## What Alex thinks

"Alex, what do you think?", "Alex, which option would you go with?" or "Let's hear Alex's thoughts on the launch plan": when it is about your work, the question goes to your coding session, which knows the work behind it. Alex says "let me check" and then gives a view and the main reason, with more in the chat if there is more. About anything else, such as what was just said, Alex answers by itself.

- **It is Alex's view, not yours.** It says "I'd go with May", never "Sam thinks", and it decides and promises nothing.
- **What it rests on:** when the session starts the meeting-assistant, it tells it where the work stands, which choices are open, and which way it would go and why. The assistant also reads your [knowledge sources](make-it-yours.md) (in Codex, only if you [turn its shell on](codex.md#the-meeting-assistants-tools)). So for a better view, talk the topic through with your session before you send Alex in, or put your position in the brief.
- **What it won't do:** give a view on a person, or one whose real reason may not be shared. To have it give none in a meeting, write that in the brief ("Give no opinions in this meeting", which also stops [views of its own](#views-of-its-own)), or in your profile's `## Never share` for every meeting.
- **When the session has no answer in time,** Alex says so, as for any question ([While your session looks something up](#while-your-session-looks-something-up)).

## Details in the chat

Alex says a short answer, and posts what is better read than heard in the meeting chat: exact figures, dates, a link, a list. It also does when someone asks ("Alex, can you put that in the chat?"). Most answers need no post.

- **Where it came from** is the last line of the post: "From Sam's brief for this meeting.", "From Sam's notes." (what your session added), "From Sam's slides.", "From what was said in this meeting." or "General knowledge, not from Sam's notes.". Claude picks one of these five and can pick wrongly. The post is a help, not a proof.
- **Links:** only one that is in your brief, in what your session added, or in the slides. Any other link or email address is taken out before it is posted, so that nobody in the meeting can have Alex post one of theirs. This goes for every answer Claude writes for the chat. A bare name such as "ASP.net" stays, with a space before the dot, so that the chat makes no link of it. The log says how many links were left out, never which.
- **What you never share** is never posted either: the rules are the same as for what it says.
- **When:** once the meeting has heard the answer. Told "never mind" or talked over first, it posts nothing. If all of the answer goes to the chat, Alex says "I've put that in the chat.".
- **In the record:** the post is in the transcript and the minutes, marked "(in chat)".
- An answer from your coding session brings its own detail for the chat, as before, with no line added.

`CHAT_DETAILS=0` in `.env` turns it off (restart the service). This has not been tried in a real meeting yet.

## While your session looks something up

When a question goes to your coding session, Alex says it is checking, and every ten seconds or so that it is still looking. After 30 seconds without an answer it says "I don't have that answer yet. I'll post it in the chat if it comes.", adds what your brief does say about it, if anything, and is ready for the next question. In a presentation, the slides go on. If the answer still comes, Alex posts it in the chat with its question (not once someone has said "Alex, never mind" to that, nor after "Alex, stay quiet", unless the question was typed in the chat), and keeps it for when the question comes up again. `SESSION_ANSWER_SECONDS` in `.env` sets the 30 seconds, up to 120 (restart the service).

When no session can take the question, Alex says at once that it can't reach your notes. With Claude Code that includes a session that hasn't shown that questions reach it ([Whether questions reach the session](claude-code.md#whether-questions-reach-the-session)).

## When the meeting has moved on

A question handed to your coding session can take a while, and people go on talking. When the answer comes, Alex waits until nobody is talking. If people have said more than "okay, thanks" meanwhile, Claude reads what they said before Alex speaks:
- **still wanted**, or what they said was a guess, wrong or incomplete: Alex says it;
- **on to something else**, or someone has answered it and yours adds something: Alex posts it in the meeting chat, with the question, instead of talking over them;
- **someone gave the same answer**, or it is no longer needed: Alex says nothing.

When it isn't clear, or Claude takes more than 2.5 seconds to say, Alex says the answer. The answer is kept in every case, so asking again gets it at once. A room that has waited in silence gets the answer straight away, as before. "Still checking. One moment." and the like are left out too once people have talked on. An answer in the chat is in the transcript and the minutes, marked "(in chat)", and `why_not_answered` says when Alex posted an answer or kept it to itself. This has not been tried in a real meeting yet.

## A raised hand

Off unless you turn it on: `RAISE_HAND=1` in `.env`, then restart the service. When someone asks the whole room a question that nobody answers, and Alex has the answer from you, it raises its hand and waits to be invited. It has not been tried in a real meeting yet, so try it in one you host first.

No meeting platform lets a bot use its raise-hand button, so Alex shows it in two places, without a sound:
- **its camera:** an amber border, a hand and "I have something on the launch date";
- **the chat**, since the camera may be off screen: "✋ I have something on the launch date. Say "Go ahead, Alex" to hear it."

| Say | What happens |
| --- | --- |
| "Go ahead, Alex" (or "Yes, Alex?", "Alex, what do you have?", "Let's hear from Alex", just "Alex?") | It answers the question, as if you had asked it by name. |
| "Not now, Alex" (or "Alex, later", "Alex, put your hand down", "Alex, never mind") | It lowers its hand and says nothing. |
| The answer, or something else once the room has moved on | Claude reads what was said, and Alex lowers its hand. |
| Nothing for 60 seconds | It lowers its hand and says nothing. |

With `CHAT_QUESTIONS` on, the first two can be typed in the chat too.

- **When it goes up,** all three have to be true: the question is for the room, not for Alex, someone named or "you"; nobody has answered for 4 seconds, or someone has said "I'm not sure"; and Claude finds the answer in the brief, in what your session added or in the slides. General knowledge doesn't count. Speech recognition doesn't say who a question was for, so Alex can get this wrong.
- **"Not now" with something else in it:** "No, Alex, tell me the budget" and "Alex, no, stay quiet" do what they ask.
- **How often:** at most once every 5 minutes. After two raised hands that got "not now" or no reply, it raises no more in that meeting. Never while it presents slides or answers questions about them, nor while it was asked to stay quiet.
- **What it gives away:** the subject is made only of words from the question; when Claude's words aren't, Alex says "I have an answer to that question". What you never share is not to raise a hand either. Still, a raised hand tells people that your notes have something on the subject.
- **What Claude reads:** for each such question, the recent transcript with the brief, though nobody asked Alex anything. The chat notice says so: "If nobody answers a question, I may check whether I have the answer, and raise my hand on my camera and in this chat." Each check costs about a cent, with at most 60 in a meeting. While the hand is up, up to six smaller ones see whether someone has answered.
- **In the record:** the line in the chat is in the transcript. A question Alex answers this way is among the questions in the minutes, and `why_not_answered` says when it raised its hand.
- **In English only:** with `MEETING_LANGUAGE` set to another language it stays off, and the log says so.

## Views of its own

Off unless you turn it on: `SHARE_VIEWS` in `.env`, then restart the service and your coding session. Your session then follows the conversation as it goes, and judges whether it has something worth the meeting's time: a figure someone has wrong, a decision about to rest on something that isn't so, a risk nobody mentioned. It has not been tried in a real meeting yet, so try `hand` first, in a meeting you host.

| `SHARE_VIEWS` | When your session has a view to offer |
| --- | --- |
| unset | Never: Alex gives a view only when [asked for one](#what-alex-thinks). |
| `hand` (or `1`) | Alex raises its hand on its camera and in the chat, showing only the subject ("I have something on the launch date"), and says the view when someone says "Go ahead, Alex" or "What's your view, Alex?". |
| `aloud` | Alex says it at the next pause, once nobody has talked for 2 seconds. With no pause within 20 seconds, it lets it go. |

- **Who decides what:** your coding session judges whether to offer a view, and which, from its own sources, the brief and what it knows of your work. In practice that is its meeting-assistant, which it starts when it sends Alex in and tells which open choices and risks are worth one. Without a meeting-assistant (a meeting started with `npm run join`, say), no view is offered. Alex decides the moment, and holds to the limits below whatever the session wants.
- **It is Alex's view, not yours,** in one or two short sentences, with any figures in the chat. The session is told to offer one seldom, and never on a person, over bad news or in a disagreement.
- **When people talk on** before Alex has offered it, Claude reads what they said first. Alex lets the view go when the talk has moved on or someone has made the point, and also when that can't be told.
- **How often:** at most one in 5 minutes, raised hands for questions included, and six in a meeting. After two that nobody wanted (talked over with something other than a question to Alex, "not now", or a hand nobody answered for 60 seconds), it offers no more in that meeting. Never while it presents slides or answers questions about them, nor after "Alex, stay quiet". After "Alex, answer in the chat", a view goes there instead.
- **To stop it,** anyone can say "Alex, only speak when we ask", "Alex, keep your opinions to yourself" or "Alex, stop raising your hand": Alex then offers nothing in that meeting, not for a question nobody answers either, and goes on answering. "Alex, you can share your views again" undoes it. For a meeting with customers, put the line "Views: off" in its brief before Alex joins: then nothing of this is said on joining either.
- **What it gives away:** what you never share holds for views too. Still, these are rules the session's model follows, not a filter, and a raised hand tells people that there is something on the subject. Say in the brief what is not to be brought up.
- **What it costs:** while people talk, the meeting-assistant gets what was said about every half minute, and each time takes a turn of your session's model. An hour of steady talk can be a hundred such turns or so, on your coding tool's plan. It is sent nothing while no view could be offered. Once one could be again, it is sent the latest of what was said meanwhile, up to 3,000 characters, leaving out what was said while Alex was asked to stay quiet or to speak only when asked. That doesn't keep it from your session: Alex goes on transcribing, and the meeting-assistant can still read the transcript, as it does without `SHARE_VIEWS` when nobody has asked anything for a while. The checks before a view are small calls to Claude.
- **What people are told:** that Alex may offer a view, in the line Alex says on joining ("... and raise my hand when I have a view to offer"). Only the chat notice also says that your session follows the talk ("Sam's AI coding session follows the talk too, and may have me raise my hand to offer a view: to stop that, say "Alex, only speak when asked"."), with your name.
- **In the record:** a view Alex says is in the transcript, and `why_not_answered` says how Alex read a line that asked it to stop.
- **After an update** from a version without this, the meeting-assistant needs leave to use the new tool. Installed from npm, run `agentvoice setup` for your client again. From a clone, `git pull` brings it for Codex and OpenCode (restart them), and in Claude Code allow `mcp__zoom-meeting__share_view` in `.claude/settings.local.json`.
- **In English only:** with `MEETING_LANGUAGE` set to another language it stays off, and the log says so.

## Questions typed in the chat

Off unless you turn it on: `CHAT_QUESTIONS=1` in `.env`, then restart the service. Someone can then ask without interrupting: "Alex, what's the timeline?" or "@Alex timeline please" in the meeting chat, and Alex answers in the chat, not aloud. It has been tried in one real meeting, in Teams with a [bot of its own](teams-bot.md), and in none with Recall's yet, so try it in one you host first.

- **What it answers:** a message that would count as a question for Alex said aloud, or two words or more after "@Alex" (or its full name in the participant list). Just "Alex?" gets nothing. Alex drops every other message at once: it isn't in the transcript, the minutes or the log.
- **Where it goes:** the question and the answer are in the transcript and the minutes, marked "(in chat)". A question Alex can't answer itself goes to your coding session, as one said aloud does; the chat gets "Let me check that with Sam's notes." (with your name) if that takes more than 3 seconds.
- **"Alex, please leave"** typed in the chat does what it does said aloud, also when it was sent to Alex alone, and "Alex, never mind" stops the answer it is writing to the person who typed that, and drops their other questions, nobody else's, with any answer Alex has promised to post for them. It also stops what Alex is saying aloud. "Alex, stay quiet" and the like ([Quiet, or in the chat](#quiet-or-in-the-chat)) work typed as well.
- **What it doesn't do:** it doesn't answer a private message, since it could only answer in front of everyone. It answers one question at a time, and with five waiting it leaves out more. One person gets up to 6 answers a minute and 60 in a meeting, and everyone together 12 a minute and 200 in a meeting, stopped ones included; up to 40 of those go to your coding session. Alex says nothing to a question past that, and the log says that some were left out. Slide commands work only said aloud, and `why_not_answered` lists only what was said.
- **On Teams,** the bot gets chat messages only when the meeting chat is open to anonymous participants, and never in a channel meeting ([Recall's page](https://docs.recall.ai/docs/receiving-chat-messages)). An edited message arrives as a new one, so it can be answered again. With a [Teams bot of its own](teams-bot.md#in-the-meeting), the service reads the chat itself, and passes over edits.
- **What people are told:** the chat notice says "I transcribe this meeting, and read this chat, to answer questions when asked by name", and that the leave request can be typed. The spoken line doesn't change.

## When Alex presents

In a meeting Sam sent it into with slides ([Presenting slides](presenting.md)), Alex's consent line also says it has slides to present, and how to start them. Nothing is shared until someone says "Alex, start the presentation" (or Sam starts it): Alex can't start it by answering, and when asked about it before then, it knows the presentation hasn't started and which words start it. Then Alex shares its slides as a screen, asks once whether everyone can see them, and says Sam's script, word for word, changing slides between sentences when the room is quiet. Its camera tile is unchanged.

Anyone who says the name can steer it, by these phrases only, said to Alex as the whole sentence ("please", "thanks" or "now" may follow; "um", "uh", "er" or "hmm" may come anywhere, so "Alex, um, start the presentation" and "Alex, um. Start the presentation." work too):
- start: "Alex, start the presentation", "begin the slides", "present your slides", "start presenting", "start from slide 4";
- move: "Alex, next slide" (or "next page"), "skip this slide", "go back", "previous slide", "one page back", "go to slide 5" (or "show slide five", "go to the last slide"), "go through that slide again";
- have a slide presented from Sam's script: "Alex, walk us through it", "present this slide", "explain this slide", "present slide 24", "go to slide 24 and walk through it";
- the backup slides, one after another: "Alex, present the backup slides", "go through all the backup slides", and after the last slide "show us the rest of the slides" ([The backup slides](presenting.md#the-backup-slides));
- pause: "Alex, pause", "wait", "hold on", "hang on", "one moment", "give me a second";
- carry on: "Alex, carry on", "continue", "go on", "keep going", "resume", "go ahead", "back to the slides";
- stop: "Alex, stop presenting", "stop sharing", "stop the screen sharing", "you can stop sharing now", "stop the presentation", "close the slides", "that's enough slides";
- two of them in one line: "Alex, pause and go back one slide", "Alex, start the presentation and go to slide 4".

Asked to move the slides in other words, Alex says the nearest phrase. "Next slide" steps over the backup slides, except from one backup slide to the next. With no slide after the last one, or before the first, Alex says so.

How it stops, and carries on:
- A question by name stops it at that sentence. It answers in a few sentences, waits 7 seconds for a follow-up, which needs no name, and asks once "Anything else on that, or shall I carry on?". Then it says "Back to <the slide's title>." and that sentence again ([After an answer](presenting.md#after-an-answer)).
- Every few slides, if the script says so, it asks "Any questions so far?" and waits. "No", or silence, carries on ([Taking questions along the way](presenting.md#taking-questions-along-the-way)).
- Talking over it, not to it, stops it at that sentence too. Once the room is quiet it asks "Shall I carry on?": "yes", or silence, carries on; "no" or "wait" holds it until someone says "Alex, carry on". It asks once each time.
- "Alex, pause" holds it until someone says "Alex, carry on". When Sam paused it, only Sam can resume it: "Alex, carry on" gets "I'll wait for Sam on that." The room can still change slides and stop sharing, but after a stop, "Alex, start the presentation" gets the same answer until Sam starts it.
- "Alex, go back" or "go to" an earlier slide shows it ("Here's slide 4.") and waits; "Alex, carry on" goes back to where it was.
- If its page reconnects, it carries on a moment after it is back. If it can't hear the meeting, it stops at the end of the sentence and says so, and says nothing more until it hears again, even if Sam moves the slides meanwhile: it never talks on when it couldn't hear "please leave".
- After the last slide it takes questions with that slide up. Two minutes in questions with nothing said to Alex by name: then, once the room is quiet, it says how to bring the slides back ("Alex, start the presentation") and stops sharing. Anything said to Alex by name, "Thanks, Alex." too, starts the two minutes again, even said over that line. It stops sharing only once the room has heard that line to its end: talked over, or if its voice fails, it keeps the slides up and says it again two minutes later. While it can't hear the meeting or its page is away, it doesn't stop for this, and the two minutes start again once it can.

"Alex, please leave" works at any moment, as always: the slides are blanked at once, before the goodbye. "Alex, never mind" (or "Alex, stop") stops what it is saying and holds the slides until someone says carry on; "Alex, never mind, carry on" (or "Alex, that's okay. Carry on.") does both at once. Only Sam can end the presentation for good. Anyone can say "Alex, go to the last slide". Alex doesn't notice when someone else starts sharing their screen: say "Alex, pause" or "Alex, stop presenting".

A slide command is never a question for Alex: `why_not_answered` shows it as a slide command, and a line that talked over the slides says it held them.

## If the connection drops

The bot page talks to the service over the internet and your tunnel, and either can drop for a moment while the bot stays in the call. The page reconnects by itself, showing "Reconnecting…" meanwhile, and the meeting carries on:
- It is the same meeting for Alex: the same transcript, the same additions to the brief, and the time limit still counts from when it first connected. The consent line is not said again, unless the drop cut it off or the page didn't get all of it: then Alex says it again, in full, as soon as the page is back.
- The page plays on what it already had of Alex's voice. The transcript keeps the part of a line that reached the page, and ends it in "(cut off)" when the rest didn't.
- While the page is away, Alex hears nothing: what is said then is not heard, an answer the drop cut off is not finished, and a question asked just before the drop is kept in the transcript but not answered. Ask again once the page is back. "Alex, never mind" said just before the drop stops what the page still plays once it is back, and "Alex, please leave" still counts: Alex keeps nothing, and leaves without a goodbye, since nobody could hear one.
- If the page isn't back within a minute, the meeting ends for Alex: the bot leaves the call, and the part it heard gets minutes. If the meeting itself ended as the page went, or Alex was removed, Recall says so within seconds, and it ends at once, as it would have with the page there.
- With the [automatic tunnel](setup.md#the-automatic-tunnel), a short network drop is like any other. If the tunnel's program itself ends, its address is gone, the page can't come back, and the meeting ends for Alex after that minute. Send it in again once the tunnel has its new address, a few seconds later as a rule.

## If Alex doesn't answer

While the meeting is on, ask your coding session (Claude Code, Codex or OpenCode) "why didn't Alex answer that?". Its `why_not_answered` tool gives the last lines Alex heard (up to 50), each with what Alex did with it and why, by the rules below: not said to it, talked about rather than to, said to it but asking nothing (thanks, or a hello with nothing asked after it), only "um", heard while its page was reconnecting, said during the consent line and answered after it, read with the line before or after it (a question said in two goes, or two questions together), a reply window that had closed (one that closed less than a minute before the line), handed to your session and whether its answer came, or that no session could take it (the meeting-assistant wasn't running), cut off (talked over or told never mind before the page had played all of the answer, asked something else while the answer was still going out, the page going, or the consent line coming due just as it answered), told never mind, or a Claude or ElevenLabs error. The session finds the line and explains it. This view is kept only in the service's memory, never in a file or the log, and only your session can read it, over its link on the control socket. It goes when the meeting ends, and at once with the transcript when Alex is asked to leave or removed.

After the meeting, or to go further, read the meeting's transcript (`data/transcripts/`, see [Minutes](minutes-and-data.md#minutes)), check the line against the rules here, and look in the service's log (it never holds what was said in a meeting): the Terminal running `npm start` (or `agentvoice start`), or `data/agent-voice.log` when it runs as a service (`scripts/install-service.sh`, or `agentvoice service install` from npm, has launchd or systemd write it there; follow it with `tail -f data/agent-voice.log`, or `tail -f ~/.agentvoice/data/agent-voice.log` from npm):
- **Nothing anyone said is in the transcript**: speech isn't reaching Deepgram. Check the log shows `[audio] session started for bot ...` once the bot is in the call, then `[stt] connected to Deepgram`.
- **In the transcript, but not answered**: the line wasn't for Alex. `why_not_answered` names which of these it was. After the meeting, the log's `[turn]` lines say at what time (UTC) Alex let a line with its name in it pass, and why. If your question has neither such a line nor a `[timing]` one, its name most likely wasn't in the line as speech recognition wrote it: the transcript shows how it did.
  - Alex answers when the name starts the sentence ("Alex, what's the timeline?", "Good morning Alex, can you ...") or is set off by commas ("So what do you think, Alex?", "Before we start, Alex, introduce yourself."), and something is asked: a question or a request. Words such as "sorry", "actually", "wait", "quick question", "one more thing" or "in terms of pricing" between the name and the question are fine, with or without commas. The question can also come in the next sentence ("Alex, quick question. How much is it?", "Hi, Alex. Can you tell me about pricing?", "Sorry, Alex. Can you repeat that?"), but not after thanks, praise, "yes", a goodbye or "Alex, hold on.", and not when that sentence is for someone else or the room ("Hi Alex. Sarah, can you share your screen?", "Hi Alex. Can we start?", "Alex, no. What do you think, Sarah?"). So after a hello, a question meant for the room is answered unless it is plainly the room's ("Hi Alex. Is the API ready?" is answered; "Hi Alex. Who is next?" isn't).
  - Not a question, so not answered as one: talking about Alex ("I asked Alex yesterday", "By the way, Alex is recording this", "Alex, Sam's assistant, is recording this, is that OK?", "Alex has it covered"); thanks and praise ("Thanks, Alex", "Thanks Alex, take care", "Alex, excellent answer"); asking Alex to wait or putting it off ("Alex, please wait", "Alex, give me a second", "Alex, we'll come back to you"), which lets a question Alex is still checking with your session carry on; and the host moving on ("Thanks Alex, who's next?", "Thanks Alex, next question.", "Cheers Alex, what do you think, Sarah?"). Telling Alex to stop ("Alex, please stop", "Alex, never mind") stops what it is doing without an answer (see [Joining, leaving and stopping](#joining-leaving-and-stopping)), but "Alex, forget that, what's the launch date?" is a new question, and Alex answers it.
  - A hello or a goodbye by name gets one back, and a tease may get a light line ([Hellos and jokes](#hellos-and-jokes)).
  - A request starts with a verb Alex knows: "tell us", "summarise", "bring us up to date", "create", "send", "let us know", "I need the pricing" and the like. It can't do everything it is asked (it can't send an email, say), but it answers. "Moving on to pricing, Alex can you give us the numbers?" and "Could Alex summarise that for us?" count too. "Can Alex join tomorrow?" doesn't: it is about Alex.
  - A pause doesn't lose a question. What is said within 4 seconds of a question, before the meeting has heard more than about a second of the answer, is read with it: "Alex, can you tell us" ... "what the timeline is?" gets one answer, and so do "What's the timeline?" ... "Alex?" and "Alex, about the budget" ... "how much is left?". A second question for Alex before it has answered the first gets both answered. Deepgram doesn't say who spoke, so other people's talk straight after a question can be read with it too, and Alex is told it may be. With names turned on, Alex can tell them apart when it is clear who spoke: see [What Alex does with it](speaker-names.md#what-alex-does-with-it). "Never mind" needs no name then.
  - Alex doesn't start an answer over someone who is still talking: it waits for them to finish.
  - When Alex ends an answer with a question, the next thing anyone says within 30 seconds is taken as the reply, without the name. Saying just "Alex?", or only announcing a question ("Alex, I have two questions.", "Alex, I wanted to ask about pricing."), makes the next thing said within 10 seconds go to Alex. With names turned on, it lets what others say to each other pass meanwhile ([What Alex does with it](speaker-names.md#what-alex-does-with-it)).
  - Some lines are missed on purpose, because catching them would make Alex answer remarks. Say the name again and they work. Speech recognition often leaves out commas and question marks, so: a name at the end counts without a comma only after "think", "say" and the like ("what do you think Alex"), or when the question mark is there and the question is whole without the name ("Can you hear me Alex?", "So what is the plan Alex?", but not "Did you try Alex?"). With no comma after the name, "Alex is ..." or "Alex did ..." reads as a remark unless "it", "you", "we" or the like follows ("Alex is it ready" asks, "Alex is the API ready" doesn't), and "Alex has it ..." asks only as "Alex has it been ...". A yes/no question about a thing needs its question mark, even with the comma: "Alex, is the API ready?" asks, "Alex, is the API ready." doesn't. Someone else's name at the end needs its comma: without them, "Cheers Alex, what do you think, Sarah?" is answered. After thanks, one capitalised word on its own is taken as the next speaker called on, so "Thanks Alex, Sarah?" is ignored, and so is "Thanks Alex, Okta?" ("Alex, Okta?" asks). So is a name on its own after a hello: "Hi Alex, Sarah?" and "Hi Alex. Sarah?" are ignored. In a sentence of its own any one word is, so "Hi Alex. Pricing?" is ignored too (a question word still asks: "Hi Alex. Why?"). After "stop" or "forget that", a new question has to start like one: "Alex, forget that, what's the launch date?" is answered, "Alex, forget that, the launch date?" isn't. And after "Thanks Alex." or "Alex, wait." a question in the next sentence isn't taken as Alex's (after "Hi, Alex." it is).
  - Speech recognition sometimes writes the name as Alec, Aleks or Alexa, so these count too, and so do "Ionics", "Elix" and "Monics" as the first word or after "hey", "hi", "OK" or "so" ("Hey Ionics, ..."). Real first names such as Alexis or Alix don't, so Alex stays quiet when someone talks to a colleague. Leaving is stricter: see above. These lists are Alex's own: with another name you set your own (see [Choosing the assistant's name](choosing-a-name.md)).
  - Deepgram is told to listen out for the assistant's name, your name (`OWNER_NAME`) and your company (`COMPANY_NAME`, if set). Add other names and product words with `DEEPGRAM_KEYTERMS` in `.env`, comma-separated. Deepgram takes up to 100 terms and about 500 tokens in all; terms past that are left out, with a `[stt]` warning in the log.
- **"Sorry, something went wrong there. You can ask me again."**: Claude or ElevenLabs failed, before the answer or partway through it. Asking again usually works. The log shows a `[turn]` line with the error. Alex says it from the audio kept on your computer, so also when ElevenLabs is what failed. The bot page, which the meeting sees as Alex's camera, only says "couldn't answer that" (or "can't hear the meeting", see below, or "can't start" when the meeting's session couldn't start, with a key not set, say): the error itself is only in the log.
- **Slow to answer**: the log has a `[timing]` line for each question, with times only, never what was said. See [If Alex is slow](#if-alex-is-slow).
- **"can't hear the meeting" on the bot page**: speech recognition has been unreachable for 5 seconds, or Deepgram refused the key or the account (no credit left, say); the `[stt]` lines in the log say which. When Deepgram drops the stream, or the stream sends nothing back for 5 seconds while the meeting's audio goes to it (a connection that died without closing, after this computer changed network, say), the service opens another as soon as more of the meeting's audio comes in, and keeps trying (after half a second, then 1, 2, 5 and 10 seconds, then every 30 seconds), so a blip shows nothing, and the message clears by itself once speech recognition is back. A refusal is not tried again during that meeting: fix the key or the account (`npm run check` tries the key). Words said while it was unreachable are not heard, apart from the last 2 seconds before it came back; a sentence it was in the middle of when the stream dropped is kept as far as it got.

## If Alex is slow

The meeting can see that Alex heard: its camera shows "Thinking…" from the question to the answer, and "Go ahead, I'm listening." while the next thing said goes to it without its name (after just "Alex?", or an answer that ended on a question; [with names turned on](speaker-names.md#what-alex-does-with-it), not everything others say). When Claude has not started an answer after 4 seconds, Alex says "One moment.", "Let me think." or "Give me a second." once, unless someone is talking. Talking over that stops only that line: the answer still comes.

The service's log has one line for each question, once Alex has dealt with it:

```text
[timing] answered: first sound 1.62 s after the turn ended (Claude 1.05 s (first words 0.78 s), voice 0.57 s); the turn ended 0.61 s after its last word; prompt cache hit
```

- **first sound** is when Alex's voice went out to the bot page, counted from when Deepgram decided the speaker had finished. The internet between you, the bot and the meeting comes on top.
- **the turn ended ... after its last word** is how long Deepgram took to decide that. "turn ended by timeout" means it never became sure, and waited out its limit (5 seconds of silence).
- **Claude** ("the model" with [another provider](models.md)) is the time to the first whole sentence, which is when Alex can start to speak. **voice** is ElevenLabs's time for the first of it.
- **waited for someone talking** and **waited for the consent line** are Alex holding back on purpose.
- **the owner's session answered at ...** is on a question handed to your coding session, usually the slowest kind. "whether it was still wanted took ..." after it means that people had talked on meanwhile, so Claude read what they said first ([When the meeting has moved on](#when-the-meeting-has-moved-on)). "the last of its 3 parts came at ..." means that the session sent its answer in parts, and Alex began with the first ([Answers in parts](claude-code.md#answers-in-parts)). What the brief already says never goes there, so a fuller brief is the best cure.
- **prompt cache miss** means Claude read the rules, the brief and any slides afresh. That is normal for the first question of a meeting, after an hour with none, and after the brief changes. On most lines, it means something is wrong.
- A `[tts]` line ending in "trying once more" just before it means ElevenLabs failed or was too slow, and the voice was asked for again. That time is counted in **voice**.

The first word is what came of the question, as `why_not_answered` has it: `joined` was read with the line after it, which has a line of its own.
