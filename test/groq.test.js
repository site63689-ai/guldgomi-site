'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeGroqClient } = require('../src/groq-client');
const { makeAssistant } = require('../src/assistant');

const ok = text => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }) });
const http = (status, error = {}) => ({ ok: false, status, json: async () => ({ error }) });
const REQ = { model: 'big', system: [{ type: 'text', text: 'ПРАВИЛА' }, { type: 'text', text: 'БАЗА' }], messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }] };
const fast = extra => ({ apiKey: 'KEY', backoffMs: 1, ...extra });

test('Groq: формат запроса соответствует документации OpenAI-совместимого API', async () => {
  let seen;
  const c = makeGroqClient(fast({ fetchImpl: async (url, init) => { seen = { url, init }; return ok('Привет!'); } }));
  const out = await c.messages.create({ ...REQ, max_tokens: 500 });
  assert.deepEqual(out, { content: [{ type: 'text', text: 'Привет!' }] });
  assert.equal(seen.url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(seen.init.headers.Authorization, 'Bearer KEY');
  assert.ok(!seen.url.includes('KEY'), 'ключ не должен попадать в URL');
  const b = JSON.parse(seen.init.body);
  assert.equal(b.model, 'big');
  assert.equal(b.max_tokens, 500);
  assert.deepEqual(b.messages.map(m => m.role), ['system', 'user', 'assistant', 'user']);
  assert.equal(b.messages[0].content, 'ПРАВИЛА\n\nБАЗА');
});

test('Groq: лимит 429 на основной модели — отвечает запасная модель Groq', async () => {
  const models = [];
  const c = makeGroqClient(fast({ fallbackModels: ['small'], fetchImpl: async (u, init) => { const m = JSON.parse(init.body).model; models.push(m); return m === 'big' ? http(429, { message: 'rate limit' }) : ok('Ответ'); } }));
  assert.equal((await c.messages.create(REQ)).content[0].text, 'Ответ');
  assert.deepEqual(models, ['big', 'small']);
});

test('Groq: перегрузка 503, пустой ответ и снятая модель переключают на запасную', async () => {
  for (const first of [http(503, { message: 'over capacity' }), ok(''), http(400, { message: 'gone', code: 'model_decommissioned' }), http(404, { message: 'nf' })]) {
    let n = 0;
    const c = makeGroqClient(fast({ fallbackModels: ['small'], fetchImpl: async () => (n++ === 0 ? first : ok('Ответ')) }));
    assert.equal((await c.messages.create(REQ)).content[0].text, 'Ответ');
    assert.equal(n, 2);
  }
});

test('Groq: неверный ключ (401) и неверный запрос (400) не повторяются, ошибка несёт status', async () => {
  for (const [st, err] of [[401, { message: 'Invalid API Key' }], [400, { message: 'bad request' }], [403, { message: 'blocked' }]]) {
    let n = 0;
    const c = makeGroqClient(fast({ fallbackModels: ['small'], fetchImpl: async () => { n++; return http(st, err); } }));
    await assert.rejects(() => c.messages.create(REQ), e => e.status === st);
    assert.equal(n, 1);
  }
});

test('Groq: таймаут каждой попытки превращается в ошибку 504 и не висит', async () => {
  const hang = (u, { signal }) => new Promise((_, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('x'), { name: 'TimeoutError' }))));
  const c = makeGroqClient(fast({ fetchImpl: hang, timeoutMs: 40, totalTimeoutMs: 5000, fallbackModels: ['small'] }));
  const t0 = Date.now();
  await assert.rejects(() => c.messages.create(REQ), e => e.status === 504 && /timeout/.test(e.message));
  assert.ok(Date.now() - t0 < 1500);
});

test('Groq: общий бюджет времени не даёт попыткам тянуться дольше предела', async () => {
  let calls = 0;
  const hang = (u, { signal }) => new Promise((_, rej) => { calls++; signal.addEventListener('abort', () => rej(Object.assign(new Error('x'), { name: 'TimeoutError' }))); });
  const c = makeGroqClient(fast({ fetchImpl: hang, timeoutMs: 1000, totalTimeoutMs: 1600, maxAttempts: 4, fallbackModels: ['m2', 'm3', 'm4'] }));
  const t0 = Date.now();
  await assert.rejects(() => c.messages.create(REQ), e => e.status === 504);
  assert.ok(Date.now() - t0 < 3000);
  assert.ok(calls >= 1 && calls <= 3);
});

test('Groq: сетевой сбой и не-JSON ответ дают ошибки с status (504 и 502)', async () => {
  const net = makeGroqClient(fast({ fetchImpl: async () => { throw new Error('ECONNRESET'); } }));
  await assert.rejects(() => net.messages.create(REQ), e => e.status === 504 && /network/.test(e.message));
  const bad = makeGroqClient(fast({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error('x'); } }) }));
  await assert.rejects(() => bad.messages.create(REQ), e => e.status === 502);
});

