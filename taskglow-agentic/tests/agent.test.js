// Agent tests: scripted fake LLM, fake storage, fake fetch. No network, no real key.
const test = require('node:test');
const assert = require('node:assert');
const { makeTools, calculate } = require('../tools.js');
const { runAgent } = require('../agent.js');

const NOW = new Date(2026, 11, 25, 22, 0).getTime(); // Fri 2026-12-25 22:00 local
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime();

function env(initial = [], fetchImpl) {
  const store = { tasks: initial.slice() };
  return {
    store,
    loadTasks: async () => store.tasks.slice(),
    saveTasks: async (t) => { store.tasks = t; },
    now: () => NOW,
    uuid: (() => { let i = 0; return () => 'id' + (++i); })(),
    fetch: fetchImpl || (async () => { throw new Error('offline'); })
  };
}
const json = (v, ok = true, status = 200) => ({ ok, status, json: async () => v });
const weatherFetch = async (url) => {
  if (url.includes('geocoding')) return json(/Mumbai/.test(url) ? { results: [{ name: 'Mumbai', country: 'India', latitude: 19.07, longitude: 72.88 }] } : {});
  return json({ daily: { time: ['2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28'], temperature_2m_max: [31, 32, 30, 29], temperature_2m_min: [22, 23, 21, 21], precipitation_probability_max: [0, 5, 10, 0] } });
};
const byName = (e) => Object.fromEntries(makeTools(e).map((t) => [t.name, t]));

test('calculator: exponential sum of the first 6 Fibonacci numbers', async () => {
  const v = calculate('exp(fib(1))+exp(fib(2))+exp(fib(3))+exp(fib(4))+exp(fib(5))+exp(fib(6))');
  const want = [1, 1, 2, 3, 5, 8].reduce((a, n) => a + Math.exp(n), 0);
  assert.ok(Math.abs(v - want) < 1e-9);
});
test('calculator: precedence, power, unary, errors are helpful and nothing is eval-ed', () => {
  assert.strictEqual(calculate('2+3*4'), 14);
  assert.strictEqual(calculate('2^3^2'), 512);
  assert.strictEqual(calculate('-(2+3)*2'), -10);
  assert.strictEqual(calculate('sqrt(16)+pi*0'), 4);
  assert.throws(() => calculate('1/0'), /Division by zero/);
  assert.throws(() => calculate('foo(2)'), /Unknown function "foo"/);
  assert.throws(() => calculate('(1+2'), /closing parenthesis/);
  assert.throws(() => calculate('process.exit()'), /Unknown|Unexpected/);
  assert.throws(() => calculate('fib(0)'), /fib\(n\) needs/);
  assert.throws(() => calculate(''), /empty/);
});
test('get_weather: ok, unknown city, offline, bad date', async () => {
  const t = byName(env([], weatherFetch)).get_weather;
  const r = await t.run({ city: 'Mumbai' });
  assert.strictEqual(r.city, 'Mumbai'); assert.strictEqual(r.forecast.length, 3);
  assert.strictEqual((await t.run({ city: 'Mumbai', date: '2026-12-26' })).forecast[0].max_c, 32);
  await assert.rejects(t.run({ city: 'Mumbai', date: '2027-02-01' }), /No forecast for 2027-02-01/);
  await assert.rejects(t.run({ city: 'Mumbay' }), /No city named "Mumbay"/);
  await assert.rejects(byName(env()).get_weather.run({ city: 'Mumbai' }), /Could not reach the weather service/);
});
test('list_tasks + find_free_slot + add_task work together', async () => {
  const e = env([
    { id: 'a', title: 'Standup', start: at(26, 9), end: at(26, 10), priority: 'low', done: false },
    { id: 'b', title: 'Lunch', start: at(26, 12), end: at(26, 13), priority: 'low', done: false },
    { id: 'c', title: 'Old', start: at(26, 10), end: at(26, 17), priority: 'low', done: true }
  ]);
  const t = byName(e);
  assert.strictEqual((await t.list_tasks.run({ date: '2026-12-26' })).count, 2);
  const slot = await t.find_free_slot.run({ date: '2026-12-26', duration_minutes: 90 });
  assert.strictEqual(slot.first_fit.start, '2026-12-26T10:00');
  assert.strictEqual(slot.first_fit.end, '2026-12-26T11:30');
  await assert.rejects(t.find_free_slot.run({ date: '2026-12-26', duration_minutes: 480 }), /No free gap of 480 minutes/);
  await assert.rejects(t.find_free_slot.run({ date: '2026-02-30', duration_minutes: 30 }), /not a real date/);
  const added = await t.add_task.run({ title: 'Team meeting', start: slot.first_fit.start, end: slot.first_fit.end, priority: 'high' });
  assert.strictEqual(added.added, true); assert.deepStrictEqual(added.overlaps_with, []);
  assert.strictEqual(e.store.tasks.length, 4);
  assert.strictEqual(e.store.tasks[3].start, at(26, 10));
  await assert.rejects(t.add_task.run({ title: 'x', start: '2026-12-26T11:00', end: '2026-12-26T10:00', priority: 'low' }), /NOT added/);
  assert.strictEqual(e.store.tasks.length, 4);
});

