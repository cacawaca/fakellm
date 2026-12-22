import test from 'node:test';
import assert from 'node:assert/strict';
import { gpt, parseSse, readAll, start } from './helpers.js';

const TOOLS = [{ name: 'a', input: { city: 'Казань' } }, { name: 'b', input: { n: 1 } }];

test('JSON completion has the documented fields', async (t) => {
  const fake = await start(t, [{ match: 'tool', toolCalls: TOOLS }, { match: '*', reply: 'Hi.', usage: { input: 7, output: 3 } }]);
  const c = await (await gpt(fake, 'hello')).json();
  assert.equal(c.object, 'chat.completion');
  assert.equal(c.choices[0].message.content, 'Hi.');
  assert.equal(c.choices[0].message.tool_calls, undefined);
  assert.equal(c.choices[0].finish_reason, 'stop');
  assert.equal(c.usage.prompt_tokens, 7);
  assert.equal(c.usage.total_tokens, 10);

  const { choices: [{ message, finish_reason }] } = await (await gpt(fake, 'use a tool')).json();
  assert.equal(message.content, null);
  assert.equal(finish_reason, 'tool_calls');
  assert.deepEqual(message.tool_calls.map((x) => [x.type, x.function.name, JSON.parse(x.function.arguments)]), TOOLS.map((x) => ['function', x.name, x.input]));
});

test('chunks add up to the text and both tool calls, and end with [DONE]', async (t) => {
  const fake = await start(t, [{ match: '*', reply: 'Some text here.', toolCalls: TOOLS }]);
  const events = parseSse(await (await gpt(fake, 'x', { stream: true })).text());
  assert.equal(events.at(-1).data, '[DONE]');
  const chunks = events.slice(0, -1).map((e) => e.data);
  assert.equal(new Set(chunks.map((c) => c.id)).size, 1);
  for (const c of chunks) { assert.equal(c.object, 'chat.completion.chunk'); assert.equal('usage' in c, false); }
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  assert.equal(chunks.map((c) => c.choices[0].delta.content ?? '').join(''), 'Some text here.');
  const calls = [];
  for (const part of chunks.flatMap((c) => c.choices[0].delta.tool_calls ?? [])) {
    if (part.id) calls[part.index] = { name: part.function.name, args: '' };
    calls[part.index].args += part.function.arguments;
  }
  assert.deepEqual(calls.map((c) => ({ name: c.name, input: JSON.parse(c.args) })), TOOLS);
  assert.deepEqual(chunks.map((c) => c.choices[0].finish_reason).filter(Boolean), ['tool_calls']);
  assert.deepEqual(chunks.at(-1).choices[0].delta, {});
});

test('usage is streamed only when asked for, in a last chunk without choices', async (t) => {
  const fake = await start(t, [{ match: '*', reply: 'ok' }]);
  const events = parseSse(await (await gpt(fake, 'x', { stream: true, stream_options: { include_usage: true } })).text());
  const chunks = events.slice(0, -1).map((e) => e.data);
  assert.deepEqual(chunks.at(-1).choices, []);
  assert.ok(chunks.at(-1).usage.total_tokens > 0);
  for (const c of chunks.slice(0, -1)) assert.equal(c.usage, null);
});

test('errors have the OpenAI shape', async (t) => {
  const fake = await start(t, [
    { match: 'busy', error: 429 }, { match: 'down', error: 503 }, { match: 'broke', error: { status: 429, type: 'insufficient_quota', code: 'credit_balance_exhausted', message: 'No credit' } },
  ]);
  const get = async (text) => { const r = await gpt(fake, text); return [r.status, (await r.json()).error]; };
  const [status, error] = await get('busy');
  assert.equal(status, 429);
  assert.deepEqual(Object.keys(error).sort(), ['code', 'message', 'param', 'type']);
  assert.equal(error.code, 'rate_limit_exceeded');
  assert.equal((await get('down'))[1].code, 'server_is_overloaded');
  assert.deepEqual((await get('broke'))[1], { message: 'No credit', type: 'insufficient_quota', param: null, code: 'credit_balance_exhausted' });
});

test('a cut stream has no finish_reason and no [DONE]', async (t) => {
  const fake = await start(t, [{ match: '*', reply: 'one two three', cutAfter: 2 }]);
  const { text, broken } = await readAll(await gpt(fake, 'x', { stream: true }));
  assert.equal(broken, true);
  assert.doesNotMatch(text, /DONE|"finish_reason":"/);
  assert.equal(parseSse(text).map((e) => e.data.choices[0].delta.content ?? '').join(''), 'one two');
});
