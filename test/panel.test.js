'use strict';
// Режим «панель»: настоящий src/app.js по HTTP (через test/helpers/mini-express), настоящее шифрованное хранилище и горячая перезагрузка.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const Module = require('node:module');
const mini = require('./helpers/mini-express');

const { openDb } = require('../src/db');
const { makeSecretStore } = require('../src/secrets/store');
const { makePanelAuth } = require('../src/secrets/panel-auth');
const { makeRuntime } = require('../src/runtime');
const { makeService } = require('../src/service');
const { makeBog } = require('../src/payments/bog');
const { makeTbc } = require('../src/payments/tbc');
const { makeStripe } = require('../src/payments/stripe');
const { makePayments } = require('../src/payments');
const { makeTelegram } = require('../src/telegram');
const { createAssistantFromConfig, probeAssistantConfig } = require('../src/assistant');
const C = require('../src/secrets/crypto');

function loadApp() {
  const orig = Module._load;
  Module._load = function (req, ...r) { return req === 'express' ? mini : orig.call(this, req, ...r); };
  try { delete require.cache[require.resolve('../src/app')]; delete require.cache[require.resolve('../src/panel-routes')]; return require('../src/app'); } finally { Module._load = orig; }
}

const silent = { log() {}, warn() {}, error() {} };
const STRIPE = 'sk_test_' + 'a'.repeat(24);
const GOOD_PW = 'correct horse battery staple';

async function mockGroq() {
  const st = { mode: 'ok', calls: 0 };
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', d => (b += d)); req.on('end', () => {
      st.calls++;
      const send = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.method === 'GET') return send(200, { data: [{ id: 'openai/gpt-oss-120b', active: true }] });
      if (st.mode === 'badkey') return send(401, { error: { message: 'Invalid API Key' } });
      if (st.mode === 'down') return send(503, { error: { message: 'over capacity' } });
      send(200, { choices: [{ message: { content: 'Ответ ассистента' } }] });
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { st, url: `http://127.0.0.1:${server.address().port}/openai/v1`, close: () => server.close() };
}

