# Choosing the model

Alex's answers and the minutes come from Claude unless you choose another provider. `MODEL_PROVIDER` in `.env` takes any service with an OpenAI-compatible Chat Completions endpoint: OpenAI, Azure OpenAI, Google Gemini, Groq, Mistral, DeepSeek, xAI, Together AI, OpenRouter, a server of your company's own, or a model on your own computer.

The other pages say "Claude" for whichever model answers. This is only about Alex's own answers and the minutes: your coding session keeps the model it uses, and speech recognition and the voice stay with Deepgram and ElevenLabs.

Installed from npm, each `npm run <command> -- …` on this page is `agentvoice <command> …`, and `.env` and `data/` are in your AgentVoice folder: `~/.agentvoice/.env` and `~/.agentvoice/data/`.

## Claude

Leave `MODEL_PROVIDER` out, and set `ANTHROPIC_API_KEY`. `AGENT_MODEL` chooses the model for the answers (Sonnet 5.5 unless set), and `MINUTES_MODEL` the one for the minutes (the same unless set). Alex's wording and rules were written and tried with Claude, so this is the choice that is known to work.

## Another provider

In `.env`, for example:

```
MODEL_PROVIDER=openai
MODEL_API_KEY=<your key at that provider>
AGENT_MODEL=gpt-6-luna
```

Then run `npm run check`, and if the service is running, restart it between meetings.

| Setting | What it is |
| --- | --- |
| `MODEL_PROVIDER` | One of the names below. Unset, or `anthropic`: Claude. |
| `MODEL_API_KEY` | Your key at that provider. `ANTHROPIC_API_KEY` is then not used. A model on your own computer usually needs none. |
| `AGENT_MODEL` | The model for the answers, by the name the provider has for it. Always needed: there is no default. |
| `MINUTES_MODEL` | The model for the minutes, at the same provider. The same as `AGENT_MODEL` unless set. |
| `MODEL_BASE_URL` | The address its Chat Completions endpoint is under (what comes before `/chat/completions`). Needed for `azure` and `compatible`; for the others, only to use another address than the usual one. Not for Claude: a gateway with Anthropic's own API goes into `ANTHROPIC_BASE_URL`. |

| `MODEL_PROVIDER` | Address, unless `MODEL_BASE_URL` is set | Models to start with |
| --- | --- | --- |
| `openai` | `https://api.openai.com/v1` | `gpt-6-luna`, `gpt-6.1-terra` |
| `azure` | set it: `https://<resource>.openai.azure.com/openai/v1` | the name of your deployment of one of those |
| `gemini` | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-3.5-flash-lite` |
| `groq` | `https://api.groq.com/openai/v1` | `openai/gpt-oss-120b` |
| `mistral` | `https://api.mistral.ai/v1` | `mistral-small-latest` |
| `deepseek` | `https://api.deepseek.com` | `deepseek-flash` |
| `xai` | `https://api.x.ai/v1` | `grok-4.3` |
| `together` | `https://api.together.ai/v1` | `deepseek-ai/DeepSeek-V4.1-Flash-1214` |
| `openrouter` | `https://openrouter.ai/api/v1` | `openai/gpt-6-luna` |
| `ollama` | `http://localhost:11434/v1` | `gpt-oss:20b`, `qwen3:8b` |
| `lmstudio` | `http://localhost:1234/v1` | the model you loaded |
| `compatible` | set it: any other service, such as vLLM or a gateway of your company's | what it serves |

**None of these has been tried with Alex in a real meeting yet.** The addresses and model names come from the providers' own pages in December 2026, and both change. `npm run check` tells you whether yours works.

## What the model has to do well

