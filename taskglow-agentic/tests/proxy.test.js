// Run with: node --test tests/proxy.test.js
// Uses a FAKE key in a temporary file and a mock upstream. No real key or API is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const mock = require('./mock.js');
const proxy = require('../proxy/proxy.js');
const LLM = require('../llm.js');

const FAKE = 'AIzaFAKE_KEY_for_tests_0123456789';
const NOW = '2026-12-21T10:20';
let up, px, dir, envFile;
const logs = [];
const bodies = [];

function call(base, { method = 'GET', p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const r = http.request({ hostname: u.hostname, port: u.port, path: p, method, headers }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => { bodies.push(t, JSON.stringify(res.headers)); resolve({ status: res.statusCode, headers: res.headers, text: t }); });
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}
const GEN = '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse';
const BODY = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'Request: "Call the dentist tomorrow at 3pm"' }] }] });
const proxyCfg = (extra) => ({ provider: 'gemini', model: 'gemini-2.5-flash', apiKey: '', baseUrl: px.url, viaProxy: true, native: true, ...extra });

test.before(async () => {
  up = await mock.start(0);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-proxy-'));
  envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, `# my keys\r\nOTHER=1\r\nGEMINI_API_KEY="${FAKE}"\r\n`);
  px = await proxy.start({ port: 0, envPath: envFile, upstream: up.url, log: (m) => logs.push(m) });
});
test.after(async () => { await px.close(); await up.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('the key from the file is added upstream; the extension sends no key; reply streams through', async () => {
  const chunks = [];
  const r = await LLM.runTask(proxyCfg(), mock.TASKS[0].text, { now: NOW, onToken: (t) => chunks.push(t.length) });
  assert.ok(r.ok && r.validFirstTry);
  assert.ok(chunks.length >= 4, 'streamed in several pieces');
  const seen = up.requests.at(-1);
  assert.equal(seen.headers['x-goog-api-key'], FAKE);
  assert.equal(seen.url, GEN);
  assert.equal(seen.body.generationConfig.responseMimeType, 'application/json');
});

test('a key sent by the client is ignored', async () => {
  await call(px.url, { method: 'POST', p: GEN, headers: { 'content-type': 'application/json', 'x-goog-api-key': 'WRONG' }, body: BODY });
  assert.equal(up.requests.at(-1).headers['x-goog-api-key'], FAKE);
});

test('browser requests from ordinary web pages are refused and never reach Google', async () => {
  const before = up.requests.length;
  const r = await call(px.url, { method: 'POST', p: GEN, headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: BODY });
  assert.equal(r.status, 403);
  assert.match(r.text, /Origin not allowed/);
  assert.equal(r.headers['access-control-allow-origin'], undefined);
  assert.equal(up.requests.length, before);
});

test('the Chrome extension origin is accepted and gets CORS headers; preflight works', async () => {
  const o = 'chrome-extension://abcdefghijklmnop';
  const pre = await call(px.url, { method: 'OPTIONS', p: GEN, headers: { origin: o } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers['access-control-allow-origin'], o);
  const r = await call(px.url, { method: 'POST', p: GEN, headers: { origin: o, 'content-type': 'application/json' }, body: BODY });
  assert.equal(r.status, 200);
  assert.equal(r.headers['access-control-allow-origin'], o);
});

test('--extension-id pins the proxy to one extension', async () => {
  const pinned = await proxy.start({ port: 0, envPath: envFile, upstream: up.url, extensionId: 'mine', log: () => {} });
  const ok = await call(pinned.url, { method: 'POST', p: GEN, headers: { origin: 'chrome-extension://mine', 'content-type': 'application/json' }, body: BODY });
  const other = await call(pinned.url, { method: 'POST', p: GEN, headers: { origin: 'chrome-extension://other', 'content-type': 'application/json' }, body: BODY });
  assert.equal(ok.status, 200); assert.equal(other.status, 403);
  await pinned.close();
});

test('only the two generate endpoints are forwarded (not an open relay)', async () => {
  const before = up.requests.length;
  for (const [method, p] of [['POST', '/v1beta/models'], ['GET', GEN], ['POST', '/v1beta/files'], ['POST', '/v1beta/models/x:embedContent'], ['POST', '/v1beta/models/../../etc:generateContent']]) {
    const r = await call(px.url, { method, p, headers: { 'content-type': 'application/json' }, body: method === 'POST' ? BODY : undefined });
    assert.equal(r.status, 404, `${method} ${p}`);
  }
  assert.equal(up.requests.length, before);
});

test('the key file is read on every request: missing file gives a clear error, creating it fixes it, no restart', async () => {
  const f = path.join(dir, 'later.env');
  const p2 = await proxy.start({ port: 0, envPath: f, upstream: up.url, log: () => {} });
  const miss = await call(p2.url, { method: 'POST', p: GEN, headers: { 'content-type': 'application/json' }, body: BODY });
  assert.equal(miss.status, 500);
  assert.match(miss.text, /Key file not found/);
  assert.ok(miss.text.includes(f), 'error names the file it looked for');
  assert.equal(JSON.parse((await call(p2.url, { p: '/health' })).text).keyFile, false);
  fs.writeFileSync(f, `GEMINI_API_KEY=${FAKE}\n`);
  const ok = await call(p2.url, { method: 'POST', p: GEN, headers: { 'content-type': 'application/json' }, body: BODY });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse((await call(p2.url, { p: '/health' })).text).keyFile, true);
  fs.writeFileSync(f, 'GEMINI_API_KEY=ANOTHER_KEY_VALUE_1234567890\n'); // rotate the key: still no restart
  await call(p2.url, { method: 'POST', p: GEN, headers: { 'content-type': 'application/json' }, body: BODY });
  assert.equal(up.requests.at(-1).headers['x-goog-api-key'], 'ANOTHER_KEY_VALUE_1234567890');
  await p2.close();
});

test('.env parsing: quotes, comments, export, CRLF, key-only file; problems are reported', () => {
  const t = (txt) => { const f = path.join(dir, 'p.env'); fs.writeFileSync(f, txt); return proxy.readKey(f); };
  assert.equal(t('GEMINI_API_KEY=abc123\n').key, 'abc123');
  assert.equal(t('export GEMINI_API_KEY="abc 123"\r\n').key, 'abc 123');
  assert.equal(t("GEMINI_API_KEY='k1'  # note\n").key, 'k1');
  assert.equal(t('GEMINI_API_KEY=k2 # note\n').key, 'k2');
  assert.equal(t('GOOGLE_API_KEY=k3\n').key, 'k3');
  assert.equal(t('\uFEFFGEMINI_API_KEY=k4\n').key, 'k4');
  assert.equal(t('# just the key below\nAIzaSyJustTheKeyOnOneLine_1234567\n').key, 'AIzaSyJustTheKeyOnOneLine_1234567');
  assert.match(t('FOO=bar\n').error, /No GEMINI_API_KEY/);
  assert.match(t('GEMINI_API_KEY=\n').error, /No GEMINI_API_KEY/);
  assert.match(proxy.readKey(path.join(dir, 'nope.env')).error, /not found/);
});

test('upstream status codes pass through (429 keeps its retry delay)', async () => {
  const r = await LLM.runTask(proxyCfg({ model: 'ratelimit' }), 'x', { now: NOW }).catch((e) => e);
  assert.equal(r.status, 429);
  assert.equal(r.retryAfterMs, 2500);
});

test('unreachable upstream -> 502, not a crash', async () => {
  const p3 = await proxy.start({ port: 0, envPath: envFile, upstream: 'http://127.0.0.1:9', log: () => {} });
  const r = await call(p3.url, { method: 'POST', p: GEN, headers: { 'content-type': 'application/json' }, body: BODY });
  assert.equal(r.status, 502);
  await p3.close();
});

test('proxy not running -> the extension error says how to start it', async () => {
  await assert.rejects(LLM.runTask({ ...proxyCfg(), baseUrl: 'http://127.0.0.1:9' }, 'x', { now: NOW }), /local key proxy.*node proxy\/proxy\.js/);
});

test('the key never appears in any response, header or log line', () => {
  const everything = logs.join('\n') + bodies.join('\n');
  assert.ok(logs.length > 5 && bodies.length > 5, 'there was something to check');
  assert.ok(!everything.includes(FAKE), 'fake key leaked');
  assert.ok(!everything.includes('ANOTHER_KEY_VALUE'), 'rotated fake key leaked');
});
