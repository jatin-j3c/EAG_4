// End-to-end UI test: real extension pages in headless Chromium, mock Gemini server, stubbed chrome.* APIs.
// Run with: node tests/ui.test.js   (needs: npm i playwright, a Chromium)
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const mock = require('./mock.js');

const ROOT = path.join(__dirname, '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png' };
let failures = 0;
const check = (name, ok, extra) => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); };

(async () => {
  const api = await mock.start(0);
  const stat = http.createServer((req, res) => {
    const f = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
    if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => stat.listen(0, '127.0.0.1', r));
  const BASE = `http://127.0.0.1:${stat.address().port}`;
  const browser = await chromium.launch();

  async function open(file, ai) {
    const ctx = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(({ BASE, ai }) => {
      const store = { ai };
      window.chrome = {
        storage: {
          local: {
            get: async (k) => (typeof k === 'string' ? { [k]: store[k] } : { ...store }),
            set: async (o) => { Object.assign(store, JSON.parse(JSON.stringify(o))); }
          },
          onChanged: { addListener() {} }
        },
        runtime: { getURL: (p) => `${BASE}/${p}`, sendMessage() {} },
        tabs: { create() {} }
      };
      window.__store = store;
    }, { BASE, ai });
    await page.goto(`${BASE}/${file}`);
    return { page, errors, ctx };
  }
  const aiCfg = (model, extra) => ({ provider: 'gemini', model, apiKey: 'test-key', geminiBase: api.url, native: true, ollamaUrl: api.url, ...extra });

  /* ---- 1. quick add: streaming + validation + form fill ---- */
  {
    const { page, errors, ctx } = await open('sidepanel.html', aiCfg('gemini-2.5-flash'));
    await page.evaluate(() => {
      window.__lens = [];
      new MutationObserver(() => window.__lens.push(document.getElementById('aiStream').textContent.length))
        .observe(document.getElementById('aiStream'), { childList: true, characterData: true, subtree: true });
    });
    await page.fill('#aiText', mock.TASKS[0].text);
    await page.click('#aiGo');
    await page.waitForFunction(() => /Valid JSON/.test(document.getElementById('aiStatus').textContent), null, { timeout: 8000 });
    const lens = await page.evaluate(() => window.__lens);
    const distinct = [...new Set(lens)].filter((n) => n > 0);
    check('streaming: reply text grows in several steps', distinct.length >= 3, `lengths ${distinct.join(',')}`);
    check('streaming: text only grows', JSON.stringify(distinct) === JSON.stringify([...distinct].sort((a, b) => a - b)));
    const f = await page.evaluate(() => ({ t: title.value, sd: startDate.value, st: startTime.value, ed: endDate.value, et: endTime.value, p: priority.value, s: aiStatus.textContent }));
    check('form filled from validated JSON', f.t === 'Do: dentist' && f.sd === '2026-12-22' && f.st === '15:00' && f.et === '16:00' && f.p === 'medium', JSON.stringify(f));
    check('status shows tokens, latency and cost', /200 in \/ 40 out tokens/.test(f.s) && /\$0\.00016/.test(f.s) && /first token/.test(f.s), f.s);
    check('no page errors', errors.length === 0, errors.join('|'));
    await ctx.close();
  }

  /* ---- 2. quick add: invalid first reply -> retry with error ---- */
  {
    const { page, ctx } = await open('sidepanel.html', aiCfg('mock-flaky'));
    await page.fill('#aiText', mock.TASKS[0].text);
    await page.click('#aiGo');
    await page.waitForFunction(() => /Valid JSON/.test(document.getElementById('aiStatus').textContent), null, { timeout: 8000 });
    const s = await page.textContent('#aiStatus');
    check('retry: status says it succeeded after 1 retry', /after 1 retry/.test(s), s);
    const last = api.requests.at(-1).body.contents;
    check('retry: second request carried the validation error', last.length === 3 && /rejected by validation/.test(last[2].parts[0].text));
    await ctx.close();
  }

  /* ---- 3. quick add: still invalid after the retry -> clear error, form untouched ---- */
  {
    const { page, ctx } = await open('sidepanel.html', aiCfg('alwaysbad'));
    await page.fill('#aiText', mock.TASKS[0].text);
    await page.click('#aiGo');
    await page.waitForFunction(() => /Still invalid/.test(document.getElementById('aiStatus').textContent), null, { timeout: 8000 });
    check('invalid twice: error shown, form not filled', (await page.inputValue('#title')) === '');
    await ctx.close();
  }

  /* ---- 4. missing key ---- */
  {
    const { page, ctx } = await open('sidepanel.html', aiCfg('gemini-2.5-flash', { apiKey: '' }));
    await page.fill('#aiText', 'hello');
    await page.click('#aiGo');
    const s = await page.textContent('#aiStatus');
    check('missing key: asks for the key and opens AI settings', /API key/.test(s) && (await page.evaluate(() => aiSettings.open)), s);
    await ctx.close();
  }

  /* ---- 5. Ollama provider through the UI ---- */
  {
    const { page, ctx } = await open('sidepanel.html', aiCfg('good', { provider: 'ollama' }));
    await page.fill('#aiText', mock.TASKS[2].text);
    await page.click('#aiGo');
    await page.waitForFunction(() => /Valid JSON/.test(document.getElementById('aiStatus').textContent), null, { timeout: 8000 });
    const s = await page.textContent('#aiStatus');
    check('ollama: works, shows $0 (local)', /\$0 \(local\)/.test(s) && /150 in \/ 35 out/.test(s), s);
    await ctx.close();
  }

  /* ---- 6. benchmark page: two models, table, markdown ---- */
  {
    const { page, errors, ctx } = await open('benchmark.html', aiCfg('gemini-2.5-flash'));
    await page.waitForFunction(() => document.getElementById('caseCount').textContent === '15');
    await page.fill('#aModel', 'gemini-2.5-flash');
    await page.fill('#bModel', 'mock-flaky');
    await page.fill('#pace', '0');
    await page.click('#run');
    await page.waitForSelector('#results:not([hidden])', { timeout: 60000 });
    const md = await page.evaluate(() => Bench.toMarkdown(JSON.parse(JSON.stringify(window.__store.lastBenchmark))));
    console.log('\n' + md + '\n');
    const rows = await page.$$eval('#summary tr', (trs) => trs.map((tr) => [...tr.children].map((c) => c.textContent)));
    check('benchmark: model A scores 15/15 on success and valid JSON', /15\/15/.test(rows[1][1]) && /15\/15/.test(rows[1][2]), rows[1].join(' | '));
    check('benchmark: model A cost per 100 requests = $0.016', rows[1][6] === '$0.016', rows[1][6]);
    check('benchmark: flaky model B -> 7/15 valid first try, 15/15 after retry', /^7\/15/.test(rows[2][2]) && /^15\/15/.test(rows[2][3]), rows[2].join(' | '));
    check('benchmark: unknown price shows n/a', rows[2][6] === 'n/a', rows[2][6]);
    check('benchmark: latency columns are filled', /s$/.test(rows[1][4]) && /s$/.test(rows[1][5]), `${rows[1][4]} / ${rows[1][5]}`);
    const caseRows = await page.$$eval('#cases tr', (t) => t.length);
    check('benchmark: per-case table has every case', caseRows === 16, String(caseRows));
    check('benchmark: no page errors', errors.length === 0, errors.join('|'));
    await ctx.close();
  }

  /* ---- 6b. proxy mode: no key in the extension, key added by the local proxy ---- */
  {
    const os = require('os');
    const proxy = require('../proxy/proxy.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-ui-'));
    const envFile = path.join(dir, '.env');
    const px = await proxy.start({ port: 0, envPath: envFile, upstream: api.url, allowedOrigins: [BASE], log: () => {} });
    const cfg = aiCfg('gemini-2.5-flash', { apiKey: '', keySource: 'proxy', proxyUrl: px.url });
    const { page, errors, ctx } = await open('sidepanel.html', cfg);
    await page.click('#aiSettings summary').catch(() => {});
    await page.click('#aiProxyTest');
    await page.waitForFunction(() => /Proxy is running but has no key|Cannot reach/.test(document.getElementById('aiStatus').textContent), null, { timeout: 5000 });
    check('proxy mode: test button reports a missing key file', /no key/.test(await page.textContent('#aiStatus')), await page.textContent('#aiStatus'));
    fs.writeFileSync(envFile, 'GEMINI_API_KEY=fake-ui-test-key\n');
    await page.click('#aiProxyTest');
    await page.waitForFunction(() => /✓ Proxy is running/.test(document.getElementById('aiStatus').textContent), null, { timeout: 5000 });
    check('proxy mode: test button turns green once the key file exists (no restart)', true);
    await page.fill('#aiText', mock.TASKS[0].text);
    await page.click('#aiGo');
    await page.waitForFunction(() => /Valid JSON/.test(document.getElementById('aiStatus').textContent), null, { timeout: 8000 });
    check('proxy mode: quick add works with no key stored in the extension', (await page.inputValue('#title')) !== '' && !(await page.evaluate(() => JSON.stringify(window.__store)).then((j) => j.includes('fake-ui-test-key'))));
    await page.evaluate(() => { document.getElementById('aiStatus').textContent = ''; });
    await px.close();
    await page.fill('#aiText', mock.TASKS[0].text);
    await page.click('#aiGo');
    await page.waitForFunction(() => /proxy/i.test(document.getElementById('aiStatus').textContent), null, { timeout: 8000 });
    check('proxy mode: proxy stopped -> tells the user how to start it', /node proxy\/proxy\.js/.test(await page.textContent('#aiStatus')), await page.textContent('#aiStatus'));
    check('proxy mode: no page errors', errors.length === 0, errors.join('|'));
    await ctx.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  /* ---- 6b. agent page: full loop, reasoning chain, tools, task written ---- */
  {
    const { page, errors, ctx } = await open('agent.html', aiCfg('mock-agent'));
    await page.route('https://geocoding-api.open-meteo.com/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{}' }));
    await page.evaluate(() => {
      const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0);
      window.__store.tasks = [{ id: 'x', title: 'Standup', start: d.getTime(), end: d.getTime() + 3600000, priority: 'low', done: false }];
    });
    await page.selectOption('#mode', 'json');
    await page.fill('#goal', 'Calculate exp of fibs, check weather, book a 90 minute meeting tomorrow');
    await page.click('#run');
    await page.waitForSelector('.step.final', { timeout: 15000 });
    const titles = await page.$$eval('.step .step-title', (els) => els.map((e) => e.textContent));
    check('agent page: shows 5 model calls (full history each time)', titles.filter((t) => /asking the model/.test(t)).length === 5, titles.filter((t) => /asking the model/.test(t)).join(' | '));
    check('agent page: history grows 1,3,5,7,9 messages', [1, 3, 5, 7, 9].every((n) => titles.some((t) => t.includes(`all ${n} message`))));
    check('agent page: tool calls shown', ['calculator', 'get_weather', 'find_free_slot', 'add_task'].every((n) => titles.some((t) => /tool call/.test(t) && t.includes(n))));
    const txt = await page.textContent('#chain');
    check('agent page: exact sum shown', /"value": 3[0-9]{3}\.\d+/.test(txt) && txt.includes('3162.28'), txt.match(/"value": [\d.]+/) && txt.match(/"value": [\d.]+/)[0]);
    check('agent page: tool error shown as its own card', (await page.$$('.step.error')).length === 1 && /No city named "Mumbay"/.test(txt));
    const tasks = await page.evaluate(() => window.__store.tasks);
    check('agent page: add_task wrote a 90-min task after the standup', tasks.length === 2 && tasks[1].title === 'Team meeting' && tasks[1].end - tasks[1].start === 5400000);
    check('agent page: final answer card + status line', /meeting added/.test(await page.textContent('.step.final')) && /5 model calls, 4 tool calls/.test(await page.textContent('#status')), await page.textContent('#status'));
    check('agent page: key never in the page store', !(await page.evaluate(() => JSON.stringify(window.__store))).includes('fake'));
    check('agent page: no page errors', errors.length === 0, errors.join('|'));
    await ctx.close();
  }

  /* ---- 6c. agent page, NATIVE function calling: ids, parallel calls, thought signature round trip ---- */
  {
    const { page, errors, ctx } = await open('agent.html', aiCfg('mock-agent'));
    await page.route('https://geocoding-api.open-meteo.com/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{}' }));
    await page.evaluate(() => {
      const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0);
      window.__store.tasks = [{ id: 'x', title: 'Standup', start: d.getTime(), end: d.getTime() + 3600000, priority: 'low', done: false }];
    });
    const before = api.requests.length;
    await page.fill('#goal', 'Calculate exp of fibs, check weather, book a 90 minute meeting tomorrow');
    await page.click('#run');   // mode = auto -> native for Gemini
    await page.waitForSelector('.step.final', { timeout: 15000 });
    const titles = await page.$$eval('.step .step-title', (els) => els.map((e) => e.textContent));
    const txt = await page.textContent('#chain');
    check('native: 4 model calls, 4 tool calls', /4 model calls, 4 tool calls/.test(await page.textContent('#status')), await page.textContent('#status'));
    check('native: two calls in one turn, each shown with its id', titles.some((t) => /calculator.*id fc-1.*several calls/.test(t)) && titles.some((t) => /get_weather.*id fc-2.*several calls/.test(t)), titles.filter((t) => /tool call/.test(t)).join(' | '));
    check('native: results carry the matching id', titles.some((t) => /result from calculator\s+\[id fc-1\]/.test(t)) && titles.some((t) => /get_weather returned an error\s+\[id fc-2\]/.test(t)));
    check('native: exact sum', txt.includes('3162.28'));
    const reqs = api.requests.slice(before).filter((r) => /:generateContent/.test(r.url));
    check('native: used generateContent with functionDeclarations', reqs.length === 4 && reqs[0].body.tools[0].functionDeclarations.length === 5, String(reqs.length));
    const decl = reqs[0].body.tools[0].functionDeclarations.find((d) => d.name === 'add_task');
    check('native: declarations are schema-clean and say read-only vs writes', !JSON.stringify(reqs[0].body.tools).includes('additionalProperties') && /^CHANGES YOUR TASK LIST/.test(decl.description) && /^READ-ONLY/.test(reqs[0].body.tools[0].functionDeclarations[0].description));
    const r2 = reqs[1].body.contents;
    check('native: request 2 echoes the model parts incl. thoughtSignature', r2[1].role === 'model' && r2[1].parts.some((p) => p.thoughtSignature === 'SIG-A'));
    check('native: request 2 answers both calls by id', r2[2].parts.length === 2 && r2[2].parts[0].functionResponse.id === 'fc-1' && r2[2].parts[1].functionResponse.id === 'fc-2' && !!r2[2].parts[1].functionResponse.response.error);
    check('native: history grows 1,3,5,7', reqs.map((r) => r.body.contents.length).join() === '1,3,5,7', reqs.map((r) => r.body.contents.length).join());
    const tasks = await page.evaluate(() => window.__store.tasks);
    check('native: add_task wrote the meeting', tasks.length === 2 && tasks[1].title === 'Team meeting');
    const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#saveLog')]);
    const logPath = await dl.path();
    const log = fs.readFileSync(logPath, 'utf8');
    check('native: Download log saves a .md with calls, ids, results and the final answer', /^agent-log-.*\.md$/.test(dl.suggestedFilename()) && log.includes('fc-1') && log.includes('Tool error') && log.includes('3162.28') && log.includes('### Final answer'), dl.suggestedFilename());
    check('native: no page errors', errors.length === 0, errors.join('|'));
    await ctx.close();
  }
  {
    // a model that refuses function calling -> falls back to JSON text on its own
    const { page, errors, ctx } = await open('agent.html', aiCfg('no-tools'));
    await page.fill('#goal', 'hello');
    await page.click('#run');
    await page.waitForSelector('.step.thought', { timeout: 8000 });
    check('native: HTTP 400 shows a note and falls back to JSON mode', /Switching to JSON-text mode/.test(await page.textContent('#chain')));
    await ctx.close();
  }

  /* ---- 7. scoring catches wrong answers ---- */
  {
    const Bench = require('../benchmark.js');
    const exp = mock.TASKS[1].expect;
    const ok = { title: 'Submit tax report', start: exp.start, end: exp.end, priority: 'high' };
    check('score: exact answer passes', Bench.score(exp, ok).length === 0);
    check('score: wrong priority and end are both reported', Bench.score(exp, { ...ok, priority: 'low', end: '2026-12-25T19:00' }).length === 2);
    check('score: missing keyword reported', Bench.score(exp, { ...ok, title: 'Do thing' }).length === 1);
  }

  await browser.close(); stat.close(); await api.close();
  console.log(failures ? `\n${failures} FAILED` : '\nall UI checks passed');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
