import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, parseRules, RulesError } from '../src/index.js';
import { claude, gpt, start } from './helpers.js';

const replyOf = async (res) => { const b = await res.json(); return b.content?.[0]?.text ?? b.choices?.[0]?.message.content ?? b.error.message; };

test('an unmatched request gets a clear 400 that names the rules', async (t) => {
  const fake = await start(t, [{ name: 'greeting', match: 'hello', reply: 'hi' }]);
  for (const send of [claude, gpt]) {
    const res = await send(fake, 'goodbye');
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('x-fakellm'), 'no-match');
    const { error } = await res.json();
    assert.equal(error.type, 'invalid_request_error');
    assert.match(error.message, /no rule matches.*"goodbye".*"greeting"/);
  }
});

test('all conditions of a match must hold; the first matching rule wins', async (t) => {
  const fake = await start(t, [
    { match: { model: 'claude-opus-*', text: 'hi' }, reply: 'opus' },
    { match: { api: 'openai', text: 'hi' }, reply: 'openai' },
    { match: { system: 'pirate', regex: '^hi$', flags: 'gi' }, reply: 'arr' },
    { match: { text: 'hi' }, reply: 'plain' },
  ]);
  assert.equal(await replyOf(await claude(fake, 'hi', { model: 'claude-opus-9' })), 'opus');
  assert.equal(await replyOf(await gpt(fake, 'hi')), 'openai');
  // Twice: a regex with the g flag must not remember its position.
  for (let i = 0; i < 2; i++) assert.equal(await replyOf(await claude(fake, 'HI', { system: [{ type: 'text', text: 'You are a Pirate' }] })), 'arr');
  assert.equal(await replyOf(await claude(fake, 'hi')), 'plain');
  assert.equal(await replyOf(await claude(fake, 'hi there', { system: 'pirate' })), 'plain');
});

