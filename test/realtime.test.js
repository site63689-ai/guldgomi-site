'use strict';
// Центральная база содержимого сайта и мгновенная рассылка изменений.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { makeConfig } = require('../src/config');
const { openDb } = require('../src/db');
const { makeService } = require('../src/service');
const { makeContentStore, cleanContent } = require('../src/content-store');
const { makeHub, orderHash } = require('../src/live-hub');
const { injectServerState } = require('../src/site');

const base = () => ({
  settings: { siteName: { ru: 'Лавка' }, phone: '+995 1', tgToken: '1:SECRET', tgChatId: '42', adminCard: 'GE29TB7000000012345678', apiKey: 'k', showPayCash: false },
  products: [{ id: 1, price: 30, name: { ru: 'Сумка' }, desc: { ru: 'Удобная' }, images: ['https://img/1.jpg', 'javascript:alert(1)'], inStock: true, hack: 'x' }, { id: 2, price: 10, name: { ru: 'Чай' } }],
  story: { title: { ru: 'T' }, subtitle: { ru: 'S' }, bgs: [] },
  reviews: [{ id: 5, author: 'Ника', rating: 5, text: 'Супер', approved: true }],
  admins: [{ pin: '7777' }], securityLogs: [{ details: 'LOG' }], chatSessions: [{ id: 'x' }]
});

function setup() {
  const db = openDb(':memory:');
  const events = [];
  const store = makeContentStore(db, { onChange: e => events.push(e) });
  return { db, store, events };
}

test('белый список: секреты, админы, журнал и чаты не попадают в общую базу; опасные ссылки отбрасываются', () => {
  const c = cleanContent(base());
  const json = JSON.stringify(c);
  for (const bad of ['SECRET', 'tgChatId', 'GE29TB', 'apiKey', '7777', 'LOG', 'chatSessions', 'javascript:', 'hack']) assert.ok(!json.includes(bad), bad);
  assert.deepEqual(c.products[0].images, ['https://img/1.jpg']);
  assert.equal(c.settings.showPayCash, false);
});

test('первичное заполнение и таблица цен заказа синхронизируются с каталогом', () => {
  const t = setup();
  assert.equal(t.store.version(), 0);
  assert.ok(t.store.seed(base(), 'seed:embedded'));
  assert.equal(t.store.version(), 1);
  assert.deepEqual(t.db.prepare('SELECT id, price_tetri FROM products WHERE active = 1 ORDER BY id').all().map(r => [r.id, r.price_tetri]), [[1, 3000], [2, 1000]]);
  // облако заменяет только «демо»-заполнение и никогда — изменения админов
  assert.ok(t.store.seed({ ...base(), products: [{ id: 7, price: 5, name: { ru: 'Свеча' } }] }, 'seed:cloud'));
  assert.ok(!t.store.seed(base(), 'seed:embedded'), 'демо не заменяет облачный каталог');
  t.store.applyOps({ products: { upsert: [{ id: 7, price: 6, name: { ru: 'Свеча' } }] } }, 'admin');
  assert.ok(!t.store.seed(base(), 'seed:cloud'), 'после правок админа заполнение не повторяется');
  assert.deepEqual(t.db.prepare('SELECT id, price_tetri FROM products WHERE active = 1').all().map(r => [r.id, r.price_tetri]), [[7, 600]]);
});

test('операции админа применяются к текущему содержимому: правки разных товаров не затирают друг друга', () => {
  const t = setup();
  t.store.seed(base(), 'seed:embedded');
  // админ А меняет цену товара 1, админ Б (с устаревшей копией) — наличие товара 2
  const a = t.store.applyOps({ products: { upsert: [{ id: 1, price: 35, name: { ru: 'Сумка' } }] } }, 'admin', 'Анна');
  const b = t.store.applyOps({ products: { upsert: [{ id: 2, price: 10, name: { ru: 'Чай' }, inStock: false }] } }, 'staff', 'Иван');
  assert.deepEqual(a.changed, ['products']);
  assert.equal(b.v, a.v + 1);
  const p = t.store.get().content.products;
  assert.equal(p.find(x => x.id === 1).price, 35);
  assert.equal(p.find(x => x.id === 2).inStock, false);
  assert.equal(t.db.prepare('SELECT in_stock FROM products WHERE id = 2').get().in_stock, 0, 'наличие сразу учитывается при заказе');
  // одновременное создание товара с одинаковым номером: второй получает новый номер
  t.store.applyOps({ products: { create: [{ id: 3, price: 1, name: { ru: 'A' } }] } }, 'admin');
  const dup = t.store.applyOps({ products: { create: [{ id: 3, price: 2, name: { ru: 'B' } }] } }, 'admin');
  assert.deepEqual(dup.idMap, { products: { 3: 4 } });
  // удаление
  t.store.applyOps({ products: { delete: [3] } }, 'admin');
  assert.deepEqual(t.store.get().content.products.map(x => x.id), [1, 2, 4]);
  // настройки: только белый список
  t.store.applyOps({ settings: { set: { phone: '+995 555', tgToken: 'SECRET' } }, story: { set: { title: { ru: 'Новый' }, evil: 1 } } }, 'admin');
  const s = t.store.get();
  assert.equal(s.content.settings.phone, '+995 555');
  assert.ok(!JSON.stringify(s).includes('SECRET'));
  assert.equal(s.content.story.title.ru, 'Новый');
  // события об изменениях: номер версии и разделы
  assert.deepEqual(t.events.slice(-1)[0], { version: s.v, sections: ['settings', 'story'] });
});

