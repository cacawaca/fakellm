import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import * as anthropic from './anthropic.js';
import * as openai from './openai.js';
import { parseRules, pickRule } from './rules.js';

const MAX_BODY = 32 * 1024 * 1024;
const LOG_LIMIT = 1000;
const ROUTES = { '/v1/messages': anthropic, '/v1/chat/completions': openai, '/chat/completions': openai };
const FILTERS = ['text', 'model', 'rule', 'api', 'status'];
const CHECKS = ['count', 'min', 'max'];

/**
 * A fake LLM server. Nothing listens until `listen()` is called.
 * @param {object|Array} config  {"rules": [...]} as in the rules file
 * @param {{onRequest?: (entry: object) => void}} [options]
 */
export function createServer(config, { onRequest } = {}) {
  const rules = parseRules(config);
  const requests = [];
  let total = 0;
  let nextId = 0;
  const ids = (prefix) => `${prefix}_fake_${String(++nextId).padStart(6, '0')}`;

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (res.headersSent) res.destroy();
      else sendJson(res, 500, { error: { type: 'fakellm_internal_error', message: e.message } });
    });
  });

  async function handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/__requests') return control(req, res, url);
    const api = ROUTES[url.pathname];
    const shape = api ?? (url.pathname.startsWith('/v1/messages') ? anthropic : openai);
    const requestId = ids('req');
    res.setHeader(shape.requestIdHeader, requestId);

    const entry = { n: ++total, time: new Date().toISOString(), method: req.method, path: url.pathname, api: shape.name, status: null, rule: null };
    const finish = (status, extra = {}) => {
      Object.assign(entry, { status }, extra);
      requests.push(entry);
      if (requests.length > LOG_LIMIT) requests.shift();
      onRequest?.(entry);
    };
    const reject = (status, message, header) => {
      finish(status, { problem: message });
      if (header) res.setHeader('x-fakellm', header);
      sendJson(res, status, shape.errorBody({ status, message }, requestId));
    };

    if (!api) return reject(404, `fakellm has no route ${req.method} ${url.pathname}. It serves POST ${Object.keys(ROUTES).join(', ')} and /__requests.`, 'no-route');
    if (req.method !== 'POST') return reject(405, `${url.pathname} accepts only POST.`);

    const raw = await readBody(req);
    if (raw === null) return reject(413, `Request body is larger than ${MAX_BODY / 1024 / 1024} MB.`);
    let body;
    try { body = JSON.parse(raw); } catch (e) { return reject(400, `The request body is not valid JSON: ${e.message}`); }
    entry.body = body;
    const problem = body === null || typeof body !== 'object' ? 'the request body must be a JSON object' : api.validate(body, req.headers);
    if (problem) return reject(400, problem);

    const view = api.view(body);
    Object.assign(entry, { model: view.model, stream: view.stream, text: view.text, toolResult: view.toolResult });
    const rule = pickRule(rules, view);
    if (!rule) return reject(400, noMatch(rules, view), 'no-match');
    entry.rule = rule.name;
    const undeclared = rule.toolCalls.map((c) => c.name).filter((n) => !view.tools.includes(n));
    if (undeclared.length) entry.warning = `rule "${rule.name}" calls ${undeclared.join(', ')}, which the request does not declare in "tools"`;

    // Logged before answering, so a test that has the answer also sees the entry.
    finish(rule.error?.status ?? 200, rule.cutAfter === null ? {} : { cut: rule.cutWith });
    if (rule.delayMs) await sleep(rule.delayMs, null, { ref: false });
    if (res.destroyed) return undefined;

    if (rule.error) {
      if (rule.error.retryAfter !== undefined) res.setHeader('retry-after', String(rule.error.retryAfter));
      return sendJson(res, rule.error.status, api.errorBody(rule.error, requestId));
    }
    const answer = api.response(rule, body, ids);
    if (view.stream) return sendStream(res, api, api.stream(answer, body), rule);
    return rule.cutAfter === null ? sendJson(res, 200, answer) : cutJson(res, answer);
  }

  function control(req, res, url) {
    if (req.method === 'DELETE') { reset(); return sendJson(res, 200, { ok: true }); }
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, message: '/__requests accepts GET and DELETE.' });
    const query = Object.fromEntries(url.searchParams);
    const unknown = Object.keys(query).filter((k) => !FILTERS.includes(k) && !CHECKS.includes(k));
    if (unknown.length) return sendJson(res, 400, { ok: false, message: `unknown parameter "${unknown[0]}" (known: ${[...FILTERS, ...CHECKS].join(', ')})` });
    const found = find(query);
    const failure = checkCount(found.length, query);
    if (failure) return sendJson(res, 409, { ok: false, message: failure, total: requests.length, requests: found });
    return sendJson(res, 200, { ok: true, count: found.length, requests: found });
  }

  const find = (query = {}) => requests.filter((r) =>
    (query.text === undefined || (r.text ?? '').toLowerCase().includes(String(query.text).toLowerCase()))
    && ['model', 'rule', 'api', 'status'].every((k) => query[k] === undefined || String(r[k]) === String(query[k])));

  function reset() {
    requests.length = 0;
    for (const rule of rules) rule.used = 0;
  }

  const fake = {
    /** Requests seen so far, oldest first (the last 1000). */
    requests,
    find,
    /** Throws unless the number of matching requests fits: `assertRequests({ text: 'refund', count: 1 })`. */
    assertRequests(query = {}) {
      const failure = checkCount(find(query).length, query.count === undefined && query.min === undefined && query.max === undefined ? { ...query, min: 1 } : query);
      if (failure) throw new Error(`fakellm: ${failure}`);
    },
    /** Forgets the log and makes `times` rules available again. */
    reset,
    url: null,
    /** Starts on 127.0.0.1 only. Port 0 (default) picks a free one. Resolves to the base URL. */
    async listen(port = 0) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
      });
      fake.url = `http://127.0.0.1:${server.address().port}`;
      return fake.url;
    },
    /** Stops at once, dropping open streams. */
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
  return fake;
}

