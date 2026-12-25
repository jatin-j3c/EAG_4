/* Taskglow agent loop.
 * Every turn the WHOLE conversation so far is sent to the LLM again:
 *   goal -> LLM reply (tool call) -> tool result -> LLM reply (tool call) -> tool result -> ... -> LLM reply (final)
 * The model answers in a small JSON protocol (works with Gemini and Ollama alike):
 *   {"thought": "why", "tool": "tool_name", "args": {...}}      -> run a tool
 *   {"thought": "why", "final": "answer for the user"}          -> finish
 * Pure logic, no DOM: runs in extension pages and in Node (tests). */
(function (root) {
  'use strict';
  const LLMlib = typeof require !== 'undefined' && typeof module !== 'undefined' ? require('./llm.js') : root.LLM;
  const ToolsLib = typeof require !== 'undefined' && typeof module !== 'undefined' ? require('./tools.js') : root.Tools;

  const MAX_STEPS = 8;

  function systemPrompt(tools) {
    const list = tools.map((t) => `- ${t.name}: ${t.description}\n  arguments (JSON schema): ${JSON.stringify(t.parameters)}`).join('\n');
    return [
      "You are the agent inside Taskglow, a task manager. You help the user by calling tools, one at a time, and then answering.",
      'You cannot do exact maths, see live data, or see the user\'s tasks by yourself, so you MUST use a tool for those and never guess.',
      '',
      'Available tools:',
      list,
      '',
      'Reply with ONLY one JSON object, no prose, no markdown. Two shapes:',
      '1. Call a tool:  {"thought": "<one short sentence: why>", "tool": "<tool name>", "args": { ... }}',
      '2. Finish:       {"thought": "<one short sentence>", "final": "<the answer for the user, plain text, short>"}',
      'Rules:',
      '- Call exactly ONE tool per reply. You will then receive its result (or an error message) and can decide the next step.',
      '- If a tool returns an error, read it, fix your arguments or choose another approach. Do not repeat the same failing call.',
      '- Use only values you were given or tool results returned. Dates are YYYY-MM-DD, times are HH:mm (24-hour, local).',
      '- Resolve words like today and tomorrow from the current time given in the first message.',
      '- Finish as soon as you have what the user asked for. Say what you did, including any task you added.'
    ].join('\n');
  }

  /* ---------- native function calling (Gemini) ----------
   * The provider gives a structured format: the model returns functionCall parts (each with an id), we run them
   * and answer with functionResponse parts carrying the same id. The model may ask for several calls in one turn.
   * Gemini 3 also returns a thoughtSignature on its parts: we send the model's parts back unchanged. */
  function nativeSystem() {
    return [
      'You are the agent inside Taskglow Agentic, a task manager. You help the user by calling the provided functions.',
      "You cannot do exact maths, see live data, or see the user's tasks by yourself, so use a function for those and never guess.",
      'Before each function call, write one short sentence saying why.',
      'You may call several independent functions in the same turn.',
      'If a function returns an error, read it and fix your arguments or choose another approach. Do not repeat the same failing call.',
      'Dates are YYYY-MM-DD, times are HH:mm (24-hour, local). Resolve today and tomorrow from the current time in the first message.',
      'Finish as soon as you have what the user asked for. Say what you did, including any task you added.'
    ].join('\n');
  }

  // Gemini accepts a subset of JSON schema: keep type, description, enum, properties, required, items.
  function geminiSchema(s) {
    if (!s || typeof s !== 'object') return s;
    const o = {};
    let desc = s.description || '';
    if (s.minimum != null || s.maximum != null) desc += ` (between ${s.minimum != null ? s.minimum : 'any'} and ${s.maximum != null ? s.maximum : 'any'})`;
    if (s.type) o.type = s.type;
    if (desc) o.description = desc.trim();
    if (s.enum) o.enum = s.enum;
    if (s.properties) { o.properties = {}; for (const k of Object.keys(s.properties)) o.properties[k] = geminiSchema(s.properties[k]); }
    if (s.required) o.required = s.required;
    if (s.items) o.items = geminiSchema(s.items);
    return o;
  }
  const declarations = (tools) => tools.map((t) => ({ name: t.name, description: t.description, parameters: geminiSchema(t.parameters) }));

  // One non-streamed generateContent request that carries the full `contents` history.
  function makeNativeCall(cfg, system, tools, signal) {
    const base = (cfg.baseUrl || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
    const url = `${base}/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
    const decls = declarations(tools);
    return async (contents) => {
      const body = {
        systemInstruction: { parts: [{ text: system }] },
        contents,
        tools: [{ functionDeclarations: decls }],
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } }
      };
      let res;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: cfg.apiKey ? { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey } : { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal
        });
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        throw new Error(cfg.viaProxy ? `Cannot reach the local key proxy at ${cfg.baseUrl}. Start it with: node proxy/proxy.js` : 'Cannot reach the Gemini API. Check your connection.');
      }
      if (!res.ok) {
        let msg = '';
        try { const t = await res.text(); msg = t.slice(0, 300); try { const j = JSON.parse(t); msg = (j.error && j.error.message) || msg; } catch (e) { /* keep text */ } } catch (e) { /* ignore */ }
        const hint = res.status === 429 ? ' Rate limit reached: wait a little and run again.' : (res.status === 401 || res.status === 403) ? ' Check the API key in AI settings.' : '';
        const err = new Error(`gemini error ${res.status}: ${msg}.${hint}`.replace(/\.\./g, '.'));
        err.status = res.status;
        throw err;
      }
      const j = await res.json();
      const cand = j.candidates && j.candidates[0];
      const parts = (cand && cand.content && cand.content.parts) || [];
      if (!parts.length) throw new Error(`The model returned an empty reply${cand && cand.finishReason ? ' (finish reason: ' + cand.finishReason + ')' : ''}. Try again.`);
      const u = j.usageMetadata || {};
      return { parts, usage: { in: u.promptTokenCount || 0, out: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) } };
    };
  }

  function firstMessage(goal, now, tz) {
    const d = typeof now === 'number' ? new Date(now) : (now || new Date());
    const wd = d.toLocaleDateString('en-US', { weekday: 'long' });
    return `Current local time: ${LLMlib.toLocalIso(d).replace('T', ' ')} (${wd})${tz ? ', timezone ' + tz : ''}.\nUser request: ${JSON.stringify(String(goal))}`;
  }

  // Default model call: one streamed request that carries the full message history.
  function defaultCallLLM(cfg, system, signal) {
    const c = { ...cfg, native: false };
    return async (messages, onText) => {
      const r = await LLMlib.streamOnce(c, system, messages, onText || (() => {}), signal);
      return { text: r.text, usage: r.usage, latencyMs: r.latencyMs };
    };
  }

  // Check the model's reply against the protocol. Returns {value} or {errors}.
  function parseStep(text, tools) {
    const p = LLMlib.extractJson(text);
    if (p.error) return { errors: [p.error + '. Reply with ONE JSON object only.'] };
    const v = p.value;
    if (v === null || typeof v !== 'object' || Array.isArray(v)) return { errors: ['Reply must be a JSON object.'] };
    const hasFinal = typeof v.final === 'string' && v.final.trim();
    const hasTool = typeof v.tool === 'string' && v.tool;
    if (hasFinal && hasTool) return { errors: ['Reply has both "tool" and "final". Send a tool call OR a final answer, not both.'] };
    if (!hasFinal && !hasTool) return { errors: ['Reply needs either "tool" (with "args") or "final" (a non-empty string).'] };
    if (hasTool) {
      const tool = tools.find((t) => t.name === v.tool);
      if (!tool) return { errors: [`Unknown tool "${v.tool}". Available tools: ${tools.map((t) => t.name).join(', ')}.`] };
      const args = v.args === undefined ? {} : v.args;
      const errs = ToolsLib.checkArgs(tool, args);
      if (errs.length) return { errors: [`Bad arguments for ${tool.name}:\n- ${errs.join('\n- ')}\nExpected schema: ${JSON.stringify(tool.parameters)}`], tool: tool.name };
      return { value: { thought: String(v.thought || ''), tool, args } };
    }
    return { value: { thought: String(v.thought || ''), final: v.final.trim() } };
  }

  /* runAgent(cfg, goal, {tools, now, tz, maxSteps, onEvent, signal, callLLM})
   * onEvent receives: {type:'llm_call', step, messages}  {type:'thought'|'tool_call'|'tool_result'|'tool_error'|'invalid'|'final'|'stopped', ...}
   * Returns {ok, final, steps, llmCalls, trace, messages, usage, reason}. */
  async function runAgent(cfg, goal, opts) {
    opts = opts || {};
    const tools = opts.tools;
    if (!tools || !tools.length) throw new Error('runAgent needs a tools array (see tools.js makeTools)');
    const maxSteps = opts.maxSteps || MAX_STEPS;
    const system = systemPrompt(tools);
    const useNative = opts.mode === 'native' && !!(opts.callNative || (!opts.callLLM && cfg && cfg.provider === 'gemini'));
    const call = opts.callLLM || defaultCallLLM(cfg, system, opts.signal);
    const emit = (e) => { trace.push(e); if (opts.onEvent) opts.onEvent(e); };
    const trace = [];
    let messages = [{ role: 'user', content: firstMessage(goal, opts.now, opts.tz) }];
    const usage = { in: 0, out: 0 };
    let llmCalls = 0;

    if (useNative) {
      const out = await nativeLoop();
      if (out) return out;
      // otherwise the API refused function calling on the first request: continue below in JSON mode
    }

    for (let step = 1; step <= maxSteps; step++) {
      if (opts.signal && opts.signal.aborted) { emit({ type: 'stopped', step, reason: 'Stopped by you.' }); return done(false, null, 'stopped'); }
      emit({ type: 'llm_call', step, messages: messages.length });
      let reply;
      try { reply = await call(messages.slice(), (t) => opts.onToken && opts.onToken(t, step)); } catch (e) {
        if (e && e.name === 'AbortError') { emit({ type: 'stopped', step, reason: 'Stopped by you.' }); return done(false, null, 'stopped'); }
        emit({ type: 'error', step, message: e.message });
        return done(false, null, 'llm-error', e.message);
      }
      llmCalls++;
      if (reply.usage) { usage.in += reply.usage.in || 0; usage.out += reply.usage.out || 0; }
      messages.push({ role: 'assistant', content: reply.text });

      const parsed = parseStep(reply.text, tools);
      if (parsed.errors) {
        emit({ type: 'invalid', step, text: reply.text, errors: parsed.errors });
        messages.push({ role: 'user', content: 'INVALID REPLY: ' + parsed.errors.join('\n') + '\nReply again with ONE JSON object.' });
        continue;
      }
      const s = parsed.value;
      if (s.thought) emit({ type: 'thought', step, text: s.thought });
      if (s.final !== undefined) { emit({ type: 'final', step, text: s.final }); return done(true, s.final); }

      const id = `call_${step}`;
      emit({ type: 'tool_call', step, id, tool: s.tool.name, args: s.args });
      let content;
      try {
        const result = await s.tool.run(s.args);
        emit({ type: 'tool_result', step, id, tool: s.tool.name, result });
        content = `TOOL RESULT (${s.tool.name}): ${JSON.stringify(result)}`;
      } catch (e) {
        const msg = e instanceof ToolsLib.ToolError ? e.message : `The tool crashed: ${e.message}. Try different arguments or another tool.`;
        emit({ type: 'tool_error', step, id, tool: s.tool.name, message: msg });
        content = `TOOL ERROR (${s.tool.name}): ${msg}`;
      }
      messages.push({ role: 'user', content });
    }
    emit({ type: 'stopped', step: maxSteps, reason: `Stopped after ${maxSteps} steps without a final answer. Try a simpler request.` });
    return done(false, null, 'max-steps');

    // Returns the final result, or null when the very first request was rejected with HTTP 400 (fall back to JSON mode).
    async function nativeLoop() {
      const callN = opts.callNative || makeNativeCall(cfg, nativeSystem(), tools, opts.signal);
      const contents = [{ role: 'user', parts: [{ text: firstMessage(goal, opts.now, opts.tz) }] }];
      messages = contents;
      for (let step = 1; step <= maxSteps; step++) {
        if (opts.signal && opts.signal.aborted) { emit({ type: 'stopped', step, reason: 'Stopped by you.' }); return done(false, null, 'stopped'); }
        emit({ type: 'llm_call', step, messages: contents.length });
        let r;
        try { r = await callN(contents.slice()); } catch (e) {
          if (e && e.name === 'AbortError') { emit({ type: 'stopped', step, reason: 'Stopped by you.' }); return done(false, null, 'stopped'); }
          if (step === 1 && e.status === 400 && !opts.noFallback) {
            emit({ type: 'note', step, message: `Function calling was refused by this model (${e.message}). Switching to JSON-text mode.` });
            trace.length = 0; messages = [{ role: 'user', content: firstMessage(goal, opts.now, opts.tz) }];
            return null;
          }
          emit({ type: 'error', step, message: e.message });
          return done(false, null, 'llm-error', e.message);
        }
        llmCalls++;
        if (r.usage) { usage.in += r.usage.in || 0; usage.out += r.usage.out || 0; }
        contents.push({ role: 'model', parts: r.parts }); // unchanged, so thought signatures survive
        const text = r.parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join('').trim();
        const calls = r.parts.filter((p) => p.functionCall);
        if (!calls.length) {
          if (text) { emit({ type: 'final', step, text }); return done(true, text); }
          emit({ type: 'invalid', step, text: '', errors: ['The reply was empty.'] });
          contents.push({ role: 'user', parts: [{ text: 'Your reply was empty. Call a function or give the final answer.' }] });
          continue;
        }
        if (text) emit({ type: 'thought', step, text });
        const responses = [];
        let n = 0;
        for (const p of calls) {
          const fc = p.functionCall; n++;
          const id = fc.id || `call_${step}_${n}`;
          const args = fc.args || {};
          emit({ type: 'tool_call', step, id, tool: fc.name, args, parallel: calls.length > 1 });
          const tool = tools.find((t) => t.name === fc.name);
          let response;
          if (!tool) {
            const msg = `Unknown tool "${fc.name}". Available tools: ${tools.map((t) => t.name).join(', ')}.`;
            emit({ type: 'tool_error', step, id, tool: fc.name, message: msg }); response = { error: msg };
          } else {
            const errs = ToolsLib.checkArgs(tool, args);
            if (errs.length) {
              const msg = `Bad arguments for ${tool.name}:\n- ${errs.join('\n- ')}\nExpected schema: ${JSON.stringify(tool.parameters)}`;
              emit({ type: 'tool_error', step, id, tool: tool.name, message: msg }); response = { error: msg };
            } else {
              try {
                const result = await tool.run(args);
                emit({ type: 'tool_result', step, id, tool: tool.name, result }); response = { result };
              } catch (e) {
                const msg = e instanceof ToolsLib.ToolError ? e.message : `The tool crashed: ${e.message}. Try different arguments or another tool.`;
                emit({ type: 'tool_error', step, id, tool: tool.name, message: msg }); response = { error: msg };
              }
            }
          }
          responses.push({ functionResponse: { name: fc.name, ...(fc.id ? { id: fc.id } : {}), response } });
        }
        contents.push({ role: 'user', parts: responses });
      }
      emit({ type: 'stopped', step: maxSteps, reason: `Stopped after ${maxSteps} steps without a final answer. Try a simpler request.` });
      return done(false, null, 'max-steps');
    }

    function done(ok, final, reason, error) {
      return { ok, final, reason: reason || null, error: error || null, llmCalls, steps: trace.filter((e) => e.type === 'tool_call').length, trace, messages, usage, cost: opts.cfgForCost ? LLMlib.cost(opts.cfgForCost, usage) : LLMlib.cost(cfg || {}, usage) };
    }
  }

  /* Markdown log of one run: request, every step in order, and the full history sent on the last model call. */
  function toMarkdown(info) {
    const r = info.result, out = [];
    const fence = (v, lang) => '```' + (lang || '') + '\n' + (typeof v === 'string' ? v : JSON.stringify(v, null, 2)) + '\n```';
    out.push(`# Agent run log`, '', `- Time: ${info.when || ''}`, `- Model: ${info.provider || ''} / ${info.model || ''}`, `- Tool calling: ${info.mode || ''}`,
      `- Model calls: ${r.llmCalls}, tool calls: ${r.steps}, tokens: ${r.usage.in + r.usage.out}`, `- Outcome: ${r.ok ? 'answered' : 'stopped (' + (r.reason || 'unknown') + ')'}`, '',
      '## Request', '', fence(info.goal), '', '## Reasoning chain', '');
    for (const e of r.trace) {
      if (e.type === 'llm_call') out.push(`### Step ${e.step}: model call (sends all ${e.messages} message${e.messages === 1 ? '' : 's'} so far)`, '');
      else if (e.type === 'thought') out.push('**Thought:** ' + e.text, '');
      else if (e.type === 'tool_call') out.push(`**Tool call** \`${e.tool}\` (id ${e.id})`, '', fence(e.args, 'json'), '');
      else if (e.type === 'tool_result') out.push(`**Tool result** from \`${e.tool}\` (id ${e.id})`, '', fence(e.result, 'json'), '');
      else if (e.type === 'tool_error') out.push(`**Tool error** from \`${e.tool}\` (sent back to the model)`, '', fence(e.message), '');
      else if (e.type === 'invalid') out.push('**Invalid model reply** (sent back to the model)', '', fence(e.errors.join('\n')), '');
      else if (e.type === 'final') out.push('### Final answer', '', e.text, '');
      else if (e.type === 'note' || e.type === 'stopped' || e.type === 'error') out.push(`**${e.type}:** ${e.message || e.reason}`, '');
    }
    out.push('## Full history sent on the last model call', '', fence(r.messages, 'json'), '');
    return out.join('\n');
  }

  const Agent = { toMarkdown, runAgent, systemPrompt, nativeSystem, geminiSchema, firstMessage, parseStep, MAX_STEPS };
  if (typeof module !== 'undefined' && module.exports) module.exports = Agent;
  else root.Agent = Agent;
})(typeof self !== 'undefined' ? self : globalThis);
