// AI settings shared by the side panel / tab (quick add) and the benchmark page.
(function (root) {
  const DEFAULT_AI = {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    apiKey: '',
    keySource: 'stored', // 'stored' = key pasted into this browser, 'proxy' = key stays in a local file read by proxy/proxy.js
    proxyUrl: 'http://127.0.0.1:8787',
    ollamaUrl: 'http://localhost:11434',
    geminiBase: '', // advanced / tests: empty = https://generativelanguage.googleapis.com
    native: true // ask the API to enforce the JSON schema (structured output)
  };
  const MODELS = {
    gemini: ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-3-flash-preview', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'],
    ollama: ['llama3.2', 'qwen2.5:3b', 'gemma3:4b', 'phi4-mini']
  };

  async function getAI() {
    const { ai } = await chrome.storage.local.get('ai');
    const cfg = { ...DEFAULT_AI, ...ai };
    // Google retired the 2.5 models for new accounts: move a saved 2.5 choice to the default (real API only, not test servers).
    if (cfg.provider === 'gemini' && !cfg.geminiBase && /^gemini-2\.5/.test(cfg.model)) {
      cfg.model = DEFAULT_AI.model;
      try { await chrome.storage.local.set({ ai: { ...cfg } }); } catch (e) { /* best effort */ }
    }
    return cfg;
  }
  async function saveAI(patch) {
    const cur = await getAI();
    await chrome.storage.local.set({ ai: { ...cur, ...patch } });
  }

  // Build the config object llm.js wants.
  function toCfg(ai, provider, model, native) {
    provider = provider || ai.provider;
    model = model || ai.model;
    return provider === 'ollama'
      ? { provider, model, baseUrl: ai.ollamaUrl, native: native !== undefined ? native : ai.native }
      : ai.keySource === 'proxy'
        ? { provider, model, apiKey: '', baseUrl: ai.proxyUrl, viaProxy: true, native: native !== undefined ? native : ai.native }
        : { provider, model, apiKey: ai.apiKey, baseUrl: ai.geminiBase || undefined, native: native !== undefined ? native : ai.native };
  }

  const hasKey = (ai) => ai.provider === 'ollama' || ai.keySource === 'proxy' || !!ai.apiKey;

  const fmtSec = (ms) => (ms == null ? 'n/a' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
  function fmtCost(c, provider) {
    if (provider === 'ollama') return '$0 (local)';
    if (c == null) return 'n/a (model not in price table)';
    return c < 0.01 ? `$${c.toFixed(5)}` : `$${c.toFixed(3)}`;
  }

  root.AIConfig = { DEFAULT_AI, MODELS, getAI, saveAI, toCfg, hasKey, fmtSec, fmtCost };
})(self);
