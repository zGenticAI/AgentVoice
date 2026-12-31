# Teams trial

A throwaway page that puts an openly named AI guest into a Teams meeting through Microsoft's own calling kit (Azure Communication Services), without Recall. It answers one question: is a Teams bot of our own worth building? It is not part of AgentVoice, uses none of its code, and is not in the npm package.

It has been run against a pretend meeting only. No one has tried it in a real Teams meeting yet: that is what it is for.

## What it finds out

| Question | Stop the project if |
| --- | --- |
| Is it let in, openly named as an AI? | It is refused, or your Teams settings block it |
| Does the meeting's sound reach it? | Microsoft's kit holds the sound back |
| Does it hear itself? | It does |
| How long until people hear it? | More than 400 ms one way, or clearly slower than Alex is today |
| Can "removed" be told from "meeting ended"? | Teams gives the wrong code for either |

It also looks at the camera picture, a shared slide, the speaking marks, the meeting chat, and what happens when Teams records.

## Before you start

- A Teams **work or school** account that can host a meeting. Personal Teams meetings don't work with this kit.
- One or two colleagues who **agree to a test with an AI guest**. Use a meeting made for this, not a real one.
- An Azure account with billing set up.
- A Mac or a Linux computer with Google Chrome, and Node 24 or later.
- If your organization runs Teams, its administrator may need to allow anonymous guests in meetings. If the guest is refused, ask them: don't try to work around it.

**Cost:** about $0.24 an hour for each guest, waiting at the door included. There are two guests, so a test of half an hour costs about 25 cents. Check [Azure's price page](https://azure.microsoft.com/pricing/details/communication-services/) for today's price.

## Set up Azure

1. Sign in at [portal.azure.com](https://portal.azure.com).
2. Search for **Resource groups** and choose **Create**. Name it `teams-trial`, pick a region near you, then **Review + create** and **Create**. Make it first: Microsoft warns that it can't always be made together with the resource. Everything can be deleted at once with it later.
3. Choose **Create a resource**, search for **Communication Services**, choose it, and then **Create**.
4. Choose your subscription, the `teams-trial` group, any name, and the data location nearest you. Then **Review + create** and **Create**. It takes a few minutes.
5. Choose **Go to resource**, then **Settings > Keys**, and copy the **Connection string** under the primary key. It starts with `endpoint=https://`.

You need no phone number, and nothing has to be connected to Teams.

## Set up the trial

From your copy of the AgentVoice repository:

```bash
git fetch origin && git switch claude/upbeat-tesla-z4utna && git pull --ff-only
```

```bash
cd experiments/teams-trial && npm install
```

```bash
cp .env.example .env && chmod 600 .env
```

Open `.env` and put the connection string after `ACS_CONNECTION_STRING=`. It is a password: don't send it to anyone. Git ignores the file.

## Run the test meeting

Start the meeting from Teams on your computer or phone, with your colleagues in it. In the meeting options, leave **Who can bypass the lobby** as it is, so that you see the guest ask to come in. Then:

```bash
npm start
```

A new Chrome window opens with the page. It uses a profile of its own and its sound is off, so the meeting isn't heard twice. If it ever asks for the microphone, choose **Block**. Keep the window open while a guest is in the meeting.

1. Tell everyone: an AI guest is joining for a test, and it records nothing.
2. Paste the meeting link and press **Join the meeting**. Let the guest in from Teams. Look for a warning that it may be a bot, and how its name is shown.
3. Ask someone to speak. The bar next to **What it hears** should move.
4. Press **Introduce itself**. Ask whether people heard it clearly. Without a voice program on your computer (a Mac has one), skip this.
5. Press **Listen 5 seconds, then repeat**, and say something at once. It plays the same 5 seconds back to the meeting.
6. Press **Let in the second test guest**, and let it in from Teams. Ask for quiet, and for headsets or muted microphones (each their own: **Mute all** mutes the test guests too, and then the page has a button to unmute them), then press **Measure the delay**. You hear short sweeping sounds for about 40 seconds.
7. Press **Share a slide**, then **Next slide**. Ask which lines people can read. Press **Stop sharing**.
8. Press **Write in the chat** and **Read the chat**. Microsoft has withdrawn this for new Azure accounts, so expect a refusal. It is tried because the documentation isn't clear.
9. If you can record in Teams, start a recording. The page should say so within a few seconds. If Teams wants everyone to agree first, the page shows a button for that. Stop the recording again.
10. Answer the yes and no questions on the page.
11. **Remove the guest** from the participant list in Teams. On the page, choose **Removed by someone** under "How did it really end?".
12. Join again with the same link. This time, **end the meeting for everyone** from Teams, and choose **The meeting was ended for everyone**.

If you have time, and you are in the meeting from a phone or another computer, add this between steps 11 and 12. Join again and turn off this computer's network for 20 seconds: the guest should come back by itself. Then turn it off for about three minutes, until the page says it is out of the meeting, turn it on again, and choose **The network was cut**.

Then press **Copy the report**, or take the newest `.md` file in the `reports` folder. It holds no names, no link and nothing anyone said, so you can paste it into the session with Claude.

To finish, press **Leave** if a guest is still in, then Ctrl-C in the terminal. That also deletes the two guests at Azure and Chrome's profile, so don't just close the window or the terminal.

To run it without a window, as a server would, the guest joins, measures, shares for 12 seconds and leaves by itself. Let both guests in from Teams:

```bash
npm start -- --headless "<Teams meeting link>"
```

## What goes where

- The meeting's sound goes through Microsoft's servers to the page, as for any Teams participant. The page keeps the last 20 seconds in memory and writes none of it down.
- Microsoft's kit sends usage data to Microsoft, as its licence says.
- The Azure key stays in the program on your computer. The page gets tokens that work for 3 hours at most.
- The page is served to your computer only, at an address with a new secret each time.
- Nothing goes to Recall, Deepgram, Anthropic or ElevenLabs.
- When Teams records or transcribes, everyone in the meeting must be told. Teams tells its own users, and this page shows it too.

## Clean up

Delete the resource group in the Azure portal, delete `.env`, and end the meeting. The program deletes the two guests at Azure and Chrome's profile when it stops.

Microsoft's kit is licensed for building and testing your own applications, not for passing on. So `node_modules` and the built page are never committed.

## Tests

```bash
npm run typecheck && npm test
```

The tests run the whole page in Chrome without a window, with a pretend meeting that is 120 ms late in place of Microsoft's kit.
