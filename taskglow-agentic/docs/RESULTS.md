# Benchmark results

**Status: not run yet.** Run the benchmark with your own API key and paste the table below. The numbers depend on
your key, your region and the current model versions, so they cannot be pre-filled.

## How to produce the table

1. Load the extension, open **AI quick add -> AI settings**, add your Gemini API key.
2. Click **Benchmark**. Keep the defaults (Model A `gemini-3.5-flash-lite`, Model B `gemini-3.5-flash`, schema enforced, retry once) or pick two other models, e.g. one Gemini and one Ollama model.
3. Press **Run benchmark** and wait for it to finish (about 15 cases x 2 models, with a pause between requests for the free-tier rate limit).
4. Press **Copy markdown table**, replace the placeholder below with it, and commit. Also keep `results.json` / `cases.csv` (download buttons) if you want the per-case detail.

## Results

<!-- Replace this block with the copied table. -->

| Model | Success | Valid JSON (1st try) | Valid JSON (after retry) | Median latency | Median time to first token | Est. cost / 100 requests |
|---|---|---|---|---|---|---|
| _model A_ | _run the benchmark_ | | | | | |
| _model B_ | _run the benchmark_ | | | | | |

Run on: _date_ - cases: 15 - schema enforced by API: _yes/no_ - retry once: _yes/no_

## Definitions

* **Success** - schema-valid reply whose title keyword, priority, start and end all equal the expected answer in `benchmark/tasks.json`.
* **Valid JSON (1st try / after retry)** - reply parses as JSON and passes the schema and sanity checks before / after the single retry.
* **Latency** - total wall time per request including a retry; rate-limit waiting is excluded.
* **Cost** - input and output tokens (including Gemini "thinking" tokens) x the paid-tier price in `llm.js` `PRICES`. Free-tier use costs $0; Ollama is local and costs $0.

## Reading the result (fill in after the run)

* Which model was more accurate, and which cases did it miss? (see `cases.csv`)
* Did the schema-enforced mode change the valid-JSON rate? Try a second run with "Enforce the JSON schema in the API" turned off.
* Was the cheaper / faster model good enough?
