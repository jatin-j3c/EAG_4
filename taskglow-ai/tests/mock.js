// Mock Gemini (SSE) and Ollama (NDJSON) servers for tests. No real API is contacted.
const http = require('http');
const path = require('path');
const fs = require('fs');

const TASKS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'benchmark', 'tasks.json'), 'utf8')).cases;
const VALID = { title: 'Call the dentist', start: '2026-12-22T15:00', end: '2026-12-22T16:00', priority: 'medium' };

function expectedFor(text) {
  const i = TASKS.findIndex((c) => text.includes(JSON.stringify(c.text).slice(1, -1)));
  if (i < 0) return { idx: -1, value: VALID };
  const e = TASKS[i].expect;
  return { idx: i, value: { title: 'Do: ' + e.keywords[0], start: e.start, end: e.end, priority: e.priority } };
}

// Decide what the fake model answers. `turns` = number of user messages (2 = this is the retry).
function reply(model, text, turns) {
  const { idx, value } = expectedFor(text);
  const retry = turns > 1;
  switch (model) {
    case 'mock-good': case 'good': return { json: value };
    case 'mock-meh': return { json: idx % 3 === 0 ? { ...value, priority: value.priority === 'high' ? 'low' : 'high' } : value };
    case 'mock-flaky': case 'badfirst':
      if (!retry && (idx < 0 || idx % 2 === 0)) return { raw: 'Sure! Here is your task: {"title": "oops", "start": "tomorrow"' };
      return { json: value };
    case 'alwaysbad': return { json: { ...value, end: value.start } };
    case 'old400': return { json: value, rejectSchema: true };
    case 'ratelimit': return { status: 429 };
    default: return { json: value };
  }
}

function start(port = 0) {
  const requests = [];
  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      const body = raw ? JSON.parse(raw) : {};
      const gem = /^\/v1beta\/models\/([^:]+):streamGenerateContent/.exec(req.url);
      const isOllama = req.url === '/api/chat';
      requests.push({ url: req.url, headers: req.headers, body });
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

      if (gem) {
        const model = decodeURIComponent(gem[1]);
        const msgs = body.contents || [];
        const userTurns = msgs.filter((m) => m.role === 'user').length;
        const text = msgs[0].parts[0].text;
        const r = reply(model, text, userTurns);
        if (r.status === 429) {
          res.writeHead(429, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: { code: 429, message: 'Quota exceeded. Please retry in 2.5s.' } }));
        }
        if (r.rejectSchema && body.generationConfig && body.generationConfig.responseJsonSchema) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: { code: 400, message: 'Unknown name "responseJsonSchema"' } }));
        }
        if (!req.headers['x-goog-api-key']) { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'API key missing' } })); }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const full = r.raw !== undefined ? r.raw : JSON.stringify(r.json);
        const n = 5; const size = Math.ceil(full.length / n);
        for (let i = 0; i < n; i++) {
          const part = full.slice(i * size, (i + 1) * size);
          const chunk = { candidates: [{ content: { role: 'model', parts: [{ text: part }] } }] };
          if (i === n - 1) chunk.usageMetadata = { promptTokenCount: 200 + (userTurns - 1) * 80, candidatesTokenCount: 40, thoughtsTokenCount: 0, totalTokenCount: 240 };
          res.write(`data: ${JSON.stringify(chunk)}\r\n\r\n`);
          await sleep(25);
        }
        return res.end();
      }

      if (isOllama) {
        const msgs = body.messages.filter((m) => m.role !== 'system');
        const userTurns = msgs.filter((m) => m.role === 'user').length;
        const r = reply(body.model, msgs[0].content, userTurns);
        if (r.status === 429) { res.writeHead(429); return res.end('{"error":"busy"}'); }
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        const full = r.raw !== undefined ? r.raw : JSON.stringify(r.json);
        const n = 6; const size = Math.ceil(full.length / n);
        for (let i = 0; i < n; i++) {
          res.write(JSON.stringify({ model: body.model, message: { role: 'assistant', content: full.slice(i * size, (i + 1) * size) }, done: false }) + '\n');
          await sleep(20);
        }
        res.write(JSON.stringify({ model: body.model, message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 150, eval_count: 35 }) + '\n');
        return res.end();
      }
      res.writeHead(404); res.end('not found');
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({
    server, requests, url: `http://127.0.0.1:${server.address().port}`, port: server.address().port, close: () => new Promise((r) => server.close(r))
  })));
}

module.exports = { start, TASKS, VALID };
if (require.main === module) start(Number(process.argv[2]) || 8787).then((m) => console.log('mock on', m.url));
