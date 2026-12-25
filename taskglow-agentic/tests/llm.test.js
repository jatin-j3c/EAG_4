// Run with: node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const LLM = require('../llm.js');
const mock = require('./mock.js');

const NOW = '2026-12-21T10:20';
let m;
test.before(async () => { m = await mock.start(0); });
test.after(async () => { await m.close(); });
const gem = (model, extra) => ({ provider: 'gemini', model, apiKey: 'test-key', baseUrl: m.url, native: true, ...extra });
const oll = (model, extra) => ({ provider: 'ollama', model, baseUrl: m.url, native: true, ...extra });

test('schema validator accepts a good task and explains every problem in a bad one', () => {
  assert.deepEqual(LLM.checkReply(JSON.stringify(mock.VALID)).errors, []);
  const bad = LLM.checkReply(JSON.stringify({ title: '', start: 'tomorrow', priority: 'urgent', extra: 1 }));
  const text = bad.errors.join('\n');
  assert.match(text, /\$\.title: must be at least 1/);
  assert.match(text, /\$\.start: "tomorrow" does not match/);
  assert.match(text, /\$\.priority: must be one of high, medium, low/);
  assert.match(text, /\$\.end: required property is missing/);
  assert.match(text, /\$\.extra: unexpected property/);
});

test('semantic checks: impossible dates and end <= start are rejected', () => {
  assert.match(LLM.checkReply(JSON.stringify({ ...mock.VALID, start: '2026-02-31T10:00' })).errors.join(), /not a real date/);
  assert.match(LLM.checkReply(JSON.stringify({ ...mock.VALID, end: mock.VALID.start })).errors.join(), /later than \$\.start/);
});

test('extractJson copes with code fences and chatter around the object', () => {
  assert.equal(LLM.extractJson('```json\n{"a":1}\n```').value.a, 1);
  assert.equal(LLM.extractJson('Sure! {"a":2} hope that helps').value.a, 2);
  assert.match(LLM.extractJson('no json here').error, /not valid JSON/);
  assert.match(LLM.extractJson('{"a": ').error, /not valid JSON/);
});

test('Gemini: streams token by token, sends the API key in a header, reports usage and cost', async () => {
  const seen = [];
  const r = await LLM.runTask(gem('gemini-2.5-flash'), mock.TASKS[0].text, { now: NOW, onToken: (t) => seen.push(t.length) });
  assert.ok(r.ok && r.validFirstTry && !r.retried);
  assert.equal(r.value.priority, 'medium');
  assert.ok(seen.length >= 4, 'reply arrived in several chunks');
  assert.deepEqual(seen, [...seen].sort((a, b) => a - b), 'text only grows');
  assert.equal(r.usage.in, 200); assert.equal(r.usage.out, 40);
  assert.ok(r.ttftMs > 0 && r.latencyMs >= r.ttftMs);
  assert.ok(Math.abs(r.cost - (200 * 0.3 + 40 * 2.5) / 1e6) < 1e-12);
  const req = m.requests.at(-1);
  assert.equal(req.headers['x-goog-api-key'], 'test-key');
  assert.ok(!req.url.includes('test-key'), 'key is never put in the URL');
  assert.equal(req.body.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(req.body.generationConfig.responseJsonSchema, LLM.SCHEMA);
  assert.deepEqual(req.body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
  assert.match(req.body.contents[0].parts[0].text, /Current local time: 2026-12-21 10:20 \(Monday\)/);
});

test('retry: invalid first reply -> exactly one retry that contains the validation error', async () => {
  const phases = [];
  const r = await LLM.runTask(gem('badfirst'), mock.TASKS[0].text, { now: NOW, onAttempt: (a) => phases.push(`${a.n}:${a.phase}`) });
  assert.ok(r.ok); assert.ok(!r.validFirstTry); assert.ok(r.retried);
  assert.equal(r.attempts.length, 2);
  assert.deepEqual(phases, ['1:start', '1:done', '2:start', '2:done']);
  const retryReq = m.requests.at(-1).body.contents;
  assert.equal(retryReq.length, 3);
  assert.equal(retryReq[1].role, 'model');
  assert.match(retryReq[1].parts[0].text, /oops/);
  assert.match(retryReq[2].parts[0].text, /rejected by validation/);
  assert.match(retryReq[2].parts[0].text, /not valid JSON/);
  assert.equal(r.usage.in, 200 + 280, 'tokens from both attempts are counted');
});

test('retry happens only once: a model that keeps failing ends as not ok after 2 attempts', async () => {
  const r = await LLM.runTask(gem('alwaysbad'), mock.TASKS[0].text, { now: NOW });
  assert.ok(!r.ok); assert.equal(r.attempts.length, 2);
  assert.match(r.errors.join(), /later than \$\.start/);
});

test('retry can be switched off', async () => {
  const r = await LLM.runTask(gem('alwaysbad'), mock.TASKS[0].text, { now: NOW, retry: false });
  assert.equal(r.attempts.length, 1); assert.ok(!r.ok);
});

test('Gemini 400 on the schema field: falls back automatically and records what was dropped', async () => {
  const r = await LLM.runTask(gem('old400'), mock.TASKS[0].text, { now: NOW });
  assert.ok(r.ok);
  assert.deepEqual(r.attempts[0].dropped, ['schema']);
  const last = m.requests.at(-1).body.generationConfig;
  assert.equal(last.responseJsonSchema, undefined);
  assert.equal(last.responseMimeType, 'application/json');
});

test('native=false sends no schema and no JSON mime type (tests the model on its own)', async () => {
  await LLM.runTask(gem('good', { native: false }), mock.TASKS[0].text, { now: NOW });
  const g = m.requests.at(-1).body.generationConfig;
  assert.equal(g.responseJsonSchema, undefined); assert.equal(g.responseMimeType, undefined);
});

test('429 surfaces status and the retry delay', async () => {
  await assert.rejects(LLM.runTask(gem('ratelimit'), 'x', { now: NOW }), (e) => e.status === 429 && e.retryAfterMs === 2500 && /Rate limit/.test(e.message));
});

test('missing key -> clear error', async () => {
  await assert.rejects(LLM.runTask(gem('good', { apiKey: '' }), 'x', { now: NOW }), (e) => e.status === 403 && /API key/.test(e.message));
});

test('Ollama: NDJSON streaming, schema passed in "format", token counts from the final line, cost 0', async () => {
  const seen = [];
  const r = await LLM.runTask(oll('good'), mock.TASKS[2].text, { now: NOW, onToken: (t) => seen.push(t) });
  assert.ok(r.ok && r.validFirstTry);
  assert.ok(seen.length >= 5);
  assert.equal(r.usage.in, 150); assert.equal(r.usage.out, 35); assert.equal(r.cost, 0);
  const b = m.requests.at(-1).body;
  assert.equal(b.stream, true); assert.deepEqual(b.format, LLM.SCHEMA); assert.equal(b.messages[0].role, 'system');
});

test('Ollama retry uses the same one-retry rule', async () => {
  const r = await LLM.runTask(oll('badfirst'), mock.TASKS[0].text, { now: NOW });
  assert.ok(r.ok && r.retried && r.attempts.length === 2);
});

test('unreachable server gives a helpful message', async () => {
  await assert.rejects(LLM.runTask({ provider: 'ollama', model: 'x', baseUrl: 'http://127.0.0.1:9', native: true }, 'x', { now: NOW }), /Cannot reach Ollama/);
});
