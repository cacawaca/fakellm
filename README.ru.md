# fakellm

![fakellm: поддельный сервер ИИ для тестов](docs/cover.svg)

**Проверяйте код вокруг вызовов LLM без ключа, без оплаты и с теми сбоями, которые в обычный день не поймать.**

[English version](README.md)

fakellm - небольшой локальный сервер, который отвечает в форматах Anthropic Messages и OpenAI Chat Completions. Вы пишете правила: «если пользователь сказал это, ответь так, вызови инструмент, верни 429 или оборви поток на третьем слове».

```json
{ "rules": [
  { "name": "first try fails", "match": { "text": "refund" }, "times": 1, "error": { "status": 429, "retryAfter": 0 } },
  { "name": "refund", "match": { "text": "refund" }, "toolCall": { "name": "find_order", "input": { "id": "A-17" } } },
  { "name": "after the tool", "match": { "toolResult": true }, "reply": "Your refund for order A-17 is on its way." }
] }
```

Агент на официальном Python SDK от Anthropic просит вернуть деньги, а потом спрашивает то, для чего правила нет:

```console
$ npx github:cacawaca/fakellm rules.json
fakellm is listening on http://127.0.0.1:8787
429 /v1/messages "I want a refund" -> first try fails
200 /v1/messages "I want a refund" -> refund
200 /v1/messages (tool result) -> after the tool
400 /v1/messages "Where is my parcel?" -> fakellm: no rule matches this request (model "claude-test", last user text: "Where is my parcel?"). Rules tried: "first try fails" (used up), "refund", "after the tool".
```

После 429 SDK сам повторил запрос. На вопрос без правила пришла ошибка, а не выдуманный ответ, поэтому дыра в правилах не превратится в зелёный тест.

## Запуск

```bash
npx github:cacawaca/fakellm --example > rules.json
npx github:cacawaca/fakellm rules.json --port 0     # 0 = любой свободный порт, адрес в первой строке
```

Укажите в SDK базовый адрес `http://127.0.0.1:8787` (Anthropic) или `http://127.0.0.1:8787/v1` (OpenAI). Ключом может быть любая строка. Параметры: `--port`, `--check` (только проверить правила), `--json`, `--quiet`.

В тесте на Node.js:

```js
import { createServer } from 'fakellm';

const llm = createServer({ rules: [{ match: 'hello', reply: 'Hi!' }] });
const baseURL = await llm.listen();              // свободный порт на 127.0.0.1
// ... ваш код работает с baseURL ...
llm.assertRequests({ text: 'hello', count: 1 }); // бросит ошибку, если вызов был не один
await llm.close();
```

## Правила

Отвечает первое подошедшее правило. Внутри `match` должны выполниться все условия. `"match": "hello"` - короткая запись для `{ "text": "hello" }`, а `"*"` подходит к любому запросу.

| В `match` | С чем сравнивается |
| :- | :- |
| `text` | последняя реплика пользователя, подстрока без учёта регистра |
| `regex`, `flags` | последняя реплика пользователя |
| `toolResult` | результаты инструментов в последней реплике: подстрока или `true` для любых |
| `model`, `api`, `system` | имя модели (можно `claude-*`), `anthropic` / `openai`, системный промпт |

| В правиле | Что делает |
| :- | :- |
| `reply` | текст; объект уйдёт как JSON-строка |
| `toolCall`, `toolCalls` | `{ "name", "input" }`, один или несколько; можно вместе с `reply` |
| `error` | `429` или `{ "status", "type", "code", "message", "retryAfter" }` |
| `times` | сработать столько раз, дальше очередь следующих правил |
| `delayMs`, `chunkDelayMs` | пауза перед ответом или перед каждым куском потока |
| `cutAfter`, `cutWith` | остановиться после стольких кусков: `"disconnect"` (по умолчанию) или событие `"error"` |
| `stopReason`, `usage` | `"max_tokens"`, `{ "input": 900, "output": 20 }`; иначе подставятся сами |

Если в ключе опечатка, сервер не запустится и покажет, где она.

## Что отправило приложение

`GET /__requests` возвращает все запросы вместе с телом (ключи из заголовков не записываются). С `count`, `min` или `max` это уже проверка для `curl -f`: HTTP 200, если условие выполнено, и 409, если нет. Фильтры: `text`, `model`, `rule`, `api`, `status`. `DELETE /__requests` очищает журнал и счётчики `times`.

