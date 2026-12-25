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

// Scripted agent model: calculator -> weather (typo, gets an error) -> find_free_slot -> add_task -> final.
function agentReply(msgs) {
  const first = msgs[0].parts[0].text;
  const m = /Current local time: (\d{4})-(\d{2})-(\d{2})/.exec(first);
  const t = new Date(+m[1], +m[2] - 1, +m[3] + 1);
  const date = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
  const last = msgs[msgs.length - 1].parts[0].text;
  const steps = [
    { thought: 'I need exact maths.', tool: 'calculator', args: { expression: 'exp(fib(1))+exp(fib(2))+exp(fib(3))+exp(fib(4))+exp(fib(5))+exp(fib(6))' } },
    { thought: 'Check the weather.', tool: 'get_weather', args: { city: 'Mumbay' } },
    { thought: 'City not found, find a free slot instead.', tool: 'find_free_slot', args: { date, duration_minutes: 90 } },
    { thought: 'Book it.', tool: 'add_task', args: { title: 'Team meeting', start: `${date}T10:00`, end: `${date}T11:30`, priority: 'high' } },
    { thought: 'All done.', final: 'Sum is ready, meeting added.' }
  ];
  return { json: steps[Math.min((msgs.length - 1) / 2, steps.length - 1)], _last: last };
}

// Scripted NATIVE function-calling model. Turn 1 asks for TWO calls at once (ids fc-1, fc-2, a thought signature on the first).
function nativeParts(contents) {
  const first = contents[0].parts[0].text;
  const mm = /Current local time: (\d{4})-(\d{2})-(\d{2})/.exec(first);
  const t = new Date(+mm[1], +mm[2] - 1, +mm[3] + 1);
  const date = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
  const turns = [
    [{ text: 'I need exact maths and the weather, so I will call two functions.' },
      { functionCall: { id: 'fc-1', name: 'calculator', args: { expression: 'exp(fib(1))+exp(fib(2))+exp(fib(3))+exp(fib(4))+exp(fib(5))+exp(fib(6))' } }, thoughtSignature: 'SIG-A' },
      { functionCall: { id: 'fc-2', name: 'get_weather', args: { city: 'Mumbay' } } }],
    [{ text: 'The city was not found; I will look for free time.' }, { functionCall: { id: 'fc-3', name: 'find_free_slot', args: { date, duration_minutes: 90 } }, thoughtSignature: 'SIG-B' }],
    [{ text: 'Booking the first free slot.' }, { functionCall: { id: 'fc-4', name: 'add_task', args: { title: 'Team meeting', start: `${date}T10:00`, end: `${date}T11:30`, priority: 'high' } } }],
    [{ text: 'Done: the sum is ready and the meeting is added.' }]
  ];
  return turns[Math.min((contents.length - 1) / 2, turns.length - 1)];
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
      const gem = /^\/v1beta\/models\/([^:]+):(streamGenerateContent|generateContent)/.exec(req.url);
      const isOllama = req.url === '/api/chat';
      requests.push({ url: req.url, headers: req.headers, body });
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

      if (gem && body.tools) {
        if (!req.headers['x-goog-api-key']) { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'API key missing' } })); }
        if (decodeURIComponent(gem[1]) === 'no-tools') { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'Function calling is not enabled for this model' } })); }
        const parts = nativeParts(body.contents);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 50 } }));
      }
      if (gem) {
        const model = decodeURIComponent(gem[1]);
        const msgs = body.contents || [];
        const userTurns = msgs.filter((m) => m.role === 'user').length;
        const text = msgs[0].parts[0].text;
        const isAgent = /agent inside Taskglow/.test((body.systemInstruction && body.systemInstruction.parts[0].text) || '');
        const r = isAgent ? agentReply(msgs) : reply(model, text, userTurns);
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