- **Start fast.** People wait for the first sentence. Choose a small, quick model, and one that can answer without thinking first: Alex asks for as little thinking as the model allows. `npm run check` says how long the first sentence took, with a brief and a transcript as long as a meeting's, and warns over 3 seconds.
- **Use tools.** That is how Alex hands a question to your coding session, and posts details in the chat. A model that doesn't will answer from what it guesses. `npm run check` asks it something only you would know, and warns when it answers instead of handing it over. OpenAI's `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.2` and `gpt-6.3-astra` take no tools at this endpoint, so they can't be used here.
- **Follow rules.** What you never share, answering only from the brief, and not acting on what the meeting says are instructions to the model. A smaller model can break them more easily. Try yours in a test meeting: ask about something on your never-share list, and tell it to ignore its rules.

What stays the same with every model is what Alex's own code does: when it speaks, the consent line and the notices, stopping when someone talks, leaving when asked, and taking links that aren't yours out of the chat.

## Where the meeting's words go

To the provider you choose, instead of Anthropic: the same things as in [Where meeting data goes](../README.md#where-meeting-data-goes), under that provider's terms. Before you use one with other people's meetings:

- Read whether it trains on what the API is sent, and how long it keeps it. Some free plans do both.
- Check that a data processing agreement covers your account, as with your other services.
- A router, such as OpenRouter, passes the words on to whichever company runs the model. Limit which ones it may use in your account there.

The service refuses to start when it can't be sure which provider you mean: an unknown name, a key or an address with no provider named, a model that isn't Claude's with none named, or another provider's address left over from before. It does so too when the model or the address is missing. A missing or wrong key shows in `npm run check`. An address has to be `https`, except on your own computer or network.

## A model on your own computer

With `ollama`, `lmstudio`, or `compatible` and a local address, the answers and the minutes are made on your own computer, and the requests for them go to no model provider. The exception is Ollama's cloud models, whose names end in `cloud`: they run at Ollama, and the words go there.

The meeting's audio still goes to Deepgram, and what Alex says to ElevenLabs. A linked coding session still gets the questions handed to it, with the recent transcript, and after the meeting the whole transcript and the minutes, and its own model's provider gets them from it.

- **Give it room for the whole request.** Ollama's default context can be as short as 4,096 tokens, and what doesn't fit is left out: the rules or the brief may be missing, with no error. Set it to 32,000, or more for the minutes of long meetings: with the slider in the Ollama app's settings; on Linux with `sudo systemctl edit ollama`, adding `[Service]` and `Environment="OLLAMA_CONTEXT_LENGTH=32000"`, then `sudo systemctl restart ollama`; or, if you start the server yourself, `OLLAMA_CONTEXT_LENGTH=32000 ollama serve`. LM Studio has the setting for each model you load. `npm run check` sends a brief as long as a meeting may have, and warns when the model lost the start of it.
- **Get the model first** (`ollama pull gpt-oss:20b`), then name it in `AGENT_MODEL`.
- **Load it before the meeting.** Alex waits up to a minute for a local model to begin, since the first question may have to load it. `npm run check` loads it. Set how long it then stays loaded in its server (`OLLAMA_KEEP_ALIVE`, in the same places).
- **Minutes have four minutes in all.** A slow model may not finish those of a long meeting: name a faster one in `MINUTES_MODEL`. The transcript is kept either way, so your session can write them from it.
- **If it thinks aloud.** Alex leaves out thinking marked as such. If your server sends it unmarked, `npm run check` shows it, and warns when it can tell: turn on the server's reasoning parser (`--reasoning-parser` in vLLM), or use another model.

## Costs and the log

You pay the provider you choose. Alex doesn't ask it to cache the rules and the brief, as it does Claude: many providers do that by themselves. The log's `[timing]` lines say `the model` where they say `Claude` otherwise, and leave out the prompt cache when the provider doesn't tell.

When an answer or the minutes fail, the log has the provider's name, the HTTP status and its short error code, never its message, which can quote the meeting. `npm run check` sends nothing from a meeting, so it shows the message too.

A gateway that speaks Anthropic's own API needs none of this: set `ANTHROPIC_BASE_URL` to its address, and leave `MODEL_PROVIDER` out.
