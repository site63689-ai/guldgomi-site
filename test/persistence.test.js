'use strict';
// Надёжное сохранение: закрытые настройки в базе (админы с хэшами PIN, Telegram, IBAN), атомарная и проверенная запись,
// сброс кэшей сразу после сохранения, вход по PIN через сервер.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { openDb } = require('../src/db');
const { upsertProducts } = require('../src/seed');
const { makePrivateStore } = require('../src/private-store');
const { makeContentStore } = require('../src/content-store');

const ADMINS = [
  { id: 1, name: 'Главный', email: 'Boss@shop.ge', pin: '7777', role: 'super', canManageAdmins: true },
  { id: 2, name: 'Иван', email: 'ivan@shop.ge', pin: '4321', role: 'junior', canEditProducts: true }
];
const tmpDb = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gg-')), 'shop.db');

test('перенос администраторов: PIN-коды хранятся только хэшами, наружу не отдаются', () => {
  const file = tmpDb();
  const db = openDb(file);
  const ps = makePrivateStore(db);
  assert.equal(ps.isEmpty(), true);
  const v = ps.migrate({ admins: ADMINS, settings: { tgToken: '1:ABC', tgChatId: '42', tgAlerts: true, adminCard: 'GE29NB0000000101904917', apiKey: 'k', hack: 'x' } });
  assert.equal(v.admins.length, 2);
  assert.ok(v.admins.every(a => a.hasPin && !('pin' in a) && !('pinHash' in a) && !('pinSalt' in a)));
  assert.equal(v.admins[0].email, 'boss@shop.ge');
  assert.equal(v.admins[0].pinDefault, true, 'стандартный PIN помечается');
  const raw = db.prepare("SELECT doc FROM private_settings WHERE id = 'main'").get().doc;
  assert.ok(!raw.includes('"7777"') && !raw.includes('"4321"'), 'в базе нет PIN-кодов в открытом виде');
  assert.ok(!raw.includes('hack'));
  assert.throws(() => ps.migrate({ admins: ADMINS }), e => e.code === 'already_initialized', 'повторный перенос не перезапишет данные');
  db.close();
  // долговечность: после «перезапуска» (новое подключение к тому же файлу) всё на месте
  const again = makePrivateStore(openDb(file));
  assert.deepEqual(again.view().settings, { tgToken: '1:ABC', tgChatId: '42', tgAlerts: true, adminCard: 'GE29NB0000000101904917', apiKey: 'k' });
  assert.equal(again.verifyLogin('4321').name, 'Иван');
  assert.equal(again.verifyLogin('BOSS@shop.ge').role, 'super', 'вход по email — как было');
  assert.equal(again.verifyLogin('0000'), null);
  assert.deepEqual(again.telegram(), { token: '1:ABC', chatId: '42', alerts: true });
});

test('изменения администраторов: смена PIN, добавление, удаление и защита от ошибок', () => {
  const ps = makePrivateStore(openDb(':memory:'));
  assert.throws(() => ps.applyOps({ admins: { upsert: [ADMINS[0]] } }), e => e.code === 'not_initialized');
  ps.migrate({ admins: ADMINS });
  let v = ps.applyOps({ admins: { upsert: [{ ...ADMINS[0], pin: '' }, { id: 3, name: 'Анна', email: 'anna@shop.ge', role: 'senior', pin: '5555' }] } });
  assert.equal(v.admins.length, 3);
  assert.equal(ps.verifyLogin('7777').id, 1, 'пустой PIN при правке — PIN не меняется');
  v = ps.applyOps({ admins: { upsert: [{ ...ADMINS[0], pin: '9090' }] } });
  assert.equal(ps.verifyLogin('7777'), null);
  assert.equal(ps.verifyLogin('9090').id, 1);
  assert.equal(v.admins[0].pinDefault, false);
  assert.throws(() => ps.applyOps({ admins: { upsert: [{ id: 4, name: 'X', role: 'junior', pin: '5555' }] } }), e => e.code === 'pin_taken');
  assert.throws(() => ps.applyOps({ admins: { upsert: [{ id: 5, name: 'Y', role: 'junior' }] } }), e => e.code === 'pin_required');
  assert.throws(() => ps.applyOps({ admins: { upsert: [{ id: 6, name: 'Z', role: 'junior', pin: '12' }] } }), e => e.code === 'bad_pin');
  assert.throws(() => ps.applyOps({ admins: { delete: [1] } }), e => e.code === 'last_super', 'нельзя удалить последнего главного');
  assert.throws(() => ps.applyOps({ admins: { upsert: [{ id: 7, name: 'Q', email: 'ivan@shop.ge', role: 'junior', pin: '6666' }] } }), e => e.code === 'email_taken');
  v = ps.applyOps({ admins: { delete: [2] }, settings: { set: { tgAlerts: true, tgToken: '2:XYZ', evil: 1 } } });
  assert.deepEqual(v.admins.map(a => a.id), [1, 3]);
  assert.equal(v.settings.tgToken, '2:XYZ');
  assert.ok(!('evil' in v.settings));
  const before = ps.version();
  ps.applyOps({});
  assert.equal(ps.version(), before, 'без изменений — без записи');
});

