#!/usr/bin/env node
/* Taskglow key proxy.
 *
 * Keeps your Gemini API key in a local file and adds it to requests on their way to Google,
 * so the browser extension never holds the key.
 *
 *   node proxy/proxy.js                 key file: ~/.taskglow/.env   (Windows: %USERPROFILE%\.taskglow\.env)
 *   node proxy/proxy.js --env D:\keys\gemini.env --port 8787
 *
 * Key file format (a .env file):   GEMINI_API_KEY=your_key_here
 * Zero dependencies. Listens on 127.0.0.1 only. Never logs, prints or returns the key.
 */
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Only the two Gemini generate endpoints are forwarded, so this can never become an open relay
// (no model listing, no file APIs, no other Google endpoints).
const ALLOWED_PATH = /^\/v1beta\/models\/[A-Za-z0-9._-]+:(streamGenerateContent|generateContent)$/;
const MAX_BODY = 1024 * 1024;

const defaultEnvPath = () => process.env.TASKGLOW_ENV || path.join(os.homedir(), '.taskglow', '.env');

// Read the key from the file on every request, so changing the key needs no restart.
function readKey(envPath) {
  let text;
  try { text = fs.readFileSync(envPath, 'utf8'); } catch (e) { return { error: `Key file not found: ${envPath}` }; }
  text = text.replace(/^\uFEFF/, '');
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?(?:GEMINI_API_KEY|GOOGLE_API_KEY)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m) continue;
    let v = m[1];
    const q = /^(["'])(.*)\1/.exec(v);
    v = q ? q[2] : v.replace(/\s+#.*$/, '');
    if (v) return { key: v.trim() };
  }
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (lines.length === 1 && /^[A-Za-z0-9_-]{20,}$/.test(lines[0])) return { key: lines[0] }; // file holding only the key
  return { error: `No GEMINI_API_KEY=... line found in ${envPath}` };
}

function start(opts = {}) {
  const envPath = path.resolve(opts.envPath || defaultEnvPath());
  const upstream = new URL(opts.upstream || process.env.UPSTREAM || 'https://generativelanguage.googleapis.com');
  const log = opts.log || ((m) => console.log(m));
  const extra = opts.allowedOrigins || [];
  const lib = upstream.protocol === 'https:' ? https : http;

  const originOk = (o) =>
    !o || (o.startsWith('chrome-extension://') && (!opts.extensionId || o === `chrome-extension://${opts.extensionId}`)) || extra.includes(o);

  const server = http.createServer((req, res) => {
    const origin = req.headers.origin;
    const send = (status, obj, headers) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...cors, ...headers });
      res.end(JSON.stringify(obj));
      log(`${req.method} ${(req.url || '').split('?')[0]} -> ${status}`);
    };
    // A web page in an ordinary tab always sends an Origin header, so it is refused here.
    if (!originOk(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 403, message: 'Origin not allowed. Only the Taskglow extension may use this proxy.' } }));
      return log(`${req.method} ${(req.url || '').split('?')[0]} -> 403 (origin refused)`);
    }
    const cors = origin ? {
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
      'Access-Control-Allow-Headers': 'content-type, x-goog-api-key',
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Max-Age': '600'
    } : {};

    const urlPath = (req.url || '').split('?')[0];
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.method === 'GET' && urlPath === '/health') {
      const k = readKey(envPath);
      return send(200, { ok: true, name: 'taskglow-proxy', keyFile: !!k.key, keyProblem: k.error || null, upstream: upstream.host });
    }
    if (req.method !== 'POST' || !ALLOWED_PATH.test(urlPath)) return send(404, { error: { code: 404, message: 'Path not allowed by the Taskglow proxy.' } });

    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { send(413, { error: { code: 413, message: 'Request too large' } }); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => {
      if (size > MAX_BODY) return;
      const k = readKey(envPath);
      if (!k.key) return send(500, { error: { code: 500, message: `${k.error}. Create it with a line: GEMINI_API_KEY=your_key` } });
      const body = Buffer.concat(chunks);
      const up = lib.request({
        method: 'POST', hostname: upstream.hostname, port: upstream.port || undefined, path: req.url,
        headers: {
          'content-type': req.headers['content-type'] || 'application/json',
          'content-length': body.length,
          accept: req.headers.accept || '*/*',
          'x-goog-api-key': k.key // set here; a key sent by the client is ignored
        }
      }, (ur) => {
        const h = { ...cors };
        for (const n of ['content-type', 'cache-control', 'retry-after']) if (ur.headers[n]) h[n] = ur.headers[n];
        res.writeHead(ur.statusCode, h);
        log(`POST ${urlPath} -> ${ur.statusCode}`);
        ur.pipe(res);
      });
      up.on('error', (e) => { if (!res.headersSent) send(502, { error: { code: 502, message: `Could not reach ${upstream.host}: ${e.code || e.message}` } }); else res.end(); });
      res.on('close', () => up.destroy());
      up.end(body);
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port === undefined ? 8787 : opts.port, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, port, url: `http://127.0.0.1:${port}`, envPath, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

module.exports = { start, readKey, defaultEnvPath };

if (require.main === module) {
  const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
  start({
    port: Number(arg('--port') || process.env.PORT || 8787),
    envPath: arg('--env'),
    extensionId: arg('--extension-id') || process.env.TASKGLOW_EXTENSION_ID
  }).then((p) => {
    const k = readKey(p.envPath);
    console.log(`Taskglow proxy listening on ${p.url}  (this computer only)`);
    console.log(`Key file: ${p.envPath}  ->  ${k.key ? 'found' : 'PROBLEM: ' + k.error}`);
    console.log('In Taskglow: AI settings -> Key source -> "Local proxy". Press Ctrl+C to stop.');
    try {
      if (fs.existsSync(path.join(process.cwd(), '.git')) && p.envPath.startsWith(process.cwd())) {
        console.log('WARNING: the key file is inside a git repository. Make sure it is listed in .gitignore.');
      }
    } catch (e) { /* ignore */ }
  }).catch((e) => {
    console.error(e.code === 'EADDRINUSE' ? 'Port already in use. Is the proxy already running? Use --port to pick another.' : e.message);
    process.exit(1);
  });
}
