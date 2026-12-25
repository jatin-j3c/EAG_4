# Taskglow Agentic

A Chrome extension that manages tasks (start and end time, priority, marked done only by you), shows them in a
side panel, as a screen saver, as icon badge counts and as start / overdue notifications.

**New in v2: AI quick add.** Type a task in plain English, a model (Gemini Flash, or any local Ollama model)
streams back a JSON object, the extension validates it against a schema (retrying once with the error message if
needed) and fills the task form for you to confirm.

> Demo video: https://www.youtube.com/watch?v=iw9MZbVKTHw
>
> LLM logs (full conversations, tool calls and results): \[docs/LLM-LOGS.md](docs/LLM-LOGS.md)
>
> Agent test runs: \[docs/AGENT-RESULTS.md](docs/AGENT-RESULTS.md)

## Which tools the agent used in each example

The agent has five tools: `calculator`, `get\_weather`, `list\_tasks`, `find\_free\_slot` and `add\_task`.
These examples were run with gemini-3.5-flash-lite on 26 Dec 2026.

|#|Example request|Tools the agent used, in order|Full log|
|-|-|-|-|
|1|What is the weather in Mumbai tomorrow? Should I plan an outdoor task?|`get\_weather`|[log](docs/logs/01-weather.md)|
|2|Calculate the sum of the exponential values of the first 6 Fibonacci numbers.|`calculator`|[log](docs/logs/02-calculator.md)|
|3|What is 10 divided by 0, and then what is 10 divided by 4?|`calculator`, then `calculator`, then `calculator`|[log](docs/logs/03-error-recovery.md)|
|4|Do I have 90 free minutes tomorrow? If so, add "Team meeting" at the first free slot (high priority) and tell me the weather in Mumbai.|`find\_free\_slot`, then `get\_weather`, then `add\_task`|[log](docs/logs/04-multi-step.md)|
|5|what is the whether in gurugram next week|`get\_weather`|[log](docs/logs/05-weather-next-week.md)|
|6|Show my pending tasks and tell me which one is most urgent.|`list\_tasks`|[log](docs/logs/06-task-list.md)|

## Install

1. `chrome://extensions` -> turn on **Developer mode** -> **Load unpacked** -> choose this folder (the one that contains `manifest.json`).
2. Click the Taskglow Agentic icon: the side panel opens on the right.

### Connect a model

