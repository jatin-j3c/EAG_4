# Taskglow agent (v3.0.0)

Taskglow can now act as a small **agent**: instead of answering in one shot, the LLM is called in a loop, uses tools for the things it cannot do alone, and you can watch every step.

Open it from the side panel with the **Agent** button (it opens `agent.html` in a tab). It uses the same model and key settings as AI quick add (including "Local proxy", so no key is stored in the extension).

## What an LLM cannot do alone, and the tool that fixes it

| Tool | Why the LLM needs it | What it does |
|---|---|---|
| `calculator` | LLMs guess at arithmetic | Safe expression parser (no `eval`): `+ - * / % ^`, `exp`, `ln`, `sqrt`, `fib(n)` and more |
| `get_weather` | The model has no live data | Open-Meteo geocoding + forecast (no API key) |
| `list_tasks` | The model cannot see your tasks | Reads your Taskglow tasks from `chrome.storage.local` |
| `find_free_slot` | Interval maths on a calendar is error-prone | Computes free gaps from your not-done tasks |
| `add_task` | The model cannot change your list | Validates and saves a new task |

Every tool has a **name**, a **description**, a **JSON schema for its arguments** (visible under "The 5 tools the agent can use" on the page) and **helpful error messages**, for example:

- `No city named "Mumbay" was found. Try the English spelling, or a larger nearby city.`
- `No free gap of 480 minutes on 2026-12-26 between 09:00 and 18:00. Free gaps: ... Try another date, a shorter duration or a wider window.`
- `Division by zero in "1/0". Check the denominator.`

The error text is sent back to the model, so it can fix its call and try again.

## How the loop works (`agent.js`)

```
Query 1                              -> LLM -> call calculator, call get_weather   -> two results (matched by id)
Query 1 + reply + results            -> LLM -> call find_free_slot                 -> result
Query 1 + all of the above           -> LLM -> final answer
```

- **Every call carries the whole history** (the page shows "sends all N messages so far" for each call).
- Two ways of calling tools, chosen with the **Tool calling** box on the agent page:
  - **Native function calling (Gemini, the default for Gemini).** The model returns structured `functionCall` parts, each with an **id**. Our code runs them and answers with `functionResponse` parts carrying the same id. The model may ask for **several calls in one turn**. The model's own parts are sent back unchanged, so Gemini 3 **thought signatures** survive. If the model answers HTTP 400 to the very first request, the agent switches to JSON text by itself and shows a note.
  - **JSON text (any model, used for Ollama).** The model replies with `{"thought", "tool", "args"}` or `{"thought", "final"}` and we parse it.
- **Arguments are always validated** against the tool's schema before anything runs. A wrong or missing field becomes an error message sent back to the model, never a crash.
- Failures (unknown tool, bad arguments, a tool error, a network error) are returned to the model as messages, and the model gets another turn.
- A guard stops the loop after 8 steps.

## Action-space design

- One job per tool, names that say the job, and every argument described with its format and an example.
- The set is small (5 tools).
- Tool results are short: `find_free_slot` returns at most 5 gaps, `list_tasks` at most 20 tasks and says how to narrow the list when there are more.
- **Reading is separated from acting.** Each description starts with `READ-ONLY.` or `CHANGES YOUR TASK LIST`, and the tool list on the page labels them. Only `add_task` writes. It is reversible (you can delete the task in Taskglow). An approval step before writes is planned for Session 6.

## The reasoning chain on screen (`agent-ui.js`)

Each step is a card: the model call, the **thought**, the **tool call** with its id and arguments, the **tool result** (or error), and finally the **answer**. A status line gives model calls, tool calls and tokens.

## Sample prompts

1. `Calculate the sum of the exponential values of the first 6 Fibonacci numbers.` (calculator; the exact value is e + e + e^2 + e^3 + e^5 + e^8 = 3162.2823...)
2. `What is the weather in Mumbai tomorrow? Should I plan an outdoor task?` (get_weather)
3. `Do I have 90 free minutes tomorrow? If so, add "Team meeting" at the first free slot (high priority).` (list_tasks / find_free_slot / add_task)
4. `Show my pending tasks and tell me which one is most urgent.` (list_tasks)

## Tests

`npm test` runs, among others, `tests/agent.test.js` (tools and both loops (native and JSON) with a scripted fake model, fake storage and fake network) and an end-to-end page test in headless Chromium against a mock Gemini server (full history each call, parallel calls answered by id, thought signature sent back, tool error recovery, fallback to JSON, task written). The model in those tests is scripted: it proves the plumbing, not the quality of any real model.

## Results from real runs

Run on 26 Dec 2026, one run per request. **5 of 6 requests were answered correctly and 1 partly.** Details are in [AGENT-RESULTS.md](AGENT-RESULTS.md), and the full conversations are in [LLM-LOGS.md](LLM-LOGS.md).

| Prompt | Model | Model calls | Tool calls | Worked? |
|---|---|---|---|---|
| What is the weather in Mumbai tomorrow? Should I plan an outdoor task? | gemini-3.5-flash-lite | 2 | 1 | Yes |
| Calculate the sum of the exponential values of the first 6 Fibonacci numbers. | gemini-3.5-flash-lite | 2 | 1 | Yes |
| What is 10 divided by 0, and then what is 10 divided by 4? | gemini-3.5-flash-lite | 3 | 3 | Yes |
| Do I have 90 free minutes tomorrow? If so, add "Team meeting" at the first free slot (high priority) and tell me the weather in Mumbai. | gemini-3.5-flash-lite | 3 | 3 | Yes |
| what is the whether in gurugram next week | gemini-3.5-flash-lite | 2 | 1 | Partly: gave 25 to 27 Dec, not next week |
| Show my pending tasks and tell me which one is most urgent. | gemini-3.5-flash-lite | 2 | 1 | Yes |

What the runs showed:

- **Several calls in one turn:** in request 4, the model called `find_free_slot` and `get_weather` in the same turn, then `add_task` once it knew the free time.
- **Error recovery:** in request 3, the "Division by zero" error went back to the model, which explained it and still answered the second part.
- **Known problem:** for "next week", the model left out the date, so `get_weather` returned its default 3 days. The answer did not say that this was not next week.

![The agent answering a weather request, 25 Dec 2026](agent-run.png)