test('каталог: цены заказов и витрина записываются одной транзакцией; запись подтверждается чтением с диска', () => {
  const file = tmpDb();
  const db = openDb(file);
  assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 2, 'максимальная надёжность записи (FULL)');
  const store = makeContentStore(db);
  store.seed({ products: [{ id: 1, price: 10, name: { ru: 'A' } }] }, 'seed:embedded');
  store.applyOps({ products: { upsert: [{ id: 1, price: 12, name: { ru: 'A' } }] } }, 'admin');
  db.close();
  const db2 = openDb(file);
  assert.equal(makeContentStore(db2).get().content.products[0].price, 12);
  assert.equal(db2.prepare('SELECT price_tetri FROM products WHERE id = 1').get().price_tetri, 1200, 'цены заказов совпадают с витриной');
  // upsertProducts внутри общей транзакции откатывается вместе с ней
  db2.exec('BEGIN');
  upsertProducts(db2, [{ id: 1, price: 99, name: { ru: 'A' } }]);
  db2.exec('ROLLBACK');
  assert.equal(db2.prepare('SELECT price_tetri FROM products WHERE id = 1').get().price_tetri, 1200);
});

function loadApp() {
  const fake = () => { const routes = []; const ex = () => { const a = { routes, set() {}, disable() {}, use() {} }; for (const m of ['get', 'post']) a[m] = (p, ...h) => routes.push({ method: m.toUpperCase(), path: p, handlers: h }); return a; }; ex.json = () => (q, r, n) => n(); ex.raw = () => (q, r, n) => n(); return ex; };
  const orig = Module._load;
  Module._load = function (req, ...r) { return req === 'express' ? fake() : orig.call(this, req, ...r); };
  try { delete require.cache[require.resolve('../src/app')]; return require('../src/app'); } finally { Module._load = orig; }
}
function run(handlers, req) {
  return new Promise((resolve, reject) => {
    const headers = {};
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b, headers }); }, send(b) { resolve({ code: this.code, body: b, headers }); }, set(k, v) { if (typeof k === 'object') Object.assign(headers, k); else headers[k] = v; return this; }, sendStatus(c) { resolve({ code: c }); } };
    let i = 0;
    const next = err => { if (err) return reject(err); const h = handlers[i++]; if (!h) return resolve({ code: 'no-response' }); try { const r = h(req, res, next); if (r && r.catch) r.catch(reject); } catch (e) { reject(e); } };
    next();
  });
}

test('маршруты: вход по PIN через сервер с защитой от подбора; закрытые настройки — только с ADMIN_TOKEN; кэш страницы сбрасывается сразу после сохранения', async () => {
  const { createApp } = loadApp();
  const db = openDb(':memory:');
  const ps = makePrivateStore(db);
  const content = makeContentStore(db);
  content.seed({ products: [{ id: 1, price: 10, name: { ru: 'Старое' } }] }, 'seed:embedded');
  const savedKinds = [];
  const TOKEN = 'a-very-long-admin-token-123';
  const html = '<head></head><script id="embeddedStateScript">const EMBEDDED_DEFAULT_STATE = {};</script>';
  const app = createApp({ cfg: { allowedOrigins: [], adminToken: TOKEN }, service: { publicMethods: () => ({ online: [], offline: [] }) }, siteHtml: html, content, privateStore: ps, onSaved: k => savedKinds.push(k) });
  const get = (m, p) => app.routes.find(r => r.method === m && r.path === p);
  const A = { authorization: 'Bearer ' + TOKEN };

  // администраторы ещё не перенесены → сайт проверяет PIN по-старому (в браузере)
  assert.equal((await run(get('POST', '/api/v1/admin/pin-login').handlers, { ip: '1.1.1.1', headers: {}, body: { login: '7777' } })).code, 404);
  assert.equal((await run(get('GET', '/api/v1/admin/private').handlers, { ip: '1.1.1.1', headers: {} })).code, 401);
  const mig = await run(get('POST', '/api/v1/admin/private/migrate').handlers, { ip: '1.1.1.1', headers: A, body: { admins: ADMINS } });
  assert.equal(mig.headers['X-Saved'], 'private');
  assert.equal((await run(get('POST', '/api/v1/admin/pin-login').handlers, { ip: '1.1.1.1', headers: {}, body: { login: '4321' } })).body.admin.name, 'Иван');
  // подбор PIN: после 5 ошибок с адреса — блокировка
  for (let i = 0; i < 5; i++) assert.equal((await run(get('POST', '/api/v1/admin/pin-login').handlers, { ip: '6.6.6.6', headers: {}, body: { login: '000' + i } })).code, 401);
  assert.equal((await run(get('POST', '/api/v1/admin/pin-login').handlers, { ip: '6.6.6.6', headers: {}, body: { login: '7777' } })).code, 429);

  // страница кэшируется до сохранения и пересобирается сразу после
  const page1 = await run(get('GET', '/').handlers, { ip: '1.1.1.1', headers: {} });
  assert.ok(page1.body.includes('Старое'));
  const r = await run(get('POST', '/api/v1/admin/state/ops').handlers, { ip: '1.1.1.1', headers: A, body: { ops: { products: { upsert: [{ id: 1, price: 11, name: { ru: 'Новое' } }] } } } });
  assert.equal(r.headers['X-Saved'], 'content');
  const page2 = await run(get('GET', '/').handlers, { ip: '1.1.1.1', headers: {} });
  assert.ok(page2.body.includes('Новое') && !page2.body.includes('Старое'), 'после сохранения сразу новая версия');
  assert.equal(page2.headers['Cache-Control'], 'no-store');
  assert.deepEqual(savedKinds, ['private', 'content']);
});
