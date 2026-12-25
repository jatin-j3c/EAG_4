// "AI quick add": plain English -> streamed JSON -> validated (1 retry) -> fills the task form.
(function () {
  const $ = (id) => document.getElementById(id);
  const box = $('aiBox');
  if (!box) return;

  let controller = null;
  let raf = 0;
  let pending = '';

  const statusEl = $('aiStatus');
  function status(msg, kind) {
    statusEl.textContent = msg;
    statusEl.className = 'ai-status' + (kind ? ' ' + kind : '');
  }

  /* ---------- settings ---------- */
  function fillModels(provider) {
    $('aiModels').replaceChildren(...AIConfig.MODELS[provider].map((m) => Object.assign(document.createElement('option'), { value: m })));
  }
  // Show only the fields that apply to the chosen provider and key source.
  function syncUI() {
    const provider = $('aiProvider').value;
    const source = $('aiKeySource').value;
    box.querySelectorAll('.only-gemini,.only-ollama,.only-stored,.only-proxy').forEach((e) => {
      const c = e.classList;
      e.hidden = (c.contains('only-gemini') && provider !== 'gemini') || (c.contains('only-ollama') && provider !== 'ollama') ||
        (c.contains('only-stored') && source !== 'stored') || (c.contains('only-proxy') && source !== 'proxy');
    });
  }
  async function initSettings() {
    const ai = await AIConfig.getAI();
    $('aiProvider').value = ai.provider;
    $('aiModel').value = ai.model;
    $('aiKey').value = ai.apiKey;
    $('aiKeySource').value = ai.keySource;
    $('aiProxyUrl').value = ai.proxyUrl;
    $('aiOllamaUrl').value = ai.ollamaUrl;
    $('aiNative').checked = ai.native;
    $('aiGeminiBase').value = ai.geminiBase;
    fillModels(ai.provider);
    syncUI();

    $('aiProvider').addEventListener('change', async () => {
      const p = $('aiProvider').value;
      const model = AIConfig.MODELS[p][0];
      $('aiModel').value = model;
      fillModels(p);
      syncUI();
      await AIConfig.saveAI({ provider: p, model });
    });
    $('aiKeySource').addEventListener('change', () => { syncUI(); save(); });
    const save = () => AIConfig.saveAI({
      model: $('aiModel').value.trim(),
      apiKey: $('aiKey').value.trim(),
      keySource: $('aiKeySource').value,
      proxyUrl: $('aiProxyUrl').value.trim() || AIConfig.DEFAULT_AI.proxyUrl,
      ollamaUrl: $('aiOllamaUrl').value.trim() || AIConfig.DEFAULT_AI.ollamaUrl,
      native: $('aiNative').checked,
      geminiBase: $('aiGeminiBase').value.trim()
    });
    for (const id of ['aiModel', 'aiKey', 'aiProxyUrl', 'aiOllamaUrl', 'aiNative', 'aiGeminiBase']) $(id).addEventListener('change', save);

    $('aiProxyTest').addEventListener('click', async () => {
      const url = ($('aiProxyUrl').value.trim() || AIConfig.DEFAULT_AI.proxyUrl).replace(/\/+$/, '');
      status('Testing the proxy…');
      try {
        const j = await (await fetch(url + '/health')).json();
        if (j.keyFile) status('✓ Proxy is running and found your key file.', 'ok');
        else status(`Proxy is running but has no key: ${j.keyProblem}`, 'warn');
      } catch (e) {
        status(`Cannot reach the proxy at ${url}. Start it with: node proxy/proxy.js`, 'err');
      }
    });
  }

  /* ---------- run ---------- */
  function fillForm(v) {
    resetForm(); // from manager.js: leaves "edit" mode, clears the form
    $('title').value = v.title;
    setWhen(LLM.parseLocal(v.start), LLM.parseLocal(v.end));
    $('priority').value = v.priority;
    $('taskForm').scrollIntoView({ block: 'center', behavior: 'smooth' });
    $('title').focus();
  }

  function setBusy(busy) {
    $('aiGo').disabled = busy;
    $('aiStop').hidden = !busy;
    $('aiText').disabled = busy;
  }

  async function go() {
    const text = $('aiText').value.trim();
    if (!text) return status('Type what you need to do first.', 'warn');
    const ai = await AIConfig.getAI();
    if (!AIConfig.hasKey(ai)) {
      $('aiSettings').open = true;
      $('aiKey').focus();
      return status('Add your Gemini API key under AI settings (free key from aistudio.google.com/app/apikey), or choose Local proxy.', 'warn');
    }
    const cfg = AIConfig.toCfg(ai);
    controller = new AbortController();
    setBusy(true);
    const out = $('aiStream');
    out.hidden = false;
    out.textContent = '';
    status('Attempt 1: streaming…');

    try {
      const r = await LLM.runTask(cfg, text, {
        now: new Date(),
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        signal: controller.signal,
        onToken: (t) => {
          pending = t;
          if (!raf) raf = requestAnimationFrame(() => { raf = 0; out.textContent = pending; out.scrollTop = out.scrollHeight; });
        },
        onAttempt: (a) => {
          if (a.phase === 'done' && a.errors.length && a.n === 1) {
            status(`Reply failed validation (${a.errors[0]}). Retrying once with the error…`, 'warn');
          } else if (a.phase === 'start' && a.n === 2) {
            pending = '';
            out.textContent = '';
          }
        }
      });
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      out.textContent = r.attempts[r.attempts.length - 1].text;
      const meta = `${AIConfig.fmtSec(r.latencyMs)} (first token ${AIConfig.fmtSec(r.ttftMs)}) · ${r.usage.in} in / ${r.usage.out} out tokens · ${AIConfig.fmtCost(r.cost, cfg.provider)}`;
      if (r.ok) {
        fillForm(r.value);
        status(`✓ Valid JSON, schema OK${r.retried ? ' after 1 retry' : ' on the first try'}. Review the form below and press Add task. ${meta}`, 'ok');
      } else {
        status(`✗ Still invalid after the retry: ${r.errors.join('; ')}. ${meta}`, 'err');
      }
    } catch (e) {
      if (e.name === 'AbortError') status('Stopped.', 'warn');
      else status(e.status === 429 && e.retryAfterMs ? `${e.message} Try again in about ${Math.ceil(e.retryAfterMs / 1000)} s.` : e.message, 'err');
    } finally {
      setBusy(false);
      controller = null;
    }
  }

  $('aiGo').addEventListener('click', go);
  $('aiStop').addEventListener('click', () => controller && controller.abort());
  $('aiText').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) go(); });
  $('aiAgent').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('agent.html') }));
  $('aiBench').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('benchmark.html') }));
  initSettings();
})();