async function start({ env = {}, now } = {}) {
  const groq = await mockGroq();
  const fullEnv = { PUBLIC_BASE_URL: 'https://shop.test', SITE_URL: 'https://shop.test', GROQ_BASE_URL: groq.url, ...env };
  const db = openDb(':memory:');
  const key = crypto.randomBytes(32);
  const store = makeSecretStore({ db, key });
  const auth = makePanelAuth({ store, now, log: silent });
  const runtime = makeRuntime({ env: fullEnv, mode: 'panel', store, factories: { makeBog, makeTbc, makeStripe, makePayments, makeTelegram, createAssistantFromConfig, probeAssistantConfig } });
  const panel = { store, auth, runtime, env: fullEnv };
  const service = makeService({ db, cfg: runtime.cfg, payments: runtime.payments, telegram: runtime.telegram });
  const app = loadApp().createApp({ cfg: runtime.cfg, service, getAssistant: runtime.getAssistant, panel });
  const server = app.listen(0);
  await new Promise(r => server.on('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { pw, body, ip = '1.1.1.1' } = {}) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...(pw !== undefined ? { Authorization: 'Bearer ' + pw } : {}) }, body: body ? JSON.stringify(body) : undefined });
    let data = null; try { data = await res.json(); } catch (e) { /* пусто */ }
    return { status: res.status, data };
  };
  const setup = async () => { const code = auth.ensureSetupCode(); return call('POST', '/api/v1/admin/setup', { body: { code, password: GOOD_PW } }); };
  return { groq, db, key, store, auth, runtime, call, setup, close: () => { server.close(); groq.close(); } };
}

test('панель: до настройки мастер-пароля защищённые разделы отвечают 409 setup_required, а /mode сообщает, что нужна настройка', async () => {
  const t = await start();
  try {
    assert.deepEqual((await t.call('GET', '/api/v1/admin/mode')).data, { mode: 'panel', setupRequired: true, locked: false });
    assert.equal((await t.call('GET', '/api/v1/admin/secrets', { pw: 'x'.repeat(20) })).status, 409);
    assert.equal((await t.call('GET', '/api/v1/admin/orders', { pw: 'x'.repeat(20) })).status, 409);
  } finally { t.close(); }
});

test('первичная настройка: нужен код из журнала, слабый пароль отклоняется, повторная настройка невозможна', async () => {
  const t = await start();
  try {
    const code = t.auth.ensureSetupCode();
    assert.match(code, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    assert.equal((await t.call('POST', '/api/v1/admin/setup', { body: { code: 'AAAAA-AAAAA', password: GOOD_PW } })).status, 403);
    const weak = await t.call('POST', '/api/v1/admin/setup', { body: { code, password: 'short' } });
    assert.equal(weak.status, 400); assert.equal(weak.data.error, 'weak_password');
    assert.equal(t.store.hasMaster(), false);
    assert.equal((await t.call('POST', '/api/v1/admin/setup', { body: { code, password: GOOD_PW } })).status, 200);
    assert.equal((await t.call('POST', '/api/v1/admin/setup', { body: { code, password: 'another long password 1' } })).status, 409);
    // мастер-пароль в базе — только хеш
    const row = t.db.prepare("SELECT value FROM secure_meta WHERE name = 'master_hash'").get().value;
    assert.match(row, /^scrypt\$/); assert.equal(row.includes(GOOD_PW), false);
  } finally { t.close(); }
});

test('мастер-пароль проверяется при КАЖДОМ запросе: нет сессий, нет «запомнить»', async () => {
  const t = await start();
  try {
    await t.setup();
    let n = 0; const orig = t.store.verifyMaster.bind(t.store);
    t.store.verifyMaster = pw => { n++; return orig(pw); };
    assert.equal((await t.call('GET', '/api/v1/admin/secrets')).status, 401, 'без заголовка');
    assert.equal((await t.call('GET', '/api/v1/admin/secrets', { pw: 'wrong password here' })).status, 401);
    assert.equal((await t.call('GET', '/api/v1/admin/secrets', { pw: GOOD_PW })).status, 200);
    assert.equal((await t.call('GET', '/api/v1/admin/secrets')).status, 401, 'после успешного входа следующий запрос без пароля отклоняется');
    assert.equal((await t.call('GET', '/api/v1/admin/payments', { pw: GOOD_PW })).status, 200);
    assert.equal((await t.call('PUT', '/api/v1/admin/secrets', { body: { changes: {} } })).status, 401);
    assert.equal(n, 3, 'каждый запрос с паролем проверен заново (3 запроса с паролем); запросы без пароля отклонены сразу');
    // разделы «заказы», «оплата», «каталог» тоже требуют пароль
    for (const [m, p] of [['GET', '/api/v1/admin/orders'], ['GET', '/api/v1/admin/payments'], ['POST', '/api/v1/admin/payments/stripe/check'], ['POST', '/api/v1/admin/products/sync'], ['POST', '/api/v1/admin/orders/ORD-1/stage'], ['GET', '/api/v1/admin/messages']]) {
      assert.equal((await t.call(m, p)).status, 401, `${m} ${p} без пароля`);
    }
  } finally { t.close(); }
});

test('подбор пароля: после 5 ошибок IP блокируется на 15 минут, даже верный пароль не принимается; другой IP не затронут', async () => {
  let clock = 1_000_000;
  const t = await start({ now: () => clock });
  try {
    await t.setup();
    for (let i = 0; i < 4; i++) assert.equal((await t.call('GET', '/api/v1/admin/secrets', { pw: 'wrong-' + i + '-password', ip: '6.6.6.6' })).status, 401);
    const fifth = await t.call('GET', '/api/v1/admin/secrets', { pw: 'wrong-4-password', ip: '6.6.6.6' });
    assert.equal(fifth.status, 429); assert.ok(fifth.data.retryAfterSec > 800);
    assert.equal((await t.call('GET', '/api/v1/admin/secrets', { pw: GOOD_PW, ip: '6.6.6.6' })).status, 429);
    assert.equal((await t.call('GET', '/api/v1/admin/secrets', { pw: GOOD_PW, ip: '7.7.7.7' })).status, 200);
    clock += 16 * 60 * 1000;
    assert.equal((await t.call('GET', '/api/v1/admin/secrets', { pw: GOOD_PW, ip: '6.6.6.6' })).status, 200);
  } finally { t.close(); }
});

test('сохранение ключей: шифруются в базе, наружу значения не возвращаются, ассистент включается без перезапуска', async () => {
  const t = await start();
  try {
    await t.setup();
    assert.equal(t.runtime.getAssistant(), null);
    assert.equal((await t.call('GET', '/api/v1/config')).data.assistant, false);
    const r = await t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: { GROQ_API_KEY: 'gsk_' + 'k'.repeat(30), TELEGRAM_CHAT_ID: '123456789' } } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.saved.sort(), ['GROQ_API_KEY', 'TELEGRAM_CHAT_ID']);
    assert.equal(JSON.stringify(r.data).includes('kkkkkkkk'), false, 'значение ключа не возвращается');
    assert.equal(r.data.summary.assistant, true);
    assert.equal((await t.call('GET', '/api/v1/config')).data.assistant, true);
    const chat = await t.call('POST', '/api/v1/assistant', { body: { text: 'расскажи про пчёл подробно' } });
    assert.equal(chat.data.reply, 'Ответ ассистента');
    // в базе — шифртекст
    const rows = t.db.prepare('SELECT name, value FROM secure_settings').all();
    assert.equal(rows.length, 2);
    for (const row of rows) { assert.match(row.value, /^v1:/); assert.equal(row.value.includes('kkkk'), false); assert.equal(row.value.includes('123456789'), false); }
    assert.equal(C.decrypt(t.key, rows.find(x => x.name === 'GROQ_API_KEY').value, 'GROQ_API_KEY'), 'gsk_' + 'k'.repeat(30));
    // список: только «задан / не задан»
    const v = (await t.call('GET', '/api/v1/admin/secrets', { pw: GOOD_PW })).data;
    const flat = v.groups.flatMap(g => g.fields);
    assert.equal(flat.find(f => f.name === 'GROQ_API_KEY').set, true);
    assert.equal(flat.find(f => f.name === 'STRIPE_SECRET_KEY').set, false);
    assert.equal(JSON.stringify(v).includes('k'.repeat(30)), false, 'значение ключа не возвращается');
  } finally { t.close(); }
});