function checkCount(actual, { count, min, max, ...filters }) {
  const what = Object.entries(filters).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ') || 'any request';
  for (const [key, limit, ok] of [['exactly', count, (n) => actual === n], ['at least', min, (n) => actual >= n], ['at most', max, (n) => actual <= n]]) {
    if (limit === undefined) continue;
    if (!/^\d+$/.test(String(limit))) return `count, min and max must be whole numbers, got ${JSON.stringify(limit)}`;
    if (!ok(Number(limit))) return `expected ${key} ${limit} request(s) with ${what}, got ${actual}`;
  }
  return null;
}

function noMatch(rules, view) {
  const said = view.text ? `last user text: ${JSON.stringify(shorten(view.text))}` : view.toolResult !== null ? `the turn holds only a tool result: ${JSON.stringify(shorten(view.toolResult))}` : 'no user text';
  const names = rules.map((r) => `"${r.name}"${r.used >= r.times ? ' (used up)' : ''}`).join(', ') || 'none';
  return `fakellm: no rule matches this request (model "${view.model}", ${said}). Rules tried: ${names}.`;
}

const shorten = (text) => (text.length > 120 ? `${text.slice(0, 120)}...` : text);

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

/** Promises the whole body, sends half of it, then drops the connection. */
function cutJson(res, value) {
  const bytes = Buffer.from(JSON.stringify(value));
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': bytes.length });
  res.write(bytes.subarray(0, bytes.length >> 1), () => res.destroy());
}

async function sendStream(res, api, frames, rule) {
  const list = [...frames];
  const cutAt = rule.cutAfter === null ? list.length : cutIndex(list, rule.cutAfter);
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
  for (const { frame, delta } of list.slice(0, cutAt)) {
    if (delta && rule.chunkDelayMs) await sleep(rule.chunkDelayMs, null, { ref: false });
    if (res.destroyed) return;
    await new Promise((resolve) => { res.write(frame, resolve); });
  }
  if (rule.cutAfter === null) res.end();
  else if (rule.cutWith === 'error') res.end(api.streamErrorFrame());
  else res.destroy();
}

/** Where to cut: after `cutAfter` deltas, or after the last delta of a shorter reply, so a cut stream never looks complete. */
function cutIndex(frames, cutAfter) {
  const deltas = frames.flatMap((f, i) => (f.delta ? [i] : []));
  if (cutAfter < deltas.length) return deltas[cutAfter];
  return deltas.length ? deltas.at(-1) + 1 : 1;
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= MAX_BODY) chunks.push(chunk);
  }
  return size > MAX_BODY ? null : Buffer.concat(chunks).toString('utf8');
}
