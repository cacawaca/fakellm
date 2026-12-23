# fakellm

![fakellm: A fake LLM server for tests: no key, no cost](docs/cover.svg)

**Test the code around your LLM calls without a key, without paying, and with the failures you never see on a good day.**

[Русская версия](README.ru.md)

fakellm is a small local server that speaks the Anthropic Messages and OpenAI Chat Completions formats. You write rules: "when the user says this, answer that, call this tool, return 429, or break the stream after three words".

```json
{ "rules": [
  { "name": "first try fails", "match": { "text": "refund" }, "times": 1, "error": { "status": 429, "retryAfter": 0 } },
  { "name": "refund", "match": { "text": "refund" }, "toolCall": { "name": "find_order", "input": { "id": "A-17" } } },
  { "name": "after the tool", "match": { "toolResult": true }, "reply": "Your refund for order A-17 is on its way." }
] }
```

An agent built on the official Anthropic Python SDK asks for a refund, then for something no rule covers:

```console
$ npx github:cacawaca/fakellm rules.json
fakellm is listening on http://127.0.0.1:8787
429 /v1/messages "I want a refund" -> first try fails
200 /v1/messages "I want a refund" -> refund
200 /v1/messages (tool result) -> after the tool
400 /v1/messages "Where is my parcel?" -> fakellm: no rule matches this request (model "claude-test", last user text: "Where is my parcel?"). Rules tried: "first try fails" (used up), "refund", "after the tool".
```

The SDK retried the 429 by itself. The uncovered request got an error, not an invented answer, so a hole in your rules cannot pass as a green test.

## Use it

```bash
npx github:cacawaca/fakellm --example > rules.json
npx github:cacawaca/fakellm rules.json --port 0     # 0 = any free port, printed on the first line
```

Set the SDK's base URL to `http://127.0.0.1:8787` (Anthropic) or `http://127.0.0.1:8787/v1` (OpenAI). Any string works as the key. Options: `--port`, `--check` (only validate the rules), `--json`, `--quiet`.

Inside a Node.js test:

```js
import { createServer } from 'fakellm';

const llm = createServer({ rules: [{ match: 'hello', reply: 'Hi!' }] });
const baseURL = await llm.listen();              // a free port on 127.0.0.1
// ... run your code against baseURL ...
llm.assertRequests({ text: 'hello', count: 1 }); // throws if it was not called exactly once
await llm.close();
```

## Rules

The first rule that matches answers. All conditions inside `match` must hold; `"match": "hello"` is short for `{ "text": "hello" }`, and `"*"` matches everything.

| In `match` | Compared with |
| :- | :- |
| `text` | the last user turn, substring, case ignored |
| `regex`, `flags` | the last user turn |
| `toolResult` | tool results in the last turn: a substring, or `true` for any |
| `model`, `api`, `system` | model name (`claude-*` works), `anthropic` / `openai`, system prompt |

| In the rule | What it does |
| :- | :- |
| `reply` | text; an object is sent as JSON text |
| `toolCall`, `toolCalls` | `{ "name", "input" }`, one or several; can go with `reply` |
| `error` | `429`, or `{ "status", "type", "code", "message", "retryAfter" }` |
| `times` | use the rule only this many times, then fall through to the next |
| `delayMs`, `chunkDelayMs` | wait before answering, or before every stream piece |
| `cutAfter`, `cutWith` | stop after this many pieces: `"disconnect"` (default) or an `"error"` event |
| `stopReason`, `usage` | `"max_tokens"`, `{ "input": 900, "output": 20 }`; otherwise worked out for you |

A mistyped key stops the server with the place of the mistake.

## Check what your app sent

`GET /__requests` returns every request with its body (keys in headers are never logged). Add `count`, `min` or `max` to turn it into an assertion for `curl -f`: HTTP 200 if it holds, 409 if not. Filters: `text`, `model`, `rule`, `api`, `status`. `DELETE /__requests` clears the log and the `times` counters.

```console
$ curl -s "http://127.0.0.1:8787/__requests?text=refund&count=1"
{"ok":false,"message":"expected exactly 1 request(s) with text=\"refund\", got 2","total":4,"requests":[...]}
```