// scripted model: replies in order and records what it was sent
function script(replies) {
  const seen = []; let i = 0;
  const callLLM = async (messages) => { seen.push(messages.map((m) => ({ ...m }))); const r = replies[i++]; return { text: typeof r === 'string' ? r : JSON.stringify(r), usage: { in: 100, out: 20 } }; };
  return { callLLM, seen };
}

test('loop: every LLM call carries the full history; reasoning chain is emitted in order', async () => {
  const e = env([], weatherFetch);
  const s = script([
    { thought: 'need maths', tool: 'calculator', args: { expression: 'exp(1)+exp(1)' } },
    { thought: 'need weather', tool: 'get_weather', args: { city: 'Mumbai', date: '2026-12-26' } },
    { thought: 'done', final: 'Sum is 5.44; Mumbai is 32C.' }
  ]);
  const events = [];
  const r = await runAgent({}, 'q', { tools: makeTools(e), callLLM: s.callLLM, now: NOW, onEvent: (x) => events.push(x.type) });
  assert.ok(r.ok); assert.strictEqual(r.llmCalls, 3); assert.strictEqual(r.steps, 2);
  assert.deepStrictEqual(s.seen.map((m) => m.length), [1, 3, 5]);
  assert.match(s.seen[2][2].content, /TOOL RESULT \(calculator\)/);
  assert.match(s.seen[2][4].content, /TOOL RESULT \(get_weather\)/);
  assert.deepStrictEqual(events, ['llm_call', 'thought', 'tool_call', 'tool_result', 'llm_call', 'thought', 'tool_call', 'tool_result', 'llm_call', 'thought', 'final']);
  assert.strictEqual(r.usage.in, 300);
});
test('loop: tool error is fed back and the model recovers', async () => {
  const s = script([
    { thought: 'weather', tool: 'get_weather', args: { city: 'Mumbay' } },
    { thought: 'fix spelling', tool: 'get_weather', args: { city: 'Mumbai' } },
    { final: 'ok' }
  ]);
  const r = await runAgent({}, 'q', { tools: makeTools(env([], weatherFetch)), callLLM: s.callLLM, now: NOW });
  assert.ok(r.ok);
  assert.match(s.seen[1][2].content, /TOOL ERROR \(get_weather\): No city named "Mumbay"/);
  assert.ok(r.trace.some((x) => x.type === 'tool_error'));
});
test('loop: invalid replies (bad JSON, unknown tool, bad args) get a helpful message', async () => {
  const s = script(['sure thing!', { tool: 'fly', args: {} }, { tool: 'calculator', args: { expr: '1' } }, { final: 'ok' }]);
  const r = await runAgent({}, 'q', { tools: makeTools(env()), callLLM: s.callLLM, now: NOW });
  assert.ok(r.ok);
  assert.strictEqual(r.trace.filter((x) => x.type === 'invalid').length, 3);
  assert.match(s.seen[2][4].content, /Unknown tool "fly". Available tools: calculator, get_weather/);
  assert.match(s.seen[3][6].content, /Bad arguments for calculator/);
});
test('loop: max steps guard and LLM error', async () => {
  const forever = async () => ({ text: JSON.stringify({ tool: 'calculator', args: { expression: '1+1' } }) });
  const r = await runAgent({}, 'q', { tools: makeTools(env()), callLLM: forever, now: NOW, maxSteps: 3 });
  assert.ok(!r.ok); assert.strictEqual(r.reason, 'max-steps'); assert.strictEqual(r.llmCalls, 3);
  const boom = async () => { throw new Error('gemini error 503: high demand'); };
  const r2 = await runAgent({}, 'q', { tools: makeTools(env()), callLLM: boom, now: NOW });
  assert.strictEqual(r2.reason, 'llm-error'); assert.match(r2.error, /503/);
});

test('list_tasks caps long lists at 20 and says how to narrow', async () => {
  const many = Array.from({ length: 25 }, (_, i) => ({ id: 't' + i, title: 'T' + i, start: at(26, 9) + i * 60000, end: at(26, 10), priority: 'low', done: false }));
  const r = await byName(env(many)).list_tasks.run({});
  assert.strictEqual(r.count, 25); assert.strictEqual(r.shown, 20); assert.strictEqual(r.truncated, true);
  assert.match(r.note, /first 20 of 25/);
});
test('every tool says whether it is read-only; only add_task writes', () => {
  const t = makeTools(env());
  assert.deepStrictEqual(t.filter((x) => !x.readOnly).map((x) => x.name), ['add_task']);
  for (const x of t) assert.match(x.description, x.readOnly ? /^READ-ONLY\./ : /^CHANGES YOUR TASK LIST/);
});