test('Groq: перегруженная модель на минуту уходит в конец очереди', async () => {
  const seq = []; let t = 1000;
  const c = makeGroqClient(fast({ now: () => t, fallbackModels: ['small'], fetchImpl: async (u, init) => { const m = JSON.parse(init.body).model; seq.push(m); return m === 'big' ? http(429, {}) : ok('ок'); } }));
  await c.messages.create(REQ);                 // big → small
  await c.messages.create(REQ);                 // сразу small
  t += 61000; await c.messages.create(REQ);     // после паузы снова big, потом small
  assert.deepEqual(seq, ['big', 'small', 'small', 'big', 'small']);
});

test('Ассистент на Groq: полный путь — ответ модели доходит до покупателя, ключ не попадает в ответ', async () => {
  const c = makeGroqClient(fast({ fetchImpl: async () => ok('Доставка по Тбилиси 1–2 часа.') }));
  const a = makeAssistant({ client: c, model: 'llama-3.3-70b-versatile', knowledge: '# KB\n- Телефон: +995\n' });
  const out = await a.reply({ text: 'Сколько ждать доставку?' }, '5.5.5.5');
  assert.deepEqual(out, { reply: 'Доставка по Тбилиси 1–2 часа.', handoff: false });
  assert.equal(JSON.stringify(out).includes('KEY'), false);
});

test('Ассистент на Groq: при отказе Groq вопросы про доставку идут по справке, прочие — «много обращений»', async () => {
  const c = makeGroqClient(fast({ fetchImpl: async () => http(429, { message: 'limit' }) }));
  const a = makeAssistant({ client: c, model: 'm', knowledge: require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'knowledge', 'knowledge_base.md'), 'utf8') });
  const r = await a.reply({ text: 'Сколько стоит доставка?', lang: 'ru' }, 'z1');
  assert.equal(r.offline, true);
  await assert.rejects(() => a.reply({ text: 'расскажи про пчёл подробно' }, 'z2'), e => e.status === 429 && e.code === 'assistant_busy');
  assert.equal(a.stats.lastErrorStatus, 429);
});

// ---------- модели сняты с поддержки (реальный случай: Groq выключил llama-3.3-70b и llama-3.1-8b 16.08.2026) ----------
const gone = m => http(404, { message: `The model \`${m}\` does not exist or you do not have access to it.`, code: 'model_not_found' });
const modelsList = ids => ({ ok: true, status: 200, json: async () => ({ data: ids.map(id => ({ id, active: true })) }) });

test('Groq: обе модели из настроек сняты → сервер сам берёт рабочую из списка Groq и запоминает её', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/models')) return modelsList(['whisper-large-v3', 'openai/gpt-oss-safeguard-20b', 'llama-3.1-8b-instant', 'openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'meta-llama/llama-prompt-guard-2-22m']);
    const m = JSON.parse(init.body).model; calls.push(m);
    return /^llama/.test(m) ? gone(m) : ok('Ответ');
  };
  const c = makeGroqClient(fast({ fetchImpl, fallbackModels: ['llama-3.1-8b-instant'] }));
  const out = await c.messages.create({ ...REQ, model: 'llama-3.3-70b-versatile' });
  assert.equal(out.content[0].text, 'Ответ');
  assert.deepEqual(calls, ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'openai/gpt-oss-120b'], 'не-чат модели (whisper, guard) не выбираются');
  assert.deepEqual(c.activeModels(), ['openai/gpt-oss-120b']);
  calls.length = 0;
  await c.messages.create({ ...REQ, model: 'llama-3.3-70b-versatile' }); // выбранная модель запоминается и идёт первой
  assert.equal(calls[0], 'openai/gpt-oss-120b');
});

test('Groq: если список моделей недоступен или пуст — вернётся исходная ошибка 404 с понятным кодом', async () => {
  const c = makeGroqClient(fast({ fetchImpl: async url => (url.endsWith('/models') ? http(500) : gone('x')) }));
  await assert.rejects(() => c.messages.create(REQ), e => e.status === 404);
});

test('Groq: модели с размышлением (gpt-oss) получают низкую глубину размышления и запас токенов, обычные — нет', async () => {
  const bodies = [];
  const c = makeGroqClient(fast({ fetchImpl: async (u, init) => { bodies.push(JSON.parse(init.body)); return ok('ок'); } }));
  await c.messages.create({ ...REQ, model: 'openai/gpt-oss-120b', max_tokens: 700 });
  await c.messages.create({ ...REQ, model: 'llama-x', max_tokens: 700 });
  assert.equal(bodies[0].reasoning_effort, 'low');
  assert.ok(bodies[0].max_tokens >= 1500);
  assert.equal('reasoning_effort' in bodies[1], false);
  assert.equal(bodies[1].max_tokens, 700);
});

test('Groq: ответ без текста (вся длина ушла на размышления) считается сбоем и уходит на запасную модель', async () => {
  let n = 0;
  const c = makeGroqClient(fast({ fallbackModels: ['small'], fetchImpl: async () => (n++ === 0 ? { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '', reasoning: 'думаю…' }, finish_reason: 'length' }] }) } : ok('Ответ')) }));
  assert.equal((await c.messages.create(REQ)).content[0].text, 'Ответ');
});
