# Taskglow Agentic: results from real runs

Run on 25 Dec 2026 with MODEL\_NAME. Each request was run once.
Time, model calls, tool calls and tokens are the numbers shown by the agent page after each run.

## Summary

|#|Request|Tools used|Model calls|Tool calls|Time|Tokens|Result|
|-|-|-|-|-|-|-|-|
|1|What is the weather in Mumbai tomorrow? Should I plan an outdoor task?|`get\_weather`|2|1|5.8 s|2629|Correct: the answer matches the tool's data|
|2|Calculate the sum of the exponential values of the first 6 Fibonacci numbers.|`calculator`|2|1|5.9 s|2713|Correct: 3162.28, checked separately|
|3|What is 10 divided by 0, and then what is 10 divided by 4?|`calculator` (twice)|2|2|1.7 s|2605|Correct: explained the error and answered 2.5|
|4|Do I have 90 free minutes tomorrow? If so, add "Team meeting" at the first free slot (high priority) and tell me the weather in Mumbai.|`find\_free\_slot`<br />`add\_task`<br />`get\\\_weather`|3|3|5.5 s|4716|Correct: added the task at 15:30 to 17:00 and gave the weather|
|5|what is the whether in gurugram next week|`get\\\_weather`|2|1|4.2 s|2742|Finished; Failed: gave no forecast|
|6|Show my pending tasks and tell me which one is most urgent.|`list\_tasks`|2|1|3.0 s|3171|Correct: listed 6 tasks and picked the earliest high-priority one|

* All 6 runs finished. The 3 answers that were checked (runs 1 to 3) were correct.
* Average time was 4.4 s per request, from 1.7 s to 5.9 s.
* Average use was 3096 tokens per request. The request with the most steps (run 4) used the most, 4716.

## Run 1: using live data

1. The model chose `get\_weather` with city "Mumbai" and date 2026-12-26, which it worked out from "tomorrow".
2. The tool returned a maximum of 28°C, a minimum of 22.2°C and a 0% chance of rain.
3. The model used that result to answer that it is a good day for an outdoor task.

!\[Run 1: weather request](agent-run.png)

## Run 2: exact calculation

The model did not do the sum itself. It sent this expression to the `calculator` tool:

```
exp(fib(1)) + exp(fib(2)) + exp(fib(3)) + exp(fib(4)) + exp(fib(5)) + exp(fib(6))
```

The tool returned 3162.2823028233415. This counts the first 6 Fibonacci numbers as 1, 1, 2, 3, 5, 8.

!\[Run 2: calculator request](run-calculator.png)

## Run 3: recovering from an error

1. The model made two `calculator` calls in one turn: `10 / 0` and `10 / 4`.
2. The first returned the error "Division by zero". The agent sent it back to the model instead of stopping.
3. The second returned 2.5.
4. The final answer explained that dividing by zero is undefined and still gave 2.5.

!\[Run 3: error handling](run-error.png)

## Limitations

* Each request was run only once, so the times are examples, not averages for that request.
* In run 2 the final answer showed raw formatting marks such as `\*\*` and `$\\text{fib}$`, because the page displays plain text.