**Gemini (free tier)** - create a key at [https://aistudio.google.com/app/apikey](https://aistudio.google.com/app/apikey), then in the side panel open
**AI quick add -> AI settings**, choose *Gemini*, pick a model (default `gemini-3.5-flash-lite`) and paste the key.
The key is stored only in this browser (`chrome.storage.local`, unencrypted) and is sent only to
`generativelanguage.googleapis.com`, in the `x-goog-api-key` header (never in a URL). It is not in this repository.

**Gemini with the key in a file on your computer (recommended)** - the key is never typed into the extension.
Put it in `%USERPROFILE%\\.taskglow\\.env` (outside this repository) as `GEMINI\_API\_KEY=...`, run `node proxy/proxy.js`
(or `proxy\\start-proxy.bat`), then in AI settings set **Key source = Local proxy** and press **Test proxy**.
The proxy reads the file on every request, adds the key server-side, forwards only the two Gemini generate endpoints,
and refuses any caller that is not a Chrome extension. Details: [proxy/README.md](proxy/README.md).

**Ollama (local, no key)** - install Ollama, `ollama pull llama3.2`, then start it so that it accepts the extension:

```
OLLAMA\_ORIGINS=chrome-extension://\* ollama serve
```

In AI settings choose *Ollama* and the model name.

## How AI quick add works

```
plain English ──► model (streaming) ──► parse JSON ──► JSON-schema check ──► sanity check ──► form
                       │                                      │ fails
                       └──────── ONE retry: send back the model's reply + the exact errors ◄┘
```

* **Streaming** - Gemini `streamGenerateContent?alt=sse` (server-sent events) and Ollama `/api/chat` (one JSON object per line). The text appears in the panel while it arrives.
* **Schema** (`llm.js`, `SCHEMA`):

```json
  { "title": "string, 1-120 chars", "start": "YYYY-MM-DDTHH:mm", "end": "YYYY-MM-DDTHH:mm", "priority": "high | medium | low" }
  ```

all four required, no extra keys. The API is asked to enforce it (`responseJsonSchema` for Gemini, `format` for Ollama), and **every reply is validated again locally** because nothing the model returns is trusted.

* **Validation** - own small validator (no `eval`, so it works under Manifest V3): type, enum, required, extra keys, length, pattern; then rules a schema cannot express (real calendar date, `end` later than `start`).
* **Retry once** - if a reply is not valid JSON, fails the schema, or fails the sanity check, the extension sends the model its own reply plus a list of the errors and asks for a corrected JSON object. If the second reply is also invalid the user sees the errors and the form is left untouched.
* If the Gemini API answers 400 to the schema field, the request is automatically repeated without it (then without the JSON mime type) and the reply is still validated locally; the benchmark records which features were dropped.
* Rate limits (HTTP 429) are shown with the wait time; the benchmark waits and retries that case without counting the wait as latency.

## Benchmark (baseline task set on two models)

Open the panel -> **Benchmark** (or open `benchmark.html`). It runs `benchmark/tasks.json` - 15 plain-English requests
with one exact expected answer each, all resolved against the same fixed "current time" (Mon 2026-12-21 10:20) - on
Model A and Model B and produces a table. Defaults: `gemini-3.5-flash-lite` vs `gemini-3.5-flash`; change either to any
Gemini or Ollama model.

|Column|Meaning|
|-|-|
|**Success**|reply is schema-valid **and** title keyword, priority, start and end all equal the expected answer|
|**Valid JSON (1st try)**|first reply parsed and passed schema + sanity checks, before any retry|
|**Valid JSON (after retry)**|same, after the single allowed retry|
|**Median latency**|total wall time per request, including the retry if one happened|
|**Median time to first token**|time until the first streamed text arrived|
|**Est. cost / 100 requests**|tokens used x paid-tier price per model (`PRICES` in `llm.js`). The free tier bills $0, Ollama is $0 (local).|

Use **Copy markdown table** and paste it into [docs/RESULTS.md](docs/RESULTS.md). The free tier is rate-limited
(roughly 5-15 requests per minute depending on the model), so the default pause between requests is 4 s; a full run
takes a few minutes.

## Tests

No real API is called in the tests; they use local mock Gemini and Ollama servers.

```
node --test tests/llm.test.js     # streaming, validation, retry, 429, fallback, Ollama (14 tests)
node --test tests/proxy.test.js   # key proxy: key added server-side, origin and path checks, no leaks (12 tests)
node tests/ui.test.js             # side panel + benchmark page in headless Chromium (needs: npm i playwright)
```

## Layout

|File|Purpose|
|-|-|
|`manifest.json`|Manifest V3; host permissions only for Gemini and local Ollama|
|`proxy/`|optional local key proxy (Node, no dependencies)|
|`llm.js`|providers, streaming, schema validator, retry, metrics (no DOM, also runs in Node)|
|`ai-config.js`, `ai-ui.js`|AI settings and the quick-add box|
|`benchmark.html`, `benchmark.js`, `benchmark/tasks.json`|benchmark runner, scoring and task set|
|`background.js`|service worker: badge, icon, notifications, screen saver trigger (no polling, no AI calls)|
|`sidepanel.html`, `tasks.html`, `manager.js`, `common.js`|task manager UI|
|`screensaver.\*`|screen saver|

## Performance and privacy

* All AI calls run in the open page, never in the background worker; when the panel is closed the extension makes no network requests.
* The background worker wakes only for its own alarm (next start / end time), storage changes and the idle event.
* Task text you type into AI quick add is sent to the model provider you choose (Google for Gemini, your own machine for Ollama). Free-tier Gemini requests may be used by Google to improve its products - use Ollama if that matters.

## Agent (v3.0.0)

Click **Agent** in the side panel. The agent calls the LLM in a loop (Gemini native function calling with call ids and parallel calls, or JSON text for other models), sends the full history each time, uses five tools (`calculator`, `get\_weather`, `list\_tasks`, `find\_free\_slot`, `add\_task`) and shows every thought, tool call and result. See [docs/AGENT.md](docs/AGENT.md).

Extra permissions in v3.0.0: `https://api.open-meteo.com/\*` and `https://geocoding-api.open-meteo.com/\*` (weather tool, no key needed).

