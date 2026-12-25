# Taskglow Agentic: results from real runs

Run on 26 Dec 2026 with gemini-3.5-flash-lite. Each request was run once.
Model calls, tool calls and tokens come from the log of each run.

## Summary

| # | Request | Tools used, in order | Model calls | Tool calls | Tokens | Result | Log |
|---|---|---|---|---|---|---|---|
| 1 | What is the weather in Mumbai tomorrow? Should I plan an outdoor task? | `get_weather` | 2 | 1 | 2638 | Correct: the answer matches the tool's data | [log](logs/01-weather.md) |
| 2 | Calculate the sum of the exponential values of the first 6 Fibonacci numbers. | `calculator` | 2 | 1 | 2677 | Correct: 3162.28, checked separately | [log](logs/02-calculator.md) |
| 3 | What is 10 divided by 0, and then what is 10 divided by 4? | `calculator`, then `calculator`, then `calculator` | 3 | 3 | 3973 | Correct: explained the error and answered 2.5, but repeated one calculation | [log](logs/03-error-recovery.md) |
| 4 | Do I have 90 free minutes tomorrow? If so, add "Team meeting" at the first free slot (high priority) and tell me the weather in Mumbai. | `find_free_slot`, then `get_weather`, then `add_task` | 3 | 3 | 4610 | Correct: added the task on 27 Dec, 09:00 to 10:30, and gave the weather | [log](logs/04-multi-step.md) |
| 5 | what is the whether in gurugram next week | `get_weather` | 2 | 1 | 2726 | **Partly correct: gave 25 to 27 Dec, not next week** | [log](logs/05-weather-next-week.md) |
| 6 | Show my pending tasks and tell me which one is most urgent. | `list_tasks` | 2 | 1 | 3480 | Correct: listed all 7 tasks and picked the earliest high-priority one | [log](logs/06-task-list.md) |

- 5 of 6 requests were answered correctly. Run 5 was partly correct.
- The 6 runs used all five tools, with 14 model calls and 10 tool calls in total.
- Average use was 3351 tokens per request. The request with the most steps (run 4) used the most, 4610.

## Notes on each run

1. **Weather:** the model worked out that "tomorrow" was 2026-12-27. `get_weather` returned 21.1°C to 27.7°C and a 2% chance of rain, and the answer used those numbers.
2. **Exact calculation:** the model sent the whole sum to `calculator` instead of working it out itself. The first 6 Fibonacci numbers are counted as 1, 1, 2, 3, 5, 8.
3. **Error recovery:** the model asked for `10 / 0` and `10 / 4` in one turn. The first returned an error, which was sent back to the model. It then repeated `10 / 4`, which it did not need to do, and gave the right answer.
4. **Several steps:** the model called `find_free_slot` and `get_weather` in one turn. It used the free slot to call `add_task`. Run 6 shows the new task in the list.
5. **Next week's weather:** the model called `get_weather` without a date, so the tool returned its default 3 days, 25 to 27 Dec. The answer listed them, including a day that had already passed, and did not say they were not next week.
6. **Task list:** `list_tasks` returned 7 pending tasks. The model chose "Review meeting" (10:00, high priority). "Standup" starts earlier but has medium priority.

## Earlier runs, 25 Dec 2026

The same 6 requests were run once the evening before. The dates and numbers in the screenshots are from these runs.

| # | Model calls | Tool calls | Time | Tokens | Result | Screenshot |
|---|---|---|---|---|---|---|
| 1 | 2 | 1 | 5.8 s | 2629 | Correct | [agent-run.png](agent-run.png) |
| 2 | 2 | 1 | 5.9 s | 2713 | Correct | [run-calculator.png](run-calculator.png) |
| 3 | 2 | 2 | 1.7 s | 2605 | Correct | [run-error.png](run-error.png) |
| 4 | 3 | 3 | 5.5 s | 4716 | Correct | [run-multistep.png](run-multistep.png) |
| 5 | 2 | 1 | 4.2 s | 2742 | Failed: gave no forecast | [run-incomplete.png](run-incomplete.png) |
| 6 | 2 | 1 | 3.0 s | 3171 | Correct | [run-tasks.png](run-tasks.png) |

The two sets show that the same request can go differently each time. Request 3 took 2 tool calls in one run and 3 in the other,
and request 5 failed in one run and was partly answered in the other.

## Limitations

- `get_weather` covers only 7 days, so it cannot give a full forecast for next week.
- "Answered" in a log, or "Done" on the agent page, means the loop ended. It does not mean the answer was right (see request 5).
- Some final answers show raw formatting marks such as `**`, because the page displays plain text.