## Limits

- Text and tool calls only. No OpenAI Responses API, thinking blocks, images in answers, batches, embeddings, or `n` > 1.
- Only basic request checks (required fields, roles, parameters removed in Anthropic API version 2026-10-21). A request accepted here can still be refused by the real API.
- `usage` is an estimate (~ UTF-8 bytes / 4) unless you set it.
- OpenAI has no status 529; fakellm sends it if you ask, with the "overloaded" error body OpenAI uses for 503.
- Formats were checked on 2026-12-22 against the Anthropic [streaming](https://platform.claude.com/docs/en/build-with-claude/streaming.md) and [errors](https://platform.claude.com/docs/en/api/errors.md) pages (API version 2026-10-21) and [OpenAI's OpenAPI file](https://github.com/openai/openai-openapi) 2.3.0. It was tried with the Anthropic Python SDK 2.3.0; the OpenAI side was checked against the schema, not with an SDK.

## Related

[CopilotKit/aimock](https://github.com/CopilotKit/aimock) is larger and well established: many providers, MCP, record and replay. Take it if you need those. fakellm is for one JSON file, two endpoints and code you can read in ten minutes.

<!-- family -->
## More tools

Small, no dependencies, one job each.

| | |
| :- | :- |
| **Saving tokens** | [bigreads](https://github.com/cacawaca/bigreads) · [cachebreak](https://github.com/cacawaca/cachebreak) · [codeskim](https://github.com/cacawaca/codeskim) · [ctxbill](https://github.com/cacawaca/ctxbill) · [jsonslim](https://github.com/cacawaca/jsonslim) · [schemabrief](https://github.com/cacawaca/schemabrief) · [abbench](https://github.com/cacawaca/abbench) |
| **Design** | [a11ypeek](https://github.com/cacawaca/a11ypeek) · [contrastfix](https://github.com/cacawaca/contrastfix) · [darkgap](https://github.com/cacawaca/darkgap) · [design-direction](https://github.com/cacawaca/design-direction) · [huekit](https://github.com/cacawaca/huekit) · [offgrid](https://github.com/cacawaca/offgrid) · [sloplook](https://github.com/cacawaca/sloplook) · [spriteproof](https://github.com/cacawaca/spriteproof) |
| **Safety** | [hiddenink](https://github.com/cacawaca/hiddenink) · [redactpipe](https://github.com/cacawaca/redactpipe) · [skillguard](https://github.com/cacawaca/skillguard) · [staylane](https://github.com/cacawaca/staylane) |
| **Code and agents** | [shiftbook](https://github.com/cacawaca/shiftbook) · [agentsync](https://github.com/cacawaca/agentsync) · [diffdesk](https://github.com/cacawaca/diffdesk) · [envgap](https://github.com/cacawaca/envgap) · [ghostimport](https://github.com/cacawaca/ghostimport) · [handoff](https://github.com/cacawaca/handoff) · [lazyscan](https://github.com/cacawaca/lazyscan) · [realapi](https://github.com/cacawaca/realapi) · [truexit](https://github.com/cacawaca/truexit) · [winwise](https://github.com/cacawaca/winwise) |
| **Building AI apps** | [anytoken](https://github.com/cacawaca/anytoken) · [jsonmend](https://github.com/cacawaca/jsonmend) · [mcpcheck](https://github.com/cacawaca/mcpcheck) · [mdchunk](https://github.com/cacawaca/mdchunk) · [minieval](https://github.com/cacawaca/minieval) · [sturdyfetch](https://github.com/cacawaca/sturdyfetch) |
| **Text and data** | [csvpeek](https://github.com/cacawaca/csvpeek) · [deslop](https://github.com/cacawaca/deslop) · [i18ngap](https://github.com/cacawaca/i18ngap) · [keepaccents](https://github.com/cacawaca/keepaccents) · [readmeproof](https://github.com/cacawaca/readmeproof) · [texttraps](https://github.com/cacawaca/texttraps) · [srtcheck](https://github.com/cacawaca/srtcheck) |
<!-- /family -->

## License

MIT