```console
$ curl -s "http://127.0.0.1:8787/__requests?text=refund&count=1"
{"ok":false,"message":"expected exactly 1 request(s) with text=\"refund\", got 2","total":4,"requests":[...]}
```

## Ограничения

- Только текст и вызовы инструментов. Нет OpenAI Responses API, блоков thinking, картинок в ответах, батчей, эмбеддингов и `n` > 1.
- Запрос проверяется поверхностно: обязательные поля, роли и параметры, убранные в версии API Anthropic 2026-10-21. То, что приняли здесь, настоящий API может отклонить.
- `usage` - оценка (~ байты UTF-8 / 4), если не задать значения самому.
- Статуса 529 у OpenAI нет. Если попросить, fakellm его вернёт с тем телом, которое OpenAI присылает при 503.
- Форматы сверены 22.12.2026 со страницами Anthropic про [streaming](https://platform.claude.com/docs/en/build-with-claude/streaming.md) и [ошибки](https://platform.claude.com/docs/en/api/errors.md) (версия API 2026-10-21) и с [OpenAPI-файлом OpenAI](https://github.com/openai/openai-openapi) 2.3.0. Проверено с Python SDK от Anthropic 2.3.0; часть OpenAI сверена со схемой, но не с SDK.

## Похожее

[CopilotKit/aimock](https://github.com/CopilotKit/aimock) крупнее и давно развивается: много провайдеров, MCP, запись и воспроизведение. Если это нужно, берите его. fakellm - это один JSON-файл, два адреса и код, который можно прочитать за десять минут.

## Лицензия

<!-- family -->
## Другие инструменты

Маленькие, без зависимостей, каждый делает одно дело.

| | |
| :- | :- |
| **Экономия токенов** | [bigreads](https://github.com/cacawaca/bigreads) · [cachebreak](https://github.com/cacawaca/cachebreak) · [codeskim](https://github.com/cacawaca/codeskim) · [ctxbill](https://github.com/cacawaca/ctxbill) · [jsonslim](https://github.com/cacawaca/jsonslim) · [schemabrief](https://github.com/cacawaca/schemabrief) · [abbench](https://github.com/cacawaca/abbench) |
| **Дизайн** | [a11ypeek](https://github.com/cacawaca/a11ypeek) · [contrastfix](https://github.com/cacawaca/contrastfix) · [darkgap](https://github.com/cacawaca/darkgap) · [design-direction](https://github.com/cacawaca/design-direction) · [huekit](https://github.com/cacawaca/huekit) · [offgrid](https://github.com/cacawaca/offgrid) · [sloplook](https://github.com/cacawaca/sloplook) · [spriteproof](https://github.com/cacawaca/spriteproof) |
| **Безопасность** | [hiddenink](https://github.com/cacawaca/hiddenink) · [redactpipe](https://github.com/cacawaca/redactpipe) · [skillguard](https://github.com/cacawaca/skillguard) · [staylane](https://github.com/cacawaca/staylane) |
| **Код и агенты** | [shiftbook](https://github.com/cacawaca/shiftbook) · [agentsync](https://github.com/cacawaca/agentsync) · [diffdesk](https://github.com/cacawaca/diffdesk) · [envgap](https://github.com/cacawaca/envgap) · [ghostimport](https://github.com/cacawaca/ghostimport) · [handoff](https://github.com/cacawaca/handoff) · [lazyscan](https://github.com/cacawaca/lazyscan) · [realapi](https://github.com/cacawaca/realapi) · [truexit](https://github.com/cacawaca/truexit) · [winwise](https://github.com/cacawaca/winwise) |
| **Разработка ИИ-приложений** | [anytoken](https://github.com/cacawaca/anytoken) · [jsonmend](https://github.com/cacawaca/jsonmend) · [mcpcheck](https://github.com/cacawaca/mcpcheck) · [mdchunk](https://github.com/cacawaca/mdchunk) · [minieval](https://github.com/cacawaca/minieval) · [sturdyfetch](https://github.com/cacawaca/sturdyfetch) |
| **Тексты и данные** | [csvpeek](https://github.com/cacawaca/csvpeek) · [deslop](https://github.com/cacawaca/deslop) · [i18ngap](https://github.com/cacawaca/i18ngap) · [keepaccents](https://github.com/cacawaca/keepaccents) · [readmeproof](https://github.com/cacawaca/readmeproof) · [texttraps](https://github.com/cacawaca/texttraps) · [srtcheck](https://github.com/cacawaca/srtcheck) |
<!-- /family -->

MIT
