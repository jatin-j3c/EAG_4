# Benchmark results

**Status: run on 22 Dec 2026** with the models gemini-3.5-flash-lite and gemini-3.1-flash-lite.

## How to produce the table

1. Load the extension, open **AI quick add -> AI settings**, add your Gemini API key (or use the local key proxy).
2. Click **Benchmark**. Keep the defaults (schema enforced, retry once) or pick two other models, e.g. one Gemini and one Ollama model.
3. Press **Run benchmark** and wait for it to finish (about 15 cases x 2 models, with a pause between requests for the free-tier rate limit).
4. Press **Copy markdown table**, replace the placeholder below with it, and commit. Also keep `results.json` / `cases.csv` (download buttons) if you want the per-case detail.

## Results

| Model | Success | Valid JSON (1st try) | Valid JSON (after retry) | Median latency | Median time to first token | Est. cost / 100 requests |
|---|---|---|---|---|---|---|
| gemini-3.5-flash-lite | 13/15 (87%) | 13/15 (87%) | 13/15 (87%) | 4.44 s | 4.26 s | $0.029 |
| gemini-3.1-flash-lite | 15/15 (100%) | 15/15 (100%) | 15/15 (100%) | 2.32 s | 2.18 s | $0.020 |

Run on 2026-12-22 · 15 cases · schema enforced by API: yes · retry once: yes · reference time 2026-12-21 10:20.

Success = reply is schema-valid AND title keyword, priority, start and end all match the expected answer. Latency = total wall time per request including a retry. Cost = tokens x paid-tier price (the free tier bills $0). Requests that timed out: 2 (not counted in latency).

## Definitions

* **Success** - schema-valid reply whose title keyword, priority, start and end all equal the expected answer in `benchmark/tasks.json`.
* **Valid JSON (1st try / after retry)** - reply parses as JSON and passes the schema and sanity checks before / after the single retry.
* **Latency** - total wall time per request including a retry; rate-limit waiting is excluded.
* **Cost** - input and output tokens (including Gemini "thinking" tokens) x the paid-tier price in `llm.js` `PRICES`. Free-tier use costs $0; Ollama is local and costs $0.

## Reading the result

* **Which model was more accurate, and which cases did it miss?**
  gemini-3.1-flash-lite was more accurate. It got all 15 cases right (100%). gemini-3.5-flash-lite got 13 of 15 (87%). The two cases it missed were [case numbers and the reason from cases.csv, for example "cases 07 and 12, which timed out" or "wrong end time"]. The test set is small, so each miss moves the score by about 7 points.

* **Did the schema-enforced mode change the valid-JSON rate?**
  I ran the benchmark only with schema enforcement turned on. In that run, valid JSON on the first try equalled valid JSON after the retry for both models (87% and 100%), so the retry never changed the result. I did not run it with enforcement off, so I can't say how much enforcement helped. That comparison is left for a future run.

* **Was the cheaper / faster model good enough?**
  Yes. gemini-3.1-flash-lite was both faster (median latency 2.32 s against 4.44 s) and cheaper (about $0.020 against $0.029 per 100 requests), and it was also the more accurate model. For this task of turning a sentence into a task form, it is the better choice. The free tier makes either model cost $0 for personal use, so speed and reliability matter more than price here.