test('права: сотрудник меняет только товары и отзывы; пустые и неверные операции отклоняются', () => {
  const t = setup();
  t.store.seed(base(), 'seed:embedded');
  assert.throws(() => t.store.applyOps({ settings: { set: { phone: '1' } } }, 'staff'), e => e.status === 403);
  assert.throws(() => t.store.applyOps({}, 'admin'), e => e.code === 'no_changes');
  assert.throws(() => t.store.applyOps({ products: { upsert: [{ id: -1, price: 5 }] } }, 'admin'), e => e.code === 'bad_products');
  const v = t.store.version();
  const same = t.store.applyOps({ products: { upsert: [t.store.get().content.products[0]] } }, 'admin');
  assert.equal(same.v, v, 'без реальных изменений версия не растёт');
});

test('отзыв покупателя сразу в общей базе, неодобренный; спам ограничен', () => {
  const t = setup();
  t.store.seed(base(), 'seed:embedded');
  const r = t.store.addReview({ author: 'Гиорги', rating: 4, text: 'Хорошо', verified: true });
  const saved = t.store.get().content.reviews.find(x => x.id === r.id);
  assert.equal(saved.approved, false);
  assert.equal(saved.verified, true);
  assert.throws(() => t.store.addReview({ author: '', rating: 9, text: '' }), e => e.code === 'bad_review');
  for (let i = 0; i < 320; i++) t.store.addReview({ author: 'S', rating: 1, text: 'spam ' + i });
  assert.ok(t.store.get().content.reviews.filter(x => !x.approved).length <= 300);
  assert.ok(t.store.get().content.reviews.some(x => x.id === 5 && x.approved), 'одобренные отзывы не вытесняются спамом');
});

test('рассылка: все подключённые вкладки получают событие; в канале нет данных заказа', () => {
  const hub = makeHub({ getVersion: () => 7, heartbeatMs: 100000 });
  const mk = ip => { const chunks = []; const handlers = {}; const req = { ip, on: (e, f) => { handlers[e] = f; } }; const res = { status() { return this; }, set() { return this; }, write: c => chunks.push(c), on() {} }; return { req, res, chunks, handlers }; };
  const a = mk('1.1.1.1'), b = mk('2.2.2.2');
  hub.handler(a.req, a.res); hub.handler(b.req, b.res);
  assert.match(a.chunks.join(''), /event: hello\ndata: \{"v":7\}/);
  hub.stateChanged({ version: 8, sections: ['products'] });
  hub.orderChanged('ORD-123456');
  for (const c of [a, b]) {
    const s = c.chunks.join('');
    assert.match(s, /event: state\ndata: \{"v":8,"sections":\["products"\]\}/);
    assert.ok(s.includes(orderHash('ORD-123456')) && !s.includes('ORD-123456'), 'номер заказа не передаётся открытым текстом');
  }
  a.handlers.close();
  assert.equal(hub.stats.connected, 1);
  // лимит вкладок с одного адреса
  const lim = makeHub({ maxPerIp: 1, heartbeatMs: 100000 });
  const x = mk('9.9.9.9'), y = mk('9.9.9.9');
  let code = 0; y.res.status = c => { code = c; return y.res; }; y.res.json = () => {};
  lim.handler(x.req, x.res); lim.handler(y.req, y.res);
  assert.equal(code, 503);
  hub.close(); lim.close();
});