test('ключ, который Groq не принял (401), не сохраняется и не ломает работающий ассистент', async () => {
  const t = await start();
  try {
    await t.setup();
    assert.equal((await t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: { GROQ_API_KEY: 'gsk_' + 'a'.repeat(30) } } })).status, 200);
    const before = t.runtime.getAssistant();
    t.groq.st.mode = 'badkey';
    const bad = await t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: { GROQ_API_KEY: 'gsk_' + 'b'.repeat(30) } } });
    assert.equal(bad.status, 422); assert.equal(bad.data.error, 'ai_key_rejected');
    assert.equal(t.runtime.getAssistant(), before, 'прежний ассистент остался');
    assert.equal(C.decrypt(t.key, t.db.prepare("SELECT value FROM secure_settings WHERE name = 'GROQ_API_KEY'").get().value, 'GROQ_API_KEY'), 'gsk_' + 'a'.repeat(30));
    // временный сбой Groq (503) ключ не отвергает: сохраняем с предупреждением
    t.groq.st.mode = 'down';
    const soft = await t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: { GROQ_API_KEY: 'gsk_' + 'c'.repeat(30) } } });
    assert.equal(soft.status, 200); assert.ok(soft.data.warnings.length >= 1);
  } finally { t.close(); }
});

test('смена ключа банка пересобирает платежи, но НЕ трогает ассистента (его состояние и кэш сохраняются)', async () => {
  const t = await start();
  try {
    await t.setup();
    await t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: { GROQ_API_KEY: 'gsk_' + 'a'.repeat(30) } } });
    const assistantBefore = t.runtime.getAssistant();
    await t.call('POST', '/api/v1/assistant', { body: { text: 'расскажи про пчёл подробно' } });
    assert.equal((await t.call('GET', '/api/v1/config')).data.online.includes('stripe'), false);
    const r = await t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: { STRIPE_SECRET_KEY: STRIPE } } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.reloaded, { payments: true, telegram: false, assistant: false });
    assert.equal(t.runtime.getAssistant(), assistantBefore, 'тот же объект ассистента');
    assert.equal(assistantBefore.stats.answered, 1, 'счётчики не сброшены');
    assert.equal((await t.call('GET', '/api/v1/config')).data.online.includes('stripe'), true, 'банк появился без перезапуска');
    assert.equal((await t.call('GET', '/api/v1/admin/payments', { pw: GOOD_PW })).data.gateways.find(g => g.name === 'stripe').ready, true);
    // удаление ключа (null) отключает банк
    const del = await t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: { STRIPE_SECRET_KEY: null } } });
    assert.equal(del.status, 200);
    assert.equal((await t.call('GET', '/api/v1/config')).data.online.includes('stripe'), false);
    assert.equal(t.runtime.getAssistant(), assistantBefore);
  } finally { t.close(); }
});

