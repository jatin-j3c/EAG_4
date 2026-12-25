/* Taskglow agent tools. Five small tools an LLM cannot do alone without guessing:
 *   calculator      exact arithmetic (the model must not do maths in its head)
 *   get_weather     live forecast from Open-Meteo (the model has no live data)
 *   list_tasks      reads YOUR tasks (the model cannot see them)
 *   find_free_slot  computes free gaps in your calendar (models are bad at interval maths)
 *   add_task        writes a task into Taskglow
 * Each tool has: name, description, parameters (a JSON schema), run(args).
 * run() returns plain data or throws ToolError with a message that tells the model how to fix the call.
 * Works in extension pages and in Node (tests). */
(function (root) {
  'use strict';
  const LLMlib = typeof require !== 'undefined' && typeof module !== 'undefined' ? require('./llm.js') : root.LLM;

  class ToolError extends Error {}
  const fail = (msg) => { throw new ToolError(msg); };

  const pad = (n) => String(n).padStart(2, '0');
  const isoLocal = (ms) => LLMlib.toLocalIso(new Date(ms));
  const dayStart = (dateStr) => LLMlib.parseLocal(`${dateStr}T00:00`);
  const DATE_RE = '^\\d{4}-\\d{2}-\\d{2}$';
  const HM_RE = '^\\d{2}:\\d{2}$';
  const MAX_LIST = 20;

  /* ---------------- calculator: a tiny safe expression parser (no eval) ---------------- */
  const FUNCS = {
    exp: Math.exp, ln: Math.log, log10: Math.log10, sqrt: Math.sqrt, abs: Math.abs,
    sin: Math.sin, cos: Math.cos, tan: Math.tan, floor: Math.floor, ceil: Math.ceil, round: Math.round,
    pow: Math.pow, min: Math.min, max: Math.max,
    fib: (n) => {
      if (!Number.isInteger(n) || n < 1 || n > 90) fail('fib(n) needs a whole number from 1 to 90. fib(1)=1, fib(2)=1, fib(3)=2, fib(4)=3, fib(5)=5, fib(6)=8.');
      let a = 1; let b = 1;
      for (let i = 3; i <= n; i++) [a, b] = [b, a + b];
      return n <= 2 ? 1 : b;
    }
  };
  const CONSTS = { pi: Math.PI, e: Math.E };
  const ARITY = { pow: 2 };

  function calculate(src) {
    const s = String(src);
    if (s.length > 300) fail('The expression is longer than 300 characters. Split it into smaller calculations.');
    let i = 0;
    const peek = () => { while (s[i] === ' ') i++; return s[i]; };
    const err = (m) => fail(`${m} (at position ${i + 1} of "${s}"). Supported: numbers, + - * / % ^, parentheses, constants pi and e, and functions ${Object.keys(FUNCS).join(', ')}.`);
    function number() {
      const m = /^\d+(\.\d+)?([eE][+-]?\d+)?/.exec(s.slice(i));
      if (!m) err('Expected a number');
      i += m[0].length; return parseFloat(m[0]);
    }
    function primary() {
      const c = peek();
      if (c === '(') { i++; const v = expr(); if (peek() !== ')') err('Missing closing parenthesis ")"'); i++; return v; }
      if (c === '-') { i++; return -power(); }
      if (c === '+') { i++; return power(); }
      if (c !== undefined && /[A-Za-z_]/.test(c)) {
        const m = /^[A-Za-z_][A-Za-z_0-9]*/.exec(s.slice(i)); const name = m[0].toLowerCase(); i += m[0].length;
        if (peek() === '(') {
          if (!(name in FUNCS)) err(`Unknown function "${m[0]}"`);
          i++; const args = [];
          if (peek() !== ')') { for (;;) { args.push(expr()); if (peek() === ',') { i++; continue; } break; } }
          if (peek() !== ')') err('Missing closing parenthesis ")"');
          i++;
          if (ARITY[name] && args.length !== ARITY[name]) err(`${name}() needs ${ARITY[name]} arguments`);
          if (!ARITY[name] && !['min', 'max'].includes(name) && args.length !== 1) err(`${name}() needs exactly 1 argument`);
          if (!args.length) err(`${name}() needs at least 1 argument`);
          return FUNCS[name](...args);
        }
        if (name in CONSTS) return CONSTS[name];
        err(`Unknown name "${m[0]}"`);
      }
      return number();
    }
    function power() { const b = primary(); if (peek() === '^') { i++; return Math.pow(b, power()); } return b; }
    function term() {
      let v = power();
      for (;;) {
        const c = peek();
        if (c === '*' || c === '/' || c === '%') {
          i++; const r = power();
          if ((c === '/' || c === '%') && r === 0) fail(`Division by zero in "${s}". Check the denominator.`);
          v = c === '*' ? v * r : c === '/' ? v / r : v % r;
        } else return v;
      }
    }
    function expr() { let v = term(); for (;;) { const c = peek(); if (c === '+') { i++; v += term(); } else if (c === '-') { i++; v -= term(); } else return v; } }
    if (!s.trim()) fail('The expression is empty. Example: "exp(1) + exp(2)".');
    const v = expr();
    if (peek() !== undefined) err(`Unexpected "${peek()}"`);
    if (!Number.isFinite(v)) fail(`The result of "${s}" is not a finite number (overflow or invalid input).`);
    return v;
  }

  /* ---------------- the tool factory ---------------- */
  // env: { loadTasks(), saveTasks(tasks), now() -> ms, fetch, uuid() }
  function makeTools(env) {
    env = env || {};
    const now = env.now || (() => Date.now());
    const doFetch = env.fetch || ((...a) => root.fetch(...a));
    const uuid = env.uuid || (() => (root.crypto || require('crypto')).randomUUID());
    const statusOf = (t, n) => (t.done ? 'done' : t.end < n ? 'overdue' : t.start <= n ? 'active' : 'upcoming');

    const tools = [
      {
        name: 'calculator',
        readOnly: true,
        description: 'READ-ONLY. Evaluate an arithmetic expression exactly. Use it for ANY calculation instead of computing in your head. Supports + - * / % ^, parentheses, pi, e, exp, ln, log10, sqrt, abs, sin, cos, tan, floor, ceil, round, pow, min, max and fib(n) (the n-th Fibonacci number: fib(1)=1, fib(2)=1, fib(3)=2).',
        parameters: {
          type: 'object', additionalProperties: false, required: ['expression'],
          properties: { expression: { type: 'string', minLength: 1, maxLength: 300, description: 'e.g. "exp(fib(1)) + exp(fib(2)) + exp(fib(3))"' } }
        },
        async run({ expression }) { return { expression, value: calculate(expression) }; }
      },
      {
        name: 'get_weather',
        readOnly: true,
        description: 'READ-ONLY. Get the live weather forecast (max/min temperature in Celsius and chance of rain) for a city, for today and the next days. Use it for any question about weather or temperature.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['city'],
          properties: {
            city: { type: 'string', minLength: 2, maxLength: 80, description: 'City name in English, e.g. "Mumbai"' },
            date: { type: 'string', pattern: DATE_RE, description: 'Optional day YYYY-MM-DD within the next 7 days. Omit to get today and the next 2 days.' }
          }
        },
        async run({ city, date }) {
          let geo;
          try {
            const g = await doFetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=en&format=json`);
            if (!g.ok) fail(`The place-search service answered HTTP ${g.status}. Tell the user the weather service is unavailable, or try again once.`);
            geo = await g.json();
          } catch (e) {
            if (e instanceof ToolError) throw e;
            fail('Could not reach the weather service (network problem). Tell the user, or try again once.');
          }
          const place = geo && geo.results && geo.results[0];
          if (!place) fail(`No city named "${city}" was found. Try the English spelling, or a larger nearby city.`);
          let w;
          try {
            const r = await doFetch(`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=7`);
            if (!r.ok) fail(`The forecast service answered HTTP ${r.status}. Tell the user the weather service is unavailable, or try again once.`);
            w = await r.json();
          } catch (e) {
            if (e instanceof ToolError) throw e;
            fail('Could not reach the weather service (network problem). Tell the user, or try again once.');
          }
          const d = w.daily;
          if (!d || !Array.isArray(d.time)) fail('The forecast service returned an unexpected answer. Tell the user.');
          const rows = d.time.map((t, i) => ({ date: t, max_c: d.temperature_2m_max[i], min_c: d.temperature_2m_min[i], rain_chance_percent: d.precipitation_probability_max ? d.precipitation_probability_max[i] : null }));
          let pick = rows.slice(0, 3);
          if (date) {
            pick = rows.filter((x) => x.date === date);
            if (!pick.length) fail(`No forecast for ${date}. The forecast covers ${rows[0].date} to ${rows[rows.length - 1].date}.`);
          }
          return { city: place.name, country: place.country || null, forecast: pick };
        }
      },
      {
        name: 'list_tasks',
        readOnly: true,
        description: "READ-ONLY. List the user's Taskglow tasks (title, start, end, priority, status), at most 20 at a time. Use it whenever you need to know what the user has planned. Times are local, format YYYY-MM-DDTHH:mm.",
        parameters: {
          type: 'object', additionalProperties: false,
          properties: {
            date: { type: 'string', pattern: DATE_RE, description: 'Optional day, YYYY-MM-DD, e.g. "2026-12-26": only tasks that overlap this day' },
            status: { type: 'string', enum: ['pending', 'done', 'overdue', 'active', 'upcoming', 'all'], description: 'Optional filter, e.g. "overdue". "pending" (default) = not done.' }
          }
        },
        async run({ date, status }) {
          const n = now();
          let list = await env.loadTasks();
          const want = status || 'pending';
          list = list.map((t) => ({ ...t, status: statusOf(t, n) }));
          if (want === 'pending') list = list.filter((t) => t.status !== 'done');
          else if (want !== 'all') list = list.filter((t) => t.status === want);
          if (date) {
            const a = dayStart(date); if (Number.isNaN(a)) fail(`"${date}" is not a real date. Use YYYY-MM-DD.`);
            const b = a + 86400000;
            list = list.filter((t) => t.start < b && t.end > a);
          }
          list.sort((x, y) => x.start - y.start);
          const total = list.length;
          const shown = list.slice(0, MAX_LIST);
          const out = { count: total, shown: shown.length, truncated: total > shown.length, tasks: shown.map((t) => ({ id: t.id, title: t.title, start: isoLocal(t.start), end: isoLocal(t.end), priority: t.priority, status: t.status })) };
          if (out.truncated) out.note = `Showing the first ${MAX_LIST} of ${total}. Use the date or status argument to narrow the list.`;
          return out;
        }
      },
      {
        name: 'find_free_slot',
        readOnly: true,
        description: "READ-ONLY. Find free time on one day in the user's calendar (their not-done Taskglow tasks count as busy). Returns the first gap that fits plus other gaps. Use it before scheduling anything.",
        parameters: {
          type: 'object', additionalProperties: false, required: ['date', 'duration_minutes'],
          properties: {
            date: { type: 'string', pattern: DATE_RE, description: 'Day to search, YYYY-MM-DD, e.g. "2026-12-26"' },
            duration_minutes: { type: 'integer', minimum: 5, maximum: 480, description: 'Length needed in minutes, e.g. 90' },
            earliest: { type: 'string', pattern: HM_RE, description: 'Start of the working window, HH:mm, e.g. "09:00" (default)' },
            latest: { type: 'string', pattern: HM_RE, description: 'End of the working window, HH:mm, e.g. "18:00" (default)' }
          }
        },
        async run({ date, duration_minutes: dur, earliest = '09:00', latest = '18:00' }) {
          const lo = LLMlib.parseLocal(`${date}T${earliest}`); const hi = LLMlib.parseLocal(`${date}T${latest}`);
          if (Number.isNaN(lo)) fail(`"${date}" with earliest "${earliest}" is not a real date and time. Use date YYYY-MM-DD and times HH:mm (24-hour).`);
          if (Number.isNaN(hi)) fail(`"${date}" with latest "${latest}" is not a real date and time. Use date YYYY-MM-DD and times HH:mm (24-hour).`);
          if (hi <= lo) fail(`"latest" (${latest}) must be later than "earliest" (${earliest}).`);
          const busy = (await env.loadTasks()).filter((t) => !t.done && t.start < hi && t.end > lo).map((t) => [Math.max(t.start, lo), Math.min(t.end, hi)]).sort((a, b) => a[0] - b[0]);
          const gaps = []; let cur = lo;
          for (const [s, e] of busy) { if (s > cur) gaps.push([cur, s]); cur = Math.max(cur, e); }
          if (cur < hi) gaps.push([cur, hi]);
          const fits = gaps.filter(([s, e]) => (e - s) / 60000 >= dur);
          const fmt = ([s, e]) => ({ start: isoLocal(s), end: isoLocal(e), minutes: Math.round((e - s) / 60000) });
          if (!fits.length) fail(`No free gap of ${dur} minutes on ${date} between ${earliest} and ${latest}. Free gaps: ${gaps.length ? gaps.map((g) => `${isoLocal(g[0]).slice(11)}-${isoLocal(g[1]).slice(11)}`).join(', ') : 'none'}. Try another date, a shorter duration or a wider window.`);
          const first = fits[0];
          return { first_fit: { start: isoLocal(first[0]), end: isoLocal(first[0] + dur * 60000) }, free_gaps: fits.slice(0, 5).map(fmt) };
        }
      },
      {
        name: 'add_task',
        readOnly: false,
        description: "CHANGES YOUR TASK LIST (writes a new task). Check free time with find_free_slot first. Times are local, format YYYY-MM-DDTHH:mm; end must be after start.",
        parameters: {
          type: 'object', additionalProperties: false, required: ['title', 'start', 'end', 'priority'],
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 120, description: 'Short imperative task name, e.g. "Team meeting". No date or time words.' },
            start: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$', description: 'Local start time, YYYY-MM-DDTHH:mm (24-hour), e.g. "2026-12-26T10:00"' },
            end: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$', description: 'Local end time, YYYY-MM-DDTHH:mm, strictly after start, e.g. "2026-12-26T11:30"' },
            priority: { type: 'string', enum: ['high', 'medium', 'low'], description: '"high" for urgent or important, "low" for optional, otherwise "medium"' }
          }
        },
        async run(a) {
          const errs = LLMlib.semanticErrors(a);
          if (errs.length) fail(`The task was NOT added: ${errs.join('; ')}.`);
          const s = LLMlib.parseLocal(a.start); const e = LLMlib.parseLocal(a.end);
          const tasks = await env.loadTasks();
          const clash = tasks.filter((t) => !t.done && t.start < e && t.end > s).map((t) => t.title);
          const task = { id: uuid(), title: a.title.trim(), start: s, end: e, priority: a.priority, done: false };
          await env.saveTasks([...tasks, task]);
          return { added: true, id: task.id, title: task.title, start: a.start, end: a.end, priority: a.priority, overlaps_with: clash };
        }
      }
    ];
    return tools;
  }

  // Check args against a tool's schema. Returns [] when fine, else helpful messages.
  function checkArgs(tool, args) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return ['arguments must be a JSON object'];
    return LLMlib.validate(tool.parameters, args);
  }

  const Tools = { makeTools, checkArgs, calculate, ToolError };
  if (typeof module !== 'undefined' && module.exports) module.exports = Tools;
  else root.Tools = Tools;
})(typeof self !== 'undefined' ? self : globalThis);