test('каждое изменение заказа сообщается вкладкам (создание, этап, оплата)', async () => {
  const db = openDb(':memory:');
  const store = makeContentStore(db);
  store.seed(base(), 'seed:embedded');
  const seen = [];
  const service = makeService({ db, cfg: makeConfig({}), payments: { enabledNames: () => [], get: () => null }, telegram: { newOrder() {} }, onOrderEvent: (id, kind) => seen.push(kind) });
  const { orderId } = await service.createOrder({ customer: { name: 'A', phone: '+995 555 11 22 33', address: 'Тбилиси, ул. 1' }, items: [{ id: 1, qty: 1 }], method: 'courier' });
  service.admin.setStage(orderId, 'packing');
  service.admin.markPaid(orderId);
  assert.deepEqual(seen, ['created', 'stage', 'paid']);
});

test('страница отдаётся с актуальным содержимым из базы (без «вспышки» старых цен)', () => {
  const html = '<head></head><script id="embeddedStateScript">const EMBEDDED_DEFAULT_STATE = {};</script>';
  const out = injectServerState(html, { v: 3, content: { products: [{ id: 1, name: { ru: '</script><b>' } }] } });
  assert.match(out, /<script id="serverStateScript">window\.__SERVER_STATE__ = \{"v":3,/);
  assert.ok(!out.includes('</script><b>'), 'текст из базы не может закрыть тег script');
  assert.ok(out.indexOf('serverStateScript') < out.indexOf('embeddedStateScript'));
});

function loadApp() {
  const fake = () => { const routes = []; const ex = () => { const a = { routes, set() {}, disable() {}, use() {} }; for (const m of ['get', 'post']) a[m] = (p, ...h) => routes.push({ method: m.toUpperCase(), path: p, handlers: h }); return a; }; ex.json = () => (q, r, n) => n(); ex.raw = () => (q, r, n) => n(); return ex; };
  const orig = Module._load;
  Module._load = function (req, ...r) { return req === 'express' ? fake() : orig.call(this, req, ...r); };
  try { delete require.cache[require.resolve('../src/app')]; return require('../src/app'); } finally { Module._load = orig; }
}
function run(handlers, req) {
  return new Promise((resolve, reject) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); }, set() { return this; }, sendStatus(c) { resolve({ code: c }); } };
    let i = 0;
    const next = err => { if (err) return reject(err); const h = handlers[i++]; if (!h) return resolve({ code: 'no-response' }); try { const r = h(req, res, next); if (r && r.catch) r.catch(reject); } catch (e) { reject(e); } };
    next();
  });
}

test('маршруты: чтение содержимого публично, запись — только ADMIN_TOKEN (всё) или STAFF_TOKEN (товары и отзывы)', async () => {
  const { createApp } = loadApp();
  const t = setup();
  t.store.seed(base(), 'seed:embedded');
  const ADMIN = 'a-very-long-admin-token-123', STAFF = 'staff-token-long-enough-1';
  const service = { publicMethods: () => ({ online: [], offline: [] }), buyerMatch: () => null, notifyReview() {} };
  const app = createApp({ cfg: { allowedOrigins: [], adminToken: ADMIN, staffToken: STAFF }, service, content: t.store, hub: makeHub({ heartbeatMs: 100000 }) });
  const get = (m, p) => app.routes.find(r => r.method === m && r.path === p);
  const H = tok => ({ headers: tok ? { authorization: 'Bearer ' + tok } : {}, ip: '3.3.3.3' });

  const st = await run(get('GET', '/api/v1/state').handlers, { ...H(), query: { sections: 'products' } });
  assert.deepEqual(Object.keys(st.body.content), ['products']);
  assert.equal((await run(get('GET', '/api/v1/state/version').handlers, H())).body.v, 1);

  const ops = { products: { upsert: [{ id: 1, price: 99, name: { ru: 'Сумка' } }] } };
  assert.equal((await run(get('POST', '/api/v1/admin/state/ops').handlers, { ...H(), body: { ops } })).code, 401);
  assert.equal((await run(get('POST', '/api/v1/admin/state/ops').handlers, { ...H(STAFF), body: { ops } })).code, 401);
  assert.equal((await run(get('POST', '/api/v1/admin/state/ops').handlers, { ...H(ADMIN), body: { ops } })).body.content.products[0].price, 99);
  assert.equal((await run(get('POST', '/api/v1/staff/state/ops').handlers, { ...H(STAFF), body: { ops: { products: { upsert: [{ id: 1, price: 98, name: { ru: 'Сумка' } }] } } } })).body.v, 3);
  await assert.rejects(() => run(get('POST', '/api/v1/staff/state/ops').handlers, { ...H(STAFF), body: { ops: { settings: { set: { phone: '1' } } } } }), e => e.status === 403);

  const rv = await run(get('POST', '/api/v1/state/reviews').handlers, { ...H(), body: { author: 'A', rating: 5, text: 'ok' } });
  assert.equal(rv.code, 201);
  assert.ok(get('GET', '/api/v1/events'));
});