test('неверный формат отклоняется целиком (ничего не сохраняется), пустое поле = «не менять»', async () => {
  const t = await start();
  try {
    await t.setup();
    const bad = await t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: { GROQ_API_KEY: 'gsk_' + 'a'.repeat(30), STRIPE_SECRET_KEY: 'pk_live_' + 'x'.repeat(24) } } });
    assert.equal(bad.status, 400); assert.equal(bad.data.field, 'STRIPE_SECRET_KEY');
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM secure_settings').get().n, 0);
    assert.equal((await t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: { NOPE: 'x' } } })).status, 400);
    assert.equal((await t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: { TBC_API_KEY: '' } } })).data.saved.length, 0);
    assert.equal((await t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: [] } })).status, 400);
  } finally { t.close(); }
});

test('смена мастер-пароля: старый перестаёт работать, слабый новый отклоняется', async () => {
  const t = await start();
  try {
    await t.setup();
    assert.equal((await t.call('POST', '/api/v1/admin/password', { pw: GOOD_PW, body: { newPassword: 'short' } })).status, 400);
    assert.equal((await t.call('POST', '/api/v1/admin/password', { pw: 'wrong password!!', body: { newPassword: 'brand new long password' } })).status, 401);
    assert.equal((await t.call('POST', '/api/v1/admin/password', { pw: GOOD_PW, body: { newPassword: 'brand new long password' } })).status, 200);
    assert.equal((await t.call('GET', '/api/v1/admin/secrets', { pw: GOOD_PW })).status, 401);
    assert.equal((await t.call('GET', '/api/v1/admin/secrets', { pw: 'brand new long password' })).status, 200);
  } finally { t.close(); }
});

test('в режиме панели ключи из переменных окружения игнорируются, а «импорт» переносит их в зашифрованное хранилище', async () => {
  const t = await start({ env: { GROQ_API_KEY: 'gsk_' + 'e'.repeat(30), STRIPE_SECRET_KEY: STRIPE, ADMIN_TOKEN: 'env-admin-token-1234567890', TELEGRAM_BOT_TOKEN: 'bad-token' } });
  try {
    assert.equal(t.runtime.getAssistant(), null, 'GROQ_API_KEY из Variables не используется');
    assert.equal(t.runtime.cfg.stripe.enabled, false);
    assert.equal(t.runtime.cfg.adminToken, '');
    await t.setup();
    assert.equal((await t.call('GET', '/api/v1/admin/orders', { pw: 'env-admin-token-1234567890' })).status, 401, 'ADMIN_TOKEN из Variables не даёт доступа');
    const r = await t.call('POST', '/api/v1/admin/secrets/import-env', { pw: GOOD_PW });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.imported.sort(), ['GROQ_API_KEY', 'STRIPE_SECRET_KEY']);
    assert.deepEqual(r.data.skipped, ['TELEGRAM_BOT_TOKEN'], 'ключ неверного формата пропущен');
    assert.ok(t.runtime.getAssistant());
    assert.equal(t.runtime.cfg.stripe.enabled, true);
  } finally { t.close(); }
});