test('text matches only the latest user turn, so an agent loop can finish', async (t) => {
  const fake = await start(t, [
    { match: 'weather', toolCall: { name: 'w', input: {} } },
    { match: { toolResult: 'sunny' }, reply: 'Take a hat.' },
  ]);
  const ask = { role: 'user', content: 'weather?' };
  assert.equal(await replyOf(await claude(fake, [ask,
    { role: 'assistant', content: [{ type: 'tool_use', id: 'x', name: 'w', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: [{ type: 'text', text: 'Sunny, 25C' }] }] }])), 'Take a hat.');
  assert.equal(await replyOf(await gpt(fake, [ask,
    { role: 'assistant', content: null, tool_calls: [{ id: 'x', type: 'function', function: { name: 'w', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'x', content: 'sunny' }])), 'Take a hat.');
});

test('"times" lets a retry succeed, and reset brings the rule back', async (t) => {
  const fake = await start(t, [{ match: '*', times: 2, error: 529 }, { match: '*', reply: 'ok' }]);
  const statuses = async () => { const out = []; for (let i = 0; i < 3; i++) out.push((await claude(fake, 'x')).status); return out; };
  assert.deepEqual(await statuses(), [529, 529, 200]);
  fake.reset();
  assert.deepEqual(await statuses(), [529, 529, 200]);
});

test('the request log answers assertions over HTTP and in code', async (t) => {
  const fake = await start(t, [{ name: 'r', match: 'refund', reply: 'ok' }]);
  await claude(fake, 'Refund one', {}, { 'x-api-key': 'do-not-log-me' });
  await gpt(fake, 'refund two');
  await gpt(fake, 'other');
  const get = async (query) => { const res = await fetch(`${fake.url}/__requests${query}`); return [res.status, await res.json()]; };
  const [, all] = await get('');
  assert.equal(all.count, 3);
  assert.equal(all.requests[0].body.messages[0].content, 'Refund one');
  assert.doesNotMatch(JSON.stringify(all), /do-not-log-me/);
  assert.equal((await get('?text=refund&count=2'))[0], 200);
  assert.equal((await get('?rule=r&api=openai&count=1'))[0], 200);
  assert.equal((await get('?status=400&min=1&max=1'))[0], 200);
  const [status, body] = await get('?text=refund&count=3');
  assert.equal(status, 409);
  assert.match(body.message, /expected exactly 3.*got 2/);
  assert.equal((await get('?txt=refund'))[0], 400, 'a mistyped filter must not pass silently');
  assert.equal((await get('?count=two'))[0], 409);

  fake.assertRequests({ text: 'refund', count: 2 });
  assert.throws(() => fake.assertRequests({ text: 'nothing' }), /expected at least 1/);
  await fetch(`${fake.url}/__requests`, { method: 'DELETE' });
  assert.equal(fake.requests.length, 0);
});

test('warns when a rule calls a tool the request did not declare', async (t) => {
  const fake = await start(t, [{ match: '*', toolCall: { name: 'w' } }]);
  await claude(fake, 'x', { tools: [{ name: 'w', input_schema: { type: 'object' } }] });
  await claude(fake, 'x', { tools: [{ name: 'other', input_schema: { type: 'object' } }] });
  assert.equal(fake.requests[0].warning, undefined);
  assert.match(fake.requests[1].warning, /calls w/);
});

test('delay, bad JSON and unknown routes', async (t) => {
  const fake = await start(t, [{ match: 'slow', reply: 'ok', delayMs: 120 }]);
  const before = performance.now();
  assert.equal((await claude(fake, 'slow')).status, 200);
  assert.ok(performance.now() - before >= 100);
  assert.equal((await fetch(`${fake.url}/v1/messages`, { method: 'POST', body: '{oops' })).status, 400);
  assert.equal((await fetch(`${fake.url}/v1/messages`)).status, 405);
  const res = await fetch(`${fake.url}/v1/responses`, { method: 'POST', body: '{}' });
  assert.equal(res.status, 404);
  assert.match((await res.json()).error.message, /no route/);
});

test('close() drops a stream that is still running', async () => {
  const fake = createServer({ rules: [{ match: '*', reply: 'a b c d e f g h', chunkDelayMs: 5000 }] });
  await fake.listen();
  const res = await claude(fake, 'x', { stream: true });
  const before = performance.now();
  await fake.close();
  assert.ok(performance.now() - before < 1000);
  await assert.rejects(res.text());
});

test('listens on the loopback address only', async (t) => {
  const fake = await start(t, []);
  assert.match(fake.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const other = createServer([]);
  await assert.rejects(other.listen(Number(new URL(fake.url).port)), { code: 'EADDRINUSE' });
});

test('mistakes in rules are reported with their place', () => {
  const bad = (rule, message) => assert.throws(() => parseRules({ rules: [{ match: '*', reply: 'fine' }, rule] }), (e) => {
    assert.ok(e instanceof RulesError);
    assert.match(e.message, /^rules\[1\]/);
    assert.match(e.message, message);
    return true;
  });
  bad({ reply: 'x' }, /needs "match"/);
  bad({ match: {}, reply: 'x' }, /needs "match"/);
  bad({ match: '*' }, /needs one of/);
  bad({ match: '*', replay: 'x' }, /unknown key "replay"/);
  bad({ match: { txt: 'x' }, reply: 'x' }, /unknown key "txt"/);
  bad({ match: { regex: '(' }, reply: 'x' }, /regular expression/i);
  bad({ match: '*', error: 200 }, /between 400 and 599/);
  bad({ match: '*', error: 500, reply: 'x' }, /cannot be combined/);
  bad({ match: '*', toolCall: { name: 'a', arguments: {} } }, /unknown key "arguments"/);
  bad({ match: '*', reply: 'x', cutWith: 'error' }, /needs "cutAfter"/);
  assert.throws(() => parseRules({ rule: [] }), RulesError);
  assert.equal(parseRules([{ match: '*', reply: { ok: true } }])[0].text, '{"ok":true}');
});
