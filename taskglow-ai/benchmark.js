// Baseline benchmark: same task set on two models -> success, valid-JSON rate, latency, cost.
(function (root) {
  'use strict';

  /* ---------- pure helpers (also used by tests) ---------- */
  function score(exp, v) {
    if (!v) return ['no valid reply'];
    const fails = [];
    const title = String(v.title || '').toLowerCase();
    for (const k of exp.keywords || []) if (!title.includes(k.toLowerCase())) fails.push(`title lacks "${k}"`);
    const prios = [].concat(exp.priority);
    if (!prios.includes(v.priority)) fails.push(`priority ${v.priority} (want ${prios.join('/')})`);
    if (v.start !== exp.start) fails.push(`start ${v.start} (want ${exp.start})`);
    if (v.end !== exp.end) fails.push(`end ${v.end} (want ${exp.end})`);
    return fails;
  }

  const median = (a) => {
    const s = a.filter((x) => x != null).sort((x, y) => x - y);
    if (!s.length) return null;
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };

  function summarize(records) {
    const n = records.length;
    const done = records.filter((r) => !r.error);
    const costs = done.map((r) => r.cost);
    const costKnown = done.length > 0 && costs.every((c) => c != null);
    return {
      n,
      success: records.filter((r) => r.success).length,
      validFirst: records.filter((r) => r.validFirst).length,
      validFinal: records.filter((r) => r.validFinal).length,
      retried: records.filter((r) => r.retried).length,
      errors: records.filter((r) => r.error).length,
      medianLatencyMs: median(done.map((r) => r.latencyMs)),
      medianTtftMs: median(done.map((r) => r.ttftMs)),
      tokensIn: done.reduce((a, r) => a + (r.usage ? r.usage.in : 0), 0),
      tokensOut: done.reduce((a, r) => a + (r.usage ? r.usage.out : 0), 0),
      costPer100: costKnown ? (costs.reduce((a, c) => a + c, 0) / done.length) * 100 : null
    };
  }

  const pct = (a, n) => `${a}/${n} (${n ? Math.round((a / n) * 100) : 0}%)`;
  const sec = (ms) => (ms == null ? 'n/a' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`);
  const usd = (c, provider) => (provider === 'ollama' ? '$0 (local)' : c == null ? 'n/a' : `$${c < 0.01 ? c.toFixed(5) : c.toFixed(3)}`);

  function toMarkdown(run) {
    const rows = run.models.map((m) => {
      const s = m.summary;
      return `| ${m.provider === 'ollama' ? 'ollama/' : ''}${m.model} | ${pct(s.success, s.n)} | ${pct(s.validFirst, s.n)} | ${pct(s.validFinal, s.n)} | ${sec(s.medianLatencyMs)} | ${sec(s.medianTtftMs)} | ${usd(s.costPer100, m.provider)} |`;
    });
    const timeouts = run.models.reduce((a, m) => a + m.records.reduce((b, r) => b + (r.timeouts || 0), 0), 0);
    return [
      '| Model | Success | Valid JSON (1st try) | Valid JSON (after retry) | Median latency | Median time to first token | Est. cost / 100 requests |',
      '|---|---|---|---|---|---|---|',
      ...rows,
      '',
      `Run on ${run.date} · ${run.models[0].summary.n} cases · schema enforced by API: ${run.options.native ? 'yes' : 'no'} · retry once: ${run.options.retry ? 'yes' : 'no'} · reference time ${run.now.replace('T', ' ')}.`,
      'Success = reply is schema-valid AND title keyword, priority, start and end all match the expected answer. Latency = total wall time per request including a retry. Cost = tokens x paid-tier price (the free tier bills $0).' + (timeouts ? ` Requests that timed out: ${timeouts} (not counted in latency).` : '')
    ].join('\n');
  }

  function toCsv(run) {
    const q = (s) => `"${String(s == null ? '' : s).replace(/"/g, '""')}"`;
    const head = ['model', 'case', 'request', 'success', 'valid_first_try', 'valid_after_retry', 'retried', 'latency_ms', 'ttft_ms', 'tokens_in', 'tokens_out', 'cost_usd', 'problems'];
    const lines = [head.join(',')];
    for (const m of run.models) {
      for (const r of m.records) {
        lines.push([m.model, r.id, r.text, r.success, r.validFirst, r.validFinal, r.retried, r.latencyMs == null ? '' : Math.round(r.latencyMs),
          r.ttftMs == null ? '' : Math.round(r.ttftMs), r.usage ? r.usage.in : '', r.usage ? r.usage.out : '', r.cost == null ? '' : r.cost,
          r.error || r.fails.join('; ')].map(q).join(','));
      }
    }
    return lines.join('\n');
  }

  const api = { score, median, summarize, toMarkdown, toCsv };
  if (typeof module !== 'undefined' && module.exports) { module.exports = api; return; }
  root.Bench = api;
  if (typeof document === 'undefined' || !document.getElementById('benchForm')) return;

  /* ---------- page ---------- */
  const $ = (id) => document.getElementById(id);
  let TASKS = null;
  let controller = null;
  let lastRun = null;

  const sleep = (ms, signal) => new Promise((res, rej) => {
    const t = setTimeout(res, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); rej(Object.assign(new Error('Stopped'), { name: 'AbortError' })); }, { once: true });
  });
  const status = (msg, kind) => { $('status').textContent = msg; $('status').className = 'ai-status' + (kind ? ' ' + kind : ''); };

  function fillList(slot, provider) {
    $(slot + 'List').replaceChildren(...AIConfig.MODELS[provider].map((m) => Object.assign(document.createElement('option'), { value: m })));
  }

  // A request that never answers would block the whole run, so each try has a time limit.
  const TIMEOUT_MS = { gemini: 60000, ollama: 300000 };
  async function runWithTimeout(cfg, text, opts) {
    const limit = TIMEOUT_MS[cfg.provider] || 60000;
    const own = new AbortController();
    const stop = () => own.abort();
    let timedOut = false;
    const t = setTimeout(() => { timedOut = true; own.abort(); }, limit);
    controller.signal.addEventListener('abort', stop, { once: true });
    try {
      return await LLM.runTask(cfg, text, { ...opts, signal: own.signal });
    } catch (e) {
      if (timedOut && !controller.signal.aborted) throw Object.assign(new Error(`No complete reply within ${limit / 1000} s`), { name: 'TimeoutError' });
      throw e;
    } finally {
      clearTimeout(t);
      controller.signal.removeEventListener('abort', stop);
    }
  }

  async function runModel(slot, cfg, opts, onStep) {
    const records = [];
    const cases = TASKS.cases.slice(0, opts.limit);
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      onStep(`${slot}: ${cfg.model} · case ${i + 1}/${cases.length} · ${c.id}`);
      let res = null;
      let error = null;
      let timeouts = 0;
      for (let tries = 0; tries < 4; tries++) {
        try {
          res = await runWithTimeout(cfg, c.text, { now: TASKS.now, retry: opts.retry });
          break;
        } catch (e) {
          if (e.name === 'AbortError') throw e;
          if (e.status === 429 && tries < 3) {
            const wait = Math.min(e.retryAfterMs || 15000, 65000) + 500;
            onStep(`${slot}: rate limit reached, waiting ${Math.round(wait / 1000)} s then retrying this case (waiting time is not counted in latency)…`);
            await sleep(wait, controller.signal);
            continue;
          }
          if (e.name === 'TimeoutError' && ++timeouts < 2) {
            onStep(`${slot}: no reply for case ${i + 1}, trying it once more…`);
            continue;
          }
          error = e.message;
          break;
        }
      }
      const fails = res && res.ok ? score(c.expect, res.value) : [];
      records.push({
        id: c.id, text: c.text, expected: c.expect, value: res ? res.value : null,
        success: !!(res && res.ok && fails.length === 0),
        validFirst: res ? res.validFirstTry : false,
        validFinal: res ? res.ok : false,
        retried: res ? res.retried : false,
        latencyMs: res ? res.latencyMs : null, ttftMs: res ? res.ttftMs : null,
        usage: res ? res.usage : null, cost: res ? res.cost : null,
        fails: res && !res.ok ? res.errors : fails,
        timeouts,
        error
      });
      $('progress').value += 1;
      if (i < cases.length - 1 || slot === 'A') await sleep(opts.pace * 1000, controller.signal);
    }
    return records;
  }

  function renderSummary(run) {
    const t = $('summary');
    t.replaceChildren();
    const head = ['Model', 'Success', 'Valid JSON (1st try)', 'Valid JSON (after retry)', 'Median latency', 'Median time to first token', 'Est. cost / 100 requests'];
    const tr = document.createElement('tr');
    head.forEach((h) => tr.append(Object.assign(document.createElement('th'), { textContent: h })));
    t.append(tr);
    for (const m of run.models) {
      const s = m.summary;
      const row = document.createElement('tr');
      [`${m.provider === 'ollama' ? 'ollama/' : ''}${m.model}`, pct(s.success, s.n), pct(s.validFirst, s.n), pct(s.validFinal, s.n), sec(s.medianLatencyMs), sec(s.medianTtftMs), usd(s.costPer100, m.provider)]
        .forEach((v) => row.append(Object.assign(document.createElement('td'), { textContent: v })));
      t.append(row);
    }
    $('footnote').textContent = toMarkdown(run).split('\n').slice(-2).join(' ');
    const ct = $('cases');
    ct.replaceChildren();
    const h2 = document.createElement('tr');
    ['Case', 'Request', ...run.models.map((m) => m.model)].forEach((h) => h2.append(Object.assign(document.createElement('th'), { textContent: h })));
    ct.append(h2);
    run.models[0].records.forEach((r0, i) => {
      const row = document.createElement('tr');
      row.append(Object.assign(document.createElement('td'), { textContent: r0.id }), Object.assign(document.createElement('td'), { textContent: r0.text }));
      for (const m of run.models) {
        const r = m.records[i];
        const td = document.createElement('td');
        td.className = r.success ? 'pass' : 'fail';
        td.textContent = r.error ? `error: ${r.error}` : `${r.success ? '✓' : '✗'} ${sec(r.latencyMs)}${r.retried ? ' · retried' : ''}${r.fails.length ? ' · ' + r.fails.join('; ') : ''}`;
        row.append(td);
      }
      ct.append(row);
    });
    $('results').hidden = false;
  }

  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  async function onRun(e) {
    e.preventDefault();
    const ai = await AIConfig.getAI();
    const slots = ['a', 'b'].map((s) => ({ provider: $(s + 'Provider').value, model: $(s + 'Model').value.trim() }));
    if (slots.some((s) => !s.model)) return status('Pick a model for A and B.', 'warn');
    if (slots.some((s) => s.provider === 'gemini') && !(ai.apiKey || ai.keySource === 'proxy')) return status('Add your Gemini API key (or choose Local proxy) under AI settings in the side panel first.', 'warn');
    const opts = { native: $('native').checked, retry: $('retry').checked, pace: Math.max(0, parseFloat($('pace').value) || 0), limit: Math.min(TASKS.cases.length, parseInt($('limit').value, 10) || TASKS.cases.length) };

    controller = new AbortController();
    $('run').disabled = true; $('stop').hidden = false; $('results').hidden = true;
    $('progress').hidden = false; $('progress').value = 0; $('progress').max = opts.limit * 2;
    try {
      const models = [];
      for (const [i, s] of slots.entries()) {
        const cfg = AIConfig.toCfg(ai, s.provider, s.model, opts.native);
        const records = await runModel(i ? 'B' : 'A', cfg, opts, (m) => status(m));
        models.push({ provider: s.provider, model: s.model, records, summary: summarize(records) });
      }
      lastRun = { date: new Date().toISOString().slice(0, 10), now: TASKS.now, options: opts, models };
      renderSummary(lastRun);
      try { await chrome.storage.local.set({ lastBenchmark: lastRun }); } catch (err) { /* optional */ }
      status('Done. Copy the markdown table into your repository (docs/RESULTS.md).', 'ok');
    } catch (err) {
      status(err.name === 'AbortError' ? 'Stopped.' : err.message, err.name === 'AbortError' ? 'warn' : 'err');
    } finally {
      $('run').disabled = false; $('stop').hidden = true; $('progress').hidden = true; controller = null;
    }
  }

  async function init() {
    TASKS = await (await fetch(chrome.runtime.getURL('benchmark/tasks.json'))).json();
    $('caseCount').textContent = TASKS.cases.length;
    $('limit').max = TASKS.cases.length; $('limit').value = TASKS.cases.length;
    const defaults = { a: ['gemini', 'gemini-3.5-flash-lite'], b: ['gemini', 'gemini-3.5-flash'] };
    for (const s of ['a', 'b']) {
      $(s + 'Provider').value = defaults[s][0];
      $(s + 'Model').value = defaults[s][1];
      fillList(s, defaults[s][0]);
      $(s + 'Provider').addEventListener('change', () => {
        const p = $(s + 'Provider').value;
        $(s + 'Model').value = AIConfig.MODELS[p][s === 'a' ? 0 : Math.min(1, AIConfig.MODELS[p].length - 1)];
        fillList(s, p);
      });
    }
    $('benchForm').addEventListener('submit', onRun);
    $('stop').addEventListener('click', () => controller && controller.abort());
    $('copyMd').addEventListener('click', async () => { await navigator.clipboard.writeText(toMarkdown(lastRun)); status('Markdown table copied.', 'ok'); });
    $('dlMd').addEventListener('click', () => download('results.md', toMarkdown(lastRun) + '\n', 'text/markdown'));
    $('dlJson').addEventListener('click', () => download('results.json', JSON.stringify(lastRun, null, 2), 'application/json'));
    $('dlCsv').addEventListener('click', () => download('cases.csv', toCsv(lastRun), 'text/csv'));
  }
  init();
})(typeof self !== 'undefined' ? self : globalThis);