test('шифрование: подмена шифртекста и перенос значения между записями обнаруживаются; чужой ключ блокирует хранилище, не стирая данные', async () => {
  const t = await start();
  try {
    await t.setup();
    await t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: { TBC_API_KEY: 'tbc-api-key-1234', TBC_CLIENT_ID: 'client-id-1234' } } });
    const a = t.db.prepare("SELECT value FROM secure_settings WHERE name = 'TBC_API_KEY'").get().value;
    assert.throws(() => C.decrypt(t.key, a, 'TBC_CLIENT_ID'), 'значение нельзя выдать за другую запись');
    const tampered = a.slice(0, -4) + (a.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    assert.throws(() => C.decrypt(t.key, tampered, 'TBC_API_KEY'));
    assert.notEqual(C.encrypt(t.key, 'same', 'n'), C.encrypt(t.key, 'same', 'n'), 'IV уникален');
    const other = makeSecretStore({ db: t.db, key: crypto.randomBytes(32) });
    assert.equal(other.locked, true);
    assert.deepEqual(other.all(), {});
    assert.throws(() => other.setMany({ TBC_API_KEY: 'overwrite-attempt' }), e => e.code === 'secrets_locked');
    assert.equal(C.decrypt(t.key, t.db.prepare("SELECT value FROM secure_settings WHERE name = 'TBC_API_KEY'").get().value, 'TBC_API_KEY'), 'tbc-api-key-1234', 'данные не тронуты');
  } finally { t.close(); }
});

test('сброс доступа RESET_MASTER_PASSWORD срабатывает один раз на каждое значение, ключи сохраняются', async () => {
  const t = await start();
  try {
    await t.setup();
    await t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: { TBC_API_KEY: 'tbc-api-key-1234' } } });
    assert.equal(t.auth.applyResetToken('reset-1'), true);
    assert.equal(t.store.hasMaster(), false);
    assert.equal(t.store.names().length, 1, 'ключи на месте');
    assert.equal((await t.call('GET', '/api/v1/admin/secrets', { pw: GOOD_PW })).status, 409);
    await t.setup();
    assert.equal(t.auth.applyResetToken('reset-1'), false, 'тот же токен при перезапуске ничего не сбрасывает');
    assert.equal(t.store.hasMaster(), true);
    assert.equal(t.auth.applyResetToken('reset-2'), true);
  } finally { t.close(); }
});

test('ассистент продолжает отвечать на обращения во время и после перезагрузки настроек (в т.ч. при сбое Groq)', async () => {
  const t = await start();
  try {
    await t.setup();
    await t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: { GROQ_API_KEY: 'gsk_' + 'a'.repeat(30) } } });
    const ask = () => t.call('POST', '/api/v1/assistant', { body: { text: 'Сколько стоит доставка?', lang: 'ru' }, ip: '9.9.9.' + Math.floor(Math.random() * 200) });
    const results = await Promise.all([ask(), t.call('PUT', '/api/v1/admin/secrets', { pw: GOOD_PW, body: { changes: { TBC_API_KEY: 'tbc-api-key-1234', TBC_CLIENT_ID: 'id-1234', TBC_CLIENT_SECRET: 'secret-1234' } } }), ask(), ask()]);
    assert.ok(results.filter((_, i) => i !== 1).every(r => r.status === 200 && typeof r.data.reply === 'string'));
    t.groq.st.mode = 'down';
    const offline = await t.call('POST', '/api/v1/assistant', { body: { text: 'Как оплатить заказ картой?', lang: 'ru' }, ip: '8.8.8.8' });
    assert.equal(offline.status, 200, 'при сбое Groq вопрос про оплату всё равно получает ответ по справке');
    assert.equal(offline.data.offline, true);
  } finally { t.close(); }
});

