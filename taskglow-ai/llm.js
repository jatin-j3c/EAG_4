/* Taskglow LLM layer: providers (Gemini, Ollama), streaming, JSON-schema validation,
 * one retry with the validation error, and latency / token / cost metrics.
 * Pure logic, no DOM: works in extension pages and in Node (tests). */
(function (root) {
  'use strict';

  /* ---------------- schema the model must follow ---------------- */
  const STAMP = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$';
  const SCHEMA = {
    type: 'object',
    properties: {
      title: { type: 'string', minLength: 1, maxLength: 120, description: 'Short imperative task name, no date or time words' },
      start: { type: 'string', pattern: STAMP, description: 'Local start time, YYYY-MM-DDTHH:mm (24-hour)' },
      end: { type: 'string', pattern: STAMP, description: 'Local end time, YYYY-MM-DDTHH:mm, strictly after start' },
      priority: { type: 'string', enum: ['high', 'medium', 'low'] }
    },
    required: ['title', 'start', 'end', 'priority'],
    additionalProperties: false
  };

  /* USD per 1M tokens at paid-tier prices (https://ai.google.dev/gemini-api/docs/pricing).
   * The free tier bills $0; this table gives the equivalent paid cost. Edit when prices change. */
  const PRICES = {
    'gemini-3.5-flash-lite': { in: 0.3, out: 2.5 },
    'gemini-3.5-flash': { in: 1.5, out: 9.0 },
    'gemini-3-flash-preview': { in: 0.5, out: 3.0 },
    'gemini-2.5-flash': { in: 0.3, out: 2.5 },
    'gemini-3.1-flash-lite': { in: 0.25, out: 1.5 },
    'gemini-2.5-flash-lite': { in: 0.1, out: 0.4 }
  };

  function cost(cfg, usage) {
    if (cfg.provider === 'ollama') return 0;
    const p = PRICES[cfg.model];
    if (!p || !usage) return null;
    return (usage.in * p.in + usage.out * p.out) / 1e6;
  }

  /* ---------------- JSON-schema validator (no eval, so it works under MV3 CSP) ---------------- */
  function validate(schema, v, path) {
    path = path || '$';
    const actual = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    const t = schema.type;
    if (t) {
      const ok = t === 'integer' ? Number.isInteger(v) : t === 'number' ? typeof v === 'number' && isFinite(v) : actual === t;
      if (!ok) return [`${path}: expected ${t} but got ${actual}`];
    }
    const errs = [];
    if (schema.enum && !schema.enum.includes(v)) errs.push(`${path}: must be one of ${schema.enum.join(', ')} (got ${JSON.stringify(v)})`);
    if (typeof v === 'string') {
      if (schema.minLength != null && v.length < schema.minLength) errs.push(`${path}: must be at least ${schema.minLength} character(s)`);
      if (schema.maxLength != null && v.length > schema.maxLength) errs.push(`${path}: must be at most ${schema.maxLength} characters`);
      if (schema.pattern && !new RegExp(schema.pattern).test(v)) errs.push(`${path}: "${v}" does not match the required format ${schema.pattern}`);
    }
    if (typeof v === 'number') {
      if (schema.minimum != null && v < schema.minimum) errs.push(`${path}: must be >= ${schema.minimum}`);
      if (schema.maximum != null && v > schema.maximum) errs.push(`${path}: must be <= ${schema.maximum}`);
    }
    if (actual === 'object') {
      for (const k of schema.required || []) if (!(k in v)) errs.push(`${path}.${k}: required property is missing`);
      const props = schema.properties || {};
      for (const k of Object.keys(v)) {
        if (props[k]) errs.push(...validate(props[k], v[k], `${path}.${k}`));
        else if (schema.additionalProperties === false) errs.push(`${path}.${k}: unexpected property`);
      }
    }
    if (actual === 'array' && schema.items) v.forEach((x, i) => errs.push(...validate(schema.items, x, `${path}[${i}]`)));
    return errs;
  }

  function parseLocal(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(s));
    if (!m) return NaN;
    const [y, mo, d, h, mi] = m.slice(1).map(Number);
    const dt = new Date(y, mo - 1, d, h, mi);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d || dt.getHours() !== h || dt.getMinutes() !== mi) return NaN;
    return dt.getTime();
  }

  function toLocalIso(date) {
    const p = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}`;
  }

  // Rules a schema cannot express.
  function semanticErrors(v) {
    const errs = [];
    if (typeof v.title === 'string' && !v.title.trim()) errs.push('$.title: must not be blank');
    const s = parseLocal(v.start);
    const e = parseLocal(v.end);
    if (typeof v.start === 'string' && Number.isNaN(s)) errs.push(`$.start: "${v.start}" is not a real date and time`);
    if (typeof v.end === 'string' && Number.isNaN(e)) errs.push(`$.end: "${v.end}" is not a real date and time`);
    if (!Number.isNaN(s) && !Number.isNaN(e) && e <= s) errs.push('$.end: must be later than $.start');
    return errs;
  }

  function extractJson(text) {
    let s = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    try { return { value: JSON.parse(s) }; } catch (e) { /* fall through */ }
    const i = s.indexOf('{');
    const j = s.lastIndexOf('}');
    if (i >= 0 && j > i) {
      try { return { value: JSON.parse(s.slice(i, j + 1)) }; } catch (e) { return { error: `Reply is not valid JSON: ${e.message}` }; }
    }
    return { error: 'Reply is not valid JSON: no JSON object found' };
  }

  // Parse + schema + semantic checks. errors === [] means the reply is accepted.
  function checkReply(text) {
    const p = extractJson(text);
    if (p.error) return { value: null, errors: [p.error] };
    let errors = validate(SCHEMA, p.value);
    if (!errors.length) errors = semanticErrors(p.value);
    return { value: errors.length ? null : p.value, errors };
  }

  /* ---------------- prompt ---------------- */
  const SYSTEM = [
    'You convert a plain-English request into ONE task for a to-do app.',
    'Reply with ONLY a JSON object, no prose and no markdown, with exactly these keys:',
    '- "title": short imperative task name, no date or time words, at most 120 characters',
    '- "start": local start time, format YYYY-MM-DDTHH:mm (24-hour clock)',
    '- "end": local end time, same format, strictly after start',
    '- "priority": "high", "medium" or "low"',
    'Rules:',
    '1. Resolve words like today, tomorrow and the day after tomorrow from the current local date given in the request. A weekday name (with or without "this" or "next") means the first such weekday strictly after today.',
    '2. A date with no time starts at 09:00. A part of the day without a clock time: morning 09:00, afternoon 14:00, evening 18:00.',
    '3. With no end or duration, end = start + 1 hour. "for 90 minutes" or "for 2 hours" sets end = start + that duration. "from X to Y" sets both. If the end clock time is earlier than the start, the end is on the next day.',
    '4. With no date and no time, start at the next full hour after the current time.',
    '5. Relative times such as "in 30 minutes" are counted from the current time.',
    '6. Priority: "high" for urgent / ASAP / important / deadline wording, "low" for optional / whenever / not important wording, otherwise "medium".'
  ].join('\n');

  function userPrompt(text, now, tz) {
    const d = typeof now === 'string' ? new Date(parseLocal(now)) : (now || new Date());
    const wd = d.toLocaleDateString('en-US', { weekday: 'long' });
    const iso = toLocalIso(d);
    return `Current local time: ${iso.replace('T', ' ')} (${wd})${tz ? ', timezone ' + tz : ''}.\nRequest: ${JSON.stringify(String(text))}`;
  }

  function retryMessage(errors) {
    return 'Your previous reply was rejected by validation:\n' + errors.map((e) => '- ' + e).join('\n') +
      '\nReply again with ONLY the corrected JSON object.';
  }

  /* ---------------- transport helpers ---------------- */
  async function readLines(res, onLine) {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        onLine(buf.slice(0, i).replace(/\r$/, ''));
        buf = buf.slice(i + 1);
      }
    }
    buf += dec.decode();
    if (buf.trim()) onLine(buf);
  }

  async function httpError(res, provider, cfg) {
    let body = '';
    try { body = await res.text(); } catch (e) { /* ignore */ }
    let msg = body.slice(0, 300);
    try { const j = JSON.parse(body); msg = (j.error && (j.error.message || j.error)) || j.message || msg; } catch (e) { /* keep text */ }
    if (typeof msg !== 'string') msg = JSON.stringify(msg);
    let hint = '';
    if (res.status === 429) hint = ' Rate limit reached: wait a little, or slow the benchmark down.';
    else if ((res.status === 401 || res.status === 403) && provider === 'gemini') hint = ' Check the API key in AI settings.';
    else if (res.status === 403 && provider === 'ollama') hint = ' Start Ollama with OLLAMA_ORIGINS=chrome-extension://* so it accepts this extension.';
    else if (res.status === 404 && provider === 'ollama') hint = ` Model "${cfg.model}" not found. Run: ollama pull ${cfg.model}`;
    const e = new Error(`${provider} error ${res.status}: ${msg}.${hint}`.replace(/\.\./g, '.'));
    e.status = res.status;
    const m = /retry in ([\d.]+)s/i.exec(msg) || /"retryDelay":\s*"([\d.]+)s"/.exec(body);
    e.retryAfterMs = m ? Math.ceil(parseFloat(m[1]) * 1000) : (Number(res.headers.get('retry-after')) * 1000 || null);
    return e;
  }

  function netError(provider, cfg, err) {
    if (err && err.name === 'AbortError') return err;
    const where = provider === 'ollama' ? `Ollama at ${cfg.baseUrl || 'http://localhost:11434'}. Is it running?`
      : cfg.viaProxy ? `the local key proxy at ${cfg.baseUrl}. Start it with: node proxy/proxy.js`
      : 'the Gemini API. Check your connection.';
    const e = new Error(`Cannot reach ${where}`);
    e.cause = err;
    return e;
  }

  /* ---------------- providers ---------------- */
  async function streamGemini(cfg, system, messages, onText, signal) {
    const base = (cfg.baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
    const url = `${base}/v1beta/models/${encodeURIComponent(cfg.model)}:streamGenerateContent?alt=sse`;
    // Features we may drop if the API answers 400 (unknown field / unsupported option).
    const use = { schema: !!cfg.native, mime: !!cfg.native, think: /^gemini-2\.5-flash/.test(cfg.model) };
    const dropped = [];

    for (;;) {
      const gen = { temperature: 0 };
      if (use.mime) gen.responseMimeType = 'application/json';
      if (use.schema) gen.responseJsonSchema = cfg.schema || SCHEMA;
      if (use.think) gen.thinkingConfig = { thinkingBudget: 0 };
      const body = {
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
        generationConfig: gen
      };
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: cfg.apiKey ? { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey } : { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal
        });
      } catch (e) { throw netError('gemini', cfg, e); }

      if (res.status === 400) {
        const next = ['schema', 'mime', 'think'].find((k) => use[k]);
        if (next) { use[next] = false; dropped.push(next); continue; }
      }
      if (!res.ok) throw await httpError(res, 'gemini', cfg);

      let text = '';
      const usage = { in: 0, out: 0 };
      try {
        await readLines(res, (line) => {
          if (!line.startsWith('data:')) return;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') return;
          const j = JSON.parse(payload);
          if (j.error) throw new Error(`gemini error: ${j.error.message || JSON.stringify(j.error)}`);
          const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
          let chunk = '';
          for (const p of parts) if (typeof p.text === 'string' && !p.thought) chunk += p.text;
          if (chunk) { text += chunk; onText(text); }
          if (j.usageMetadata) {
            usage.in = j.usageMetadata.promptTokenCount || usage.in;
            usage.out = (j.usageMetadata.candidatesTokenCount || 0) + (j.usageMetadata.thoughtsTokenCount || 0);
          }
        });
      } catch (e) { throw e.name === 'TypeError' ? netError('gemini', cfg, e) : e; }
      return { text, usage, dropped };
    }
  }

  async function streamOllama(cfg, system, messages, onText, signal) {
    const base = (cfg.baseUrl || 'http://localhost:11434').replace(/\/+$/, '');
    const body = {
      model: cfg.model,
      stream: true,
      messages: [{ role: 'system', content: system }, ...messages],
      options: { temperature: 0 }
    };
    if (cfg.native) body.format = cfg.schema || SCHEMA;
    let res;
    try {
      res = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
    } catch (e) { throw netError('ollama', cfg, e); }
    if (!res.ok) throw await httpError(res, 'ollama', cfg);

    let text = '';
    const usage = { in: 0, out: 0 };
    await readLines(res, (line) => {
      if (!line.trim()) return;
      const j = JSON.parse(line);
      if (j.error) throw new Error(`ollama error: ${j.error}`);
      const chunk = j.message && j.message.content;
      if (chunk) { text += chunk; onText(text); }
      if (j.done) { usage.in = j.prompt_eval_count || 0; usage.out = j.eval_count || 0; }
    });
    return { text, usage, dropped: [] };
  }

  // One streamed model call with timing.
  async function streamOnce(cfg, system, messages, onText, signal) {
    const t0 = performance.now();
    let ttft = null;
    const wrapped = (t) => { if (ttft === null) ttft = performance.now() - t0; if (onText) onText(t); };
    const fn = cfg.provider === 'ollama' ? streamOllama : streamGemini;
    const r = await fn(cfg, system, messages, wrapped, signal);
    return { ...r, latencyMs: performance.now() - t0, ttftMs: ttft };
  }

  /* ---------------- the main entry point ----------------
   * runTask(cfg, "plain English", {now, tz, retry, onToken(fullText, attempt), onAttempt(info), signal})
   * Validates every reply. On failure it retries ONCE, sending the validation errors back to the model. */
  async function runTask(cfg, userText, opts) {
    opts = opts || {};
    const maxAttempts = opts.retry === false ? 1 : 2;
    const messages = [{ role: 'user', content: userPrompt(userText, opts.now, opts.tz) }];
    const attempts = [];
    const usage = { in: 0, out: 0 };
    let latencyMs = 0;
    let ttftMs = null;
    let last = null;

    for (let n = 1; n <= maxAttempts; n++) {
      if (opts.onAttempt) opts.onAttempt({ n, phase: 'start' });
      const r = await streamOnce(cfg, SYSTEM, messages, (t) => opts.onToken && opts.onToken(t, n), opts.signal);
      last = checkReply(r.text);
      attempts.push({ n, text: r.text, errors: last.errors, latencyMs: r.latencyMs, ttftMs: r.ttftMs, usage: r.usage, dropped: r.dropped });
      latencyMs += r.latencyMs;
      usage.in += r.usage.in;
      usage.out += r.usage.out;
      if (ttftMs === null) ttftMs = r.ttftMs;
      if (opts.onAttempt) opts.onAttempt({ n, phase: 'done', errors: last.errors });
      if (!last.errors.length) break;
      messages.push({ role: 'assistant', content: r.text }, { role: 'user', content: retryMessage(last.errors) });
    }
    return {
      ok: last.errors.length === 0,
      value: last.value,
      errors: last.errors,
      attempts,
      validFirstTry: attempts[0].errors.length === 0,
      retried: attempts.length > 1,
      latencyMs,
      ttftMs,
      usage,
      cost: cost(cfg, usage)
    };
  }

  const LLM = { SCHEMA, SYSTEM, PRICES, validate, semanticErrors, extractJson, checkReply, parseLocal, toLocalIso, userPrompt, retryMessage, cost, runTask };
  if (typeof module !== 'undefined' && module.exports) module.exports = LLM;
  else root.LLM = LLM;
})(typeof self !== 'undefined' ? self : globalThis);
