// Agent page: runs the loop and draws every step (thought, tool call, tool result, final) as a card.
(function () {
  const $ = (id) => document.getElementById(id);
  const EXAMPLES = [
    'Calculate the sum of the exponential values of the first 6 Fibonacci numbers.',
    'What is the weather in Mumbai tomorrow? Should I plan an outdoor task?',
    'Do I have 90 free minutes tomorrow? If so, add "Team meeting" at the first free slot (high priority).',
    'Show my pending tasks and tell me which one is most urgent.'
  ];
  let controller = null;
  let lastRun = null;
  let chat = null; // the card for the LLM call currently streaming

  function card(kind, title, body) {
    const d = document.createElement('div');
    d.className = 'step ' + kind;
    const h = document.createElement('div'); h.className = 'step-title'; h.textContent = title;
    d.append(h);
    if (body !== undefined) { const p = document.createElement('pre'); p.textContent = body; d.append(p); }
    $('chain').append(d);
    d.scrollIntoView({ block: 'nearest' });
    return d;
  }
  const pretty = (v) => JSON.stringify(v, null, 2);
  const status = (m, kind) => { $('status').textContent = m; $('status').className = 'ai-status' + (kind ? ' ' + kind : ''); };

  function onEvent(e) {
    switch (e.type) {
      case 'llm_call': chat = card('llm', `Step ${e.step}: asking the model (sends all ${e.messages} message${e.messages === 1 ? '' : 's'} so far)`); break;
      case 'thought': card('thought', `Step ${e.step}: thought`, e.text); break;
      case 'tool_call': card('call', `Step ${e.step}: tool call ${e.tool}  [id ${e.id}${e.parallel ? ', several calls in one turn' : ''}]`, pretty(e.args)); break;
      case 'tool_result': card('result', `Step ${e.step}: result from ${e.tool}  [id ${e.id}]`, pretty(e.result)); break;
      case 'tool_error': card('error', `Step ${e.step}: ${e.tool} returned an error${e.id ? '  [id ' + e.id + ']' : ''} (sent back to the model)`, e.message); break;
      case 'invalid': card('error', `Step ${e.step}: the model's reply was invalid (sent back to the model)`, e.errors.join('\n')); break;
      case 'final': card('final', 'Final answer', e.text); break;
      case 'note': card('thought', 'Note', e.message); break;
      case 'stopped': card('error', 'Stopped', e.reason); break;
      case 'error': card('error', 'Model error', e.message); break;
    }
  }

  async function run(goal) {
    $('chain').replaceChildren();
    $('saveLog').hidden = true; lastRun = null;
    const ai = await AIConfig.getAI();
    if (!AIConfig.hasKey(ai)) { status('Add an API key (or choose "Local proxy") in AI settings in the side panel first.', 'err'); return; }
    const cfg = AIConfig.toCfg(ai, ai.provider, ai.model, false);
    const tools = Tools.makeTools({
      loadTasks, saveTasks, now: () => Date.now(), fetch: (...a) => fetch(...a), uuid: () => crypto.randomUUID()
    });
    controller = new AbortController();
    $('run').disabled = true; $('stop').hidden = false;
    status(`Running with ${ai.provider} / ${ai.model} (${$('mode').value === 'json' || (ai.provider !== 'gemini') ? 'JSON text' : 'native function calling'}) ...`);
    card('goal', 'Your request', goal);
    const t0 = performance.now();
    try {
      const r = await Agent.runAgent(cfg, goal, {
        tools, signal: controller.signal, onEvent, mode: ({ auto: ai.provider === 'gemini' ? 'native' : 'json', native: 'native', json: 'json' })[$('mode').value],
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone, now: new Date()
      });
      lastRun = { goal, provider: ai.provider, model: ai.model, mode: $('mode').value, when: new Date().toString(), result: r };
      $('saveLog').hidden = false;
      const secs = ((performance.now() - t0) / 1000).toFixed(1);
      status(r.ok ? `Done in ${secs} s: ${r.llmCalls} model calls, ${r.steps} tool calls, ${r.usage.in + r.usage.out} tokens.` : (r.error || (r.trace[r.trace.length - 1] || {}).reason || 'Stopped.'), r.ok ? 'ok' : 'err');
    } catch (e) {
      card('error', 'Error', e.message); status(e.message, 'err');
    } finally {
      controller = null; $('run').disabled = false; $('stop').hidden = true;
    }
  }

  $('agentForm').addEventListener('submit', (ev) => { ev.preventDefault(); const g = $('goal').value.trim(); if (g) run(g); else status('Type a request first.', 'err'); });
  $('stop').addEventListener('click', () => controller && controller.abort());
  $('clear').addEventListener('click', () => { $('chain').replaceChildren(); status(''); $('saveLog').hidden = true; });
  $('saveLog').addEventListener('click', () => {
    if (!lastRun) return;
    const md = Agent.toMarkdown(lastRun);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
    a.download = 'agent-log-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.md';
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    status('Log downloaded. Put it in the logs folder of the project.', 'ok');
  });

  for (const ex of EXAMPLES) {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'chip'; b.textContent = ex.length > 60 ? ex.slice(0, 57) + '...' : ex; b.title = ex;
    b.addEventListener('click', () => { $('goal').value = ex; $('goal').focus(); });
    $('examples').append(b);
  }
  const list = Tools.makeTools({});
  $('toolList').replaceChildren(...list.map((t) => {
    const d = document.createElement('div'); d.className = 'tool-doc';
    const h = document.createElement('b'); h.textContent = t.name + (t.readOnly ? '  (read-only)' : '  (changes your list)');
    const p = document.createElement('p'); p.textContent = t.description;
    const pre = document.createElement('pre'); pre.textContent = pretty(t.parameters);
    d.append(h, p, pre); return d;
  }));
})();