// scripted NATIVE model: returns {parts, usage}
function nativeScript(turns) {
  const seen = []; let i = 0;
  return { seen, callNative: async (contents) => { seen.push(JSON.parse(JSON.stringify(contents))); return { parts: turns[i++], usage: { in: 10, out: 5 } }; } };
}
test('native: parallel calls answered by id, parts echoed unchanged (thought signature kept)', async () => {
  const n = nativeScript([
    [{ text: 'two at once' }, { functionCall: { id: 'a1', name: 'calculator', args: { expression: '2+2' } }, thoughtSignature: 'SIG' }, { functionCall: { id: 'a2', name: 'nope', args: {} } }],
    [{ text: 'All done' }]
  ]);
  const r = await runAgent({ provider: 'gemini' }, 'q', { tools: makeTools(env()), mode: 'native', callNative: n.callNative, now: NOW });
  assert.ok(r.ok); assert.strictEqual(r.final, 'All done'); assert.strictEqual(r.llmCalls, 2);
  const second = n.seen[1];
  assert.strictEqual(second.length, 3);
  assert.strictEqual(second[1].parts[1].thoughtSignature, 'SIG');
  assert.deepStrictEqual(second[2].parts.map((p) => p.functionResponse.id), ['a1', 'a2']);
  assert.strictEqual(second[2].parts[0].functionResponse.response.result.value, 4);
  assert.match(second[2].parts[1].functionResponse.response.error, /Unknown tool "nope"/);
});
test('native: bad arguments become an error response; tool crash does not stop the loop', async () => {
  const n = nativeScript([
    [{ functionCall: { name: 'calculator', args: { expr: '1' } } }],
    [{ functionCall: { name: 'calculator', args: { expression: '1/0' } } }],
    [{ text: 'gave up politely' }]
  ]);
  const r = await runAgent({ provider: 'gemini' }, 'q', { tools: makeTools(env()), mode: 'native', callNative: n.callNative, now: NOW });
  assert.ok(r.ok);
  assert.match(n.seen[1][2].parts[0].functionResponse.response.error, /Bad arguments for calculator/);
  assert.strictEqual(n.seen[1][2].parts[0].functionResponse.id, undefined); // no id from the model -> none echoed
  assert.match(n.seen[2][4].parts[0].functionResponse.response.error, /Division by zero/);
  assert.ok(r.trace.filter((x) => x.type === 'tool_call').every((x) => /^call_\d+_1$/.test(x.id)));
});
test('native: HTTP 400 on the first request falls back to JSON mode; later errors do not', async () => {
  const bad = async () => { const e = new Error('no function calling'); e.status = 400; throw e; };
  const s = script([{ thought: 'plain', final: 'json worked' }]);
  const events = [];
  const r = await runAgent({ provider: 'gemini' }, 'q', { tools: makeTools(env()), mode: 'native', callNative: bad, callLLM: s.callLLM, now: NOW, onEvent: (e) => events.push(e.type) });
  assert.ok(r.ok); assert.strictEqual(r.final, 'json worked');
  assert.deepStrictEqual(events.slice(0, 3), ['llm_call', 'note', 'llm_call']);
  const later = async () => { const e = new Error('server on fire'); e.status = 500; throw e; };
  const r2 = await runAgent({ provider: 'gemini' }, 'q', { tools: makeTools(env()), mode: 'native', callNative: later, callLLM: s.callLLM, now: NOW });
  assert.strictEqual(r2.reason, 'llm-error');
});
test('native: max steps and empty reply', async () => {
  const loop = async () => ({ parts: [{ functionCall: { name: 'calculator', args: { expression: '1' } } }] });
  const r = await runAgent({ provider: 'gemini' }, 'q', { tools: makeTools(env()), mode: 'native', callNative: loop, now: NOW, maxSteps: 2 });
  assert.strictEqual(r.reason, 'max-steps'); assert.strictEqual(r.llmCalls, 2);
  const empty = nativeScript([[{ text: '  ' }], [{ text: 'ok now' }]]);
  const r2 = await runAgent({ provider: 'gemini' }, 'q', { tools: makeTools(env()), mode: 'native', callNative: empty.callNative, now: NOW });
  assert.ok(r2.ok); assert.ok(r2.trace.some((x) => x.type === 'invalid'));
});

test('toMarkdown writes request, ordered steps, tool calls/results/errors and the full history', async () => {
  const { toMarkdown } = require('../agent.js');
  const s = script([
    { thought: 'maths', tool: 'calculator', args: { expression: '1/0' } },
    { thought: 'retry', tool: 'calculator', args: { expression: '10/4' } },
    { final: 'ok 2.5' }
  ]);
  const r = await runAgent({ provider: 'gemini', model: 'm' }, 'divide', { tools: makeTools(env()), callLLM: s.callLLM, now: NOW });
  const md = toMarkdown({ goal: 'divide', provider: 'gemini', model: 'm', mode: 'json', when: 'now', result: r });
  assert.match(md, /## Request[\s\S]*divide/);
  assert.ok(md.indexOf('Tool error') < md.indexOf('Tool result'));
  assert.match(md, /Division by zero/); assert.match(md, /### Final answer\n\nok 2.5/);
  assert.match(md, /sends all 5 messages so far/); assert.match(md, /Full history sent on the last model call/);
  assert.ok(!/api[-_ ]?key/i.test(md));
});