test('проверка Telegram: без пароля 401, пока Telegram не настроен — 409 telegram_not_configured, токен наружу не отдаётся', async () => {
  const t = await start();
  try {
    await t.setup();
    assert.equal((await t.call('POST', '/api/v1/admin/telegram/test')).status, 401);
    const r = await t.call('POST', '/api/v1/admin/telegram/test', { pw: GOOD_PW });
    assert.equal(r.status, 409);
    assert.equal(r.data.error, 'telegram_not_configured');
    assert.equal((await t.call('POST', '/api/v1/admin/telegram/test', { pw: 'wrong password here' })).status, 401);
  } finally { t.close(); }
});

test('режим env: маршруты панели не существуют, прежняя защита по ADMIN_TOKEN работает', async () => {
  const groq = await mockGroq();
  const env = { PUBLIC_BASE_URL: 'https://shop.test', SITE_URL: 'https://shop.test', ADMIN_TOKEN: 'env-admin-token-1234567890', GROQ_API_KEY: 'gsk_' + 'z'.repeat(30), GROQ_BASE_URL: groq.url };
  const db = openDb(':memory:');
  const runtime = makeRuntime({ env, mode: 'env', factories: { makeBog, makeTbc, makeStripe, makePayments, makeTelegram, createAssistantFromConfig, probeAssistantConfig } });
  const service = makeService({ db, cfg: runtime.cfg, payments: runtime.payments, telegram: runtime.telegram });
  const server = loadApp().createApp({ cfg: runtime.cfg, service, getAssistant: runtime.getAssistant }).listen(0);
  await new Promise(r => server.on('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const p of ['/api/v1/admin/mode', '/api/v1/admin/secrets', '/api/v1/admin/setup']) assert.equal((await fetch(base + p)).status, 404, p);
    assert.equal((await fetch(base + '/api/v1/admin/orders')).status, 401);
    assert.equal((await fetch(base + '/api/v1/admin/orders', { headers: { Authorization: 'Bearer env-admin-token-1234567890' } })).status, 200);
    assert.equal(runtime.getAssistant() !== null, true, 'ассистент работает от GROQ_API_KEY из переменных');
    const r = await fetch(base + '/api/v1/assistant', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'расскажи про пчёл подробно' }) });
    assert.equal((await r.json()).reply, 'Ответ ассистента');
  } finally { server.close(); groq.close(); }
});

test('выбор режима: CONFIG_MODE важнее файла, по умолчанию env, ошибки не включают panel случайно', () => {
  const { readMode } = require('../src/mode');
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mode-')), 'm.json');
  assert.equal(readMode({}, f), 'env', 'нет файла');
  fs.writeFileSync(f, '{"mode":"panel"}'); assert.equal(readMode({}, f), 'panel');
  assert.equal(readMode({ CONFIG_MODE: 'env' }, f), 'env');
  fs.writeFileSync(f, '{"mode":"env"}'); assert.equal(readMode({ CONFIG_MODE: 'PANEL' }, f), 'panel');
  fs.writeFileSync(f, 'not json'); assert.equal(readMode({}, f), 'env');
  assert.throws(() => readMode({ CONFIG_MODE: 'yes' }, f));
});

test('файл ключа шифрования создаётся с правами 0600 и повторно читается; SECRETS_KEY короче 32 символов отклоняется', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'key-'));
  const file = path.join(dir, 'secrets.key');
  const a = C.loadEncryptionKey({ keyFile: file });
  assert.equal(a.source, 'file'); assert.equal(a.key.length, 32);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(C.loadEncryptionKey({ keyFile: file }).key, a.key);
  assert.throws(() => C.loadEncryptionKey({ secretsKey: 'short' }));
  const e1 = C.loadEncryptionKey({ secretsKey: 'x'.repeat(40) }), e2 = C.loadEncryptionKey({ secretsKey: 'x'.repeat(40) });
  assert.deepEqual(e1.key, e2.key); assert.equal(e1.source, 'env');
});
