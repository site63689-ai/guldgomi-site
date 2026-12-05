'use strict';
// Доработки V2: наличие товаров, отмена заказа покупателем, ручной возврат, отметка «клиент уведомлён»,
// проверка телефона, антиспам заказов, доступ сотрудников, живая база знаний и модерация ИИ-помощника.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { makeConfig } = require('../src/config');
const { openDb } = require('../src/db');
const { upsertProducts } = require('../src/seed');
const { makeService, isValidPhone } = require('../src/service');
const { makeAssistant, moderate } = require('../src/assistant');
const { makeLiveKnowledge, readSupabaseFromHtml } = require('../src/live-knowledge');
const { buildKnowledge } = require('../src/knowledge');

const STATIC = fs.readFileSync(path.join(__dirname, '..', 'knowledge', 'static_public.md'), 'utf8');
const KB = fs.readFileSync(path.join(__dirname, '..', 'knowledge', 'knowledge_base.md'), 'utf8');
const PHONE = '+995 555 11 22 33';

function setup({ live = null } = {}) {
  const cfg = makeConfig({});
  const db = openDb(':memory:');
  upsertProducts(db, [{ id: 1, price: 30, name: { ru: 'Сумка', ka: 'ჩ', en: 'Bag' } }, { id: 2, price: 10, inStock: false, name: { ru: 'Чай', ka: 'ჩ', en: 'Tea' } }, { id: 3, price: 5, name: { ru: 'Свеча', ka: 'ს', en: 'Candle' } }]);
  const sent = [];
  const rec = n => (...a) => { sent.push([n, a[0] && a[0].id, a[1]]); };
  const telegram = { enabled: true, newOrder: rec('new'), paid: rec('paid'), failed: rec('failed'), refunded: rec('refunded'), mismatch: rec('mismatch'), review: rec('review'), chat: rec('chat'), refundNeeded: rec('refundNeeded'), cancelled: rec('cancelled'), refundConfirmed: rec('refundConfirmed') };
  const payments = { enabledNames: () => [], get: () => null };
  const service = makeService({ db, cfg, payments, telegram, live });
  return { db, service, sent };
}
const order = (over = {}) => ({ customer: { name: 'Ника', phone: PHONE, address: 'Тбилиси, Руставели 1' }, items: [{ id: 1, qty: 1 }], method: 'courier', lang: 'ru', ...over });

// ---------- наличие ----------
test('товар «нет в наличии» нельзя заказать; каталог сервера отдаёт inStock', async () => {
  const t = setup();
  assert.deepEqual(t.service.listProducts().map(p => [p.id, p.inStock]), [[1, true], [2, false], [3, true]]);
  await assert.rejects(() => t.service.createOrder(order({ items: [{ id: 2, qty: 1 }] })), e => e.status === 409 && e.code === 'out_of_stock');
  const ok = await t.service.createOrder(order());
  assert.equal(ok.status, 'new');
});

test('наличие по живым данным админки важнее каталога сервера', async () => {
  const live = { getState: async () => ({ products: [{ id: 1, inStock: false }, { id: 3, inStock: true }] }) };
  const t = setup({ live });
  await assert.rejects(() => t.service.createOrder(order({ items: [{ id: 1, qty: 1 }] })), e => e.code === 'out_of_stock');
  assert.equal((await t.service.createOrder(order({ items: [{ id: 3, qty: 1 }] }))).status, 'new');
  // облако недоступно — заказ всё равно принимается по каталогу сервера
  const t2 = setup({ live: { getState: async () => { throw new Error('offline'); } } });
  assert.equal((await t2.service.createOrder(order())).status, 'new');
});

test('syncProducts сохраняет статус наличия', () => {
  const t = setup();
  t.service.admin.syncProducts([{ id: 1, price: 30, inStock: false, name: { ru: 'Сумка' } }, { id: 2, price: 10, name: { ru: 'Чай' } }]);
  assert.deepEqual(t.service.listProducts().map(p => [p.id, p.inStock]), [[1, false], [2, true]]);
});

// ---------- телефон ----------
test('проверка телефона: буквы и слишком короткие номера отклоняются', async () => {
  for (const ok of ['+995 555 12-34-56', '555123456', '(032) 222-33-44', '+995555123456']) assert.ok(isValidPhone(ok), ok);
  for (const bad of ['abc', '12345', '555-12', '+995 555 ABC 456', '5551234567890123', '++995555123456', '995+555123456', '']) assert.ok(!isValidPhone(bad), bad);
  const t = setup();
  await assert.rejects(() => t.service.createOrder(order({ customer: { name: 'A', phone: '55512abc', address: 'Тбилиси, ул. 1' } })), e => e.code === 'bad_phone');
});

// ---------- отмена заказа покупателем ----------
test('покупатель отменяет неоплаченный заказ до доставки → «Отменён», без возврата', async () => {
  const t = setup();
  const { orderId } = await t.service.createOrder(order());
  assert.equal(t.service.publicOrderStatus(orderId, PHONE).canCancel, true);
  t.service.admin.setStage(orderId, 'packing');
  assert.equal(t.service.publicOrderStatus(orderId, PHONE).canCancel, true, 'на этапе «Собирается» отменить можно');
  const pub = t.service.customerCancel(orderId, PHONE);
  assert.equal(pub.display, 'cancelled');
  assert.equal(pub.canCancel, false);
  assert.ok(pub.cancelledAt);
  assert.ok(t.sent.some(s => s[0] === 'cancelled' && s[1] === orderId));
  assert.ok(!t.sent.some(s => s[0] === 'refundNeeded'));
});

test('после «Передан в доставку» и «Доставлен» отмена покупателем недоступна', async () => {
  const t = setup();
  const { orderId } = await t.service.createOrder(order());
  t.service.admin.setStage(orderId, 'shipped');
  assert.equal(t.service.publicOrderStatus(orderId, PHONE).canCancel, false);
  assert.throws(() => t.service.customerCancel(orderId, PHONE), e => e.status === 409 && e.code === 'not_cancellable');
  t.service.admin.setStage(orderId, 'delivered');
  assert.throws(() => t.service.customerCancel(orderId, PHONE), e => e.code === 'not_cancellable');
  // чужой телефон — заказ «не найден»
  assert.throws(() => t.service.customerCancel(orderId, '+995 599 00 00 00'), e => e.status === 404);
});

test('оплаченный заказ: отмена покупателем → «ожидает возврата средств», Telegram, админ подтверждает возврат', async () => {
  const t = setup();
  const { orderId } = await t.service.createOrder(order());
  t.service.admin.markPaid(orderId); // оплата наличными получена заранее
  assert.equal(t.service.publicOrderStatus(orderId, PHONE).display, 'paid');
  const pub = t.service.customerCancel(orderId, PHONE);
  assert.equal(pub.display, 'cancelled_refund_pending');
  assert.ok(t.sent.some(s => s[0] === 'refundNeeded' && s[1] === orderId && s[2] === 'customer'));
  const adminView = t.service.admin.orders().find(o => o.id === orderId);
  assert.equal(adminView.refundNeeded, true);
  assert.equal(adminView.cancelledBy, 'customer');
  const done = t.service.admin.confirmRefund(orderId);
  assert.equal(done.display, 'cancelled_refunded');
  assert.equal(done.refundNeeded, false);
  assert.ok(done.refundConfirmedAt);
  const after = t.service.publicOrderStatus(orderId, PHONE);
  assert.equal(after.display, 'cancelled_refunded');
  assert.ok(after.refundConfirmedAt);
  assert.ok(after.history.some(h => h.key === 'cancelled_refunded'));
});

test('админ вручную отменяет любой оплаченный заказ (даже отправленный) и отмечает возврат', async () => {
  const t = setup();
  const { orderId } = await t.service.createOrder(order());
  t.service.admin.markPaid(orderId);
  t.service.admin.setStage(orderId, 'shipped');
  const c = t.service.admin.setStage(orderId, 'cancelled');
  assert.equal(c.display, 'cancelled_refund_pending');
  assert.ok(t.sent.some(s => s[0] === 'refundNeeded' && s[2] === 'admin'));
  assert.equal(t.service.admin.confirmRefund(orderId).display, 'cancelled_refunded');
  // неоплаченный отменённый — возврат не нужен
  const r2 = await t.service.createOrder(order());
  t.service.admin.setStage(r2.orderId, 'cancelled');
  assert.throws(() => t.service.admin.confirmRefund(r2.orderId), e => e.code === 'refund_not_needed');
});

test('отменённый заказ вернули в работу — ожидание возврата снимается', async () => {
  const t = setup();
  const { orderId } = await t.service.createOrder(order());
  t.service.admin.markPaid(orderId);
  t.service.admin.setStage(orderId, 'cancelled');
  const back = t.service.admin.setStage(orderId, 'packing');
  assert.equal(back.display, 'packing');
  assert.equal(back.refundNeeded, false);
  assert.equal(back.cancelledAt, null);
});

// ---------- уведомление клиента ----------
test('отметка «клиент уведомлён» сохраняется со временем (админ и сотрудник)', async () => {
  const t = setup();
  const { orderId } = await t.service.createOrder(order());
  const a = t.service.admin.notified(orderId, 'Анна');
  assert.ok(a.notifiedAt);
  assert.equal(a.notifiedBy, 'Анна');
  // покупатель не видит служебную отметку в истории
  assert.ok(!t.service.publicOrderStatus(orderId, PHONE).history.some(h => h.key === 'notified'));
  const list = t.service.staff.orders();
  const row = list.find(o => o.id === orderId);
  assert.ok(row && row.notifiedAt && row.totalTetri === 3000);
  assert.equal(row.address, undefined, 'сотруднику не нужен адрес');
  const s = t.service.staff.notified(orderId, 'Иван');
  assert.equal(s.notifiedBy, 'Иван');
});

// ---------- маршруты ----------
function fakeExpress() {
  const routes = [];
  const mk = () => { const a = { routes, set() {}, disable() {}, use() {} }; for (const m of ['get', 'post']) a[m] = (p, ...h) => routes.push({ method: m.toUpperCase(), path: p, handlers: h }); return a; };
  const ex = () => mk();
  ex.json = () => (req, res, next) => next();
  ex.raw = () => (req, res, next) => next();
  return ex;
}
function loadApp() {
  const orig = Module._load;
  Module._load = function (req, ...r) { return req === 'express' ? fakeExpress() : orig.call(this, req, ...r); };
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
const ADMIN = 'a-very-long-admin-token-123', STAFF = 'staff-token-long-enough-1';

test('маршруты: /admin/session, возврат, уведомление — только с ADMIN_TOKEN; сотрудник — только STAFF_TOKEN и только уведомления', async () => {
  const { createApp } = loadApp();
  const log = [];
  const service = {
    publicMethods: () => ({ online: [], offline: [] }), listProducts: () => [], approvedReviews: () => [],
    customerCancel: (id, phone) => { log.push(['cancel', id, phone]); return { orderId: id, display: 'cancelled' }; },
    createOrder: async () => ({ orderId: 'ORD-1', status: 'new' }),
    admin: { confirmRefund: id => { log.push(['refund', id]); return { id }; }, notified: (id, by) => { log.push(['notified', id, by]); return { id }; } },
    staff: { orders: () => [{ id: 'ORD-1' }], notified: (id, by) => { log.push(['staffNotified', id, by]); return { id }; } }
  };
  const app = createApp({ cfg: { allowedOrigins: [], adminToken: ADMIN, staffToken: STAFF, orderGuard: { minIntervalSec: 30, maxPer10Min: 3 } }, service });
  const get = (m, p) => app.routes.find(r => r.method === m && r.path === p);
  const H = t => ({ headers: { authorization: 'Bearer ' + t }, ip: '9.9.9.9' });

  for (const [m, p] of [['GET', '/api/v1/admin/session'], ['POST', '/api/v1/admin/orders/:id/refund-confirm'], ['POST', '/api/v1/admin/orders/:id/notified']]) {
    assert.equal((await run(get(m, p).handlers, { headers: {}, ip: '9.9.9.1', params: { id: 'ORD-1' }, body: {} })).code, 401, p);
    assert.equal((await run(get(m, p).handlers, { ...H(STAFF), params: { id: 'ORD-1' }, body: {} })).code, 401, 'STAFF_TOKEN не открывает ' + p);
  }
  assert.deepEqual((await run(get('GET', '/api/v1/admin/session').handlers, H(ADMIN))).body, { ok: true, mode: 'env' });
  await run(get('POST', '/api/v1/admin/orders/:id/refund-confirm').handlers, { ...H(ADMIN), params: { id: 'ORD-7' }, body: {} });
  await run(get('POST', '/api/v1/admin/orders/:id/notified').handlers, { ...H(ADMIN), params: { id: 'ORD-7' }, body: { by: 'Анна' } });

  assert.equal((await run(get('GET', '/api/v1/staff/orders').handlers, { headers: {}, ip: '9.9.9.2' })).code, 401);
  assert.deepEqual((await run(get('GET', '/api/v1/staff/orders').handlers, H(STAFF))).body, [{ id: 'ORD-1' }]);
  await run(get('POST', '/api/v1/staff/orders/:id/notified').handlers, { ...H(STAFF), params: { id: 'ORD-8' }, body: { by: 'Иван' } });
  assert.equal((await run(get('GET', '/api/v1/staff/orders').handlers, H(ADMIN))).code, 401, 'ADMIN_TOKEN не нужен сотрудникам');

  await run(get('POST', '/api/v1/orders/cancel').handlers, { ip: '5.5.5.5', body: { orderId: 'ORD-9', phone: PHONE } });
  assert.deepEqual(log, [['refund', 'ORD-7'], ['notified', 'ORD-7', 'Анна'], ['staffNotified', 'ORD-8', 'Иван'], ['cancel', 'ORD-9', PHONE]]);

  // без STAFF_TOKEN раздел сотрудников выключен
  const app2 = loadApp().createApp({ cfg: { allowedOrigins: [], adminToken: ADMIN }, service });
  assert.equal((await run(app2.routes.find(r => r.path === '/api/v1/staff/orders').handlers, H(STAFF))).code, 404);
});

test('антиспам заказов: повтор с того же IP слишком быстро → 429; ошибки ввода не считаются', async () => {
  const { createApp } = loadApp();
  let fail = true;
  const service = { publicMethods: () => ({ online: [], offline: [] }), createOrder: async () => { if (fail) { const { HttpError } = require('../src/util'); throw new HttpError(400, 'bad_phone'); } return { orderId: 'ORD-1', status: 'new' }; } };
  const app = createApp({ cfg: { allowedOrigins: [], orderGuard: { minIntervalSec: 30, maxPer10Min: 3 } }, service });
  const route = app.routes.find(r => r.method === 'POST' && r.path === '/api/v1/orders');
  await assert.rejects(() => run(route.handlers, { ip: '7.7.7.7', headers: {}, body: {} }), e => e.code === 'bad_phone');
  fail = false;
  assert.equal((await run(route.handlers, { ip: '7.7.7.7', headers: {}, body: {} })).code, 201, 'ошибка ввода не мешает отправить снова');
  const again = await run(route.handlers, { ip: '7.7.7.7', headers: {}, body: {} });
  assert.equal(again.code, 429);
  assert.equal(again.body.error, 'order_too_fast');
  assert.equal((await run(route.handlers, { ip: '7.7.7.8', headers: {}, body: {} })).code, 201, 'другой IP не затронут');
});

// ---------- живая база знаний ----------
test('живая база знаний: свежие цены и наличие из админки без перезапуска; кэш; запасной вариант', async () => {
  let t0 = 1000, calls = 0;
  let payload = { settings: { siteName: { ru: 'Лавка' }, phone: '+995 555 00 00 00', delPrice: { ru: 'Доставка 7 ₾' } }, products: [{ id: 1, price: 30, name: { ru: 'Сумка' }, inStock: true }] };
  const fetchImpl = async (url, opts) => {
    calls++;
    assert.match(url, /\/rest\/v1\/site_state\?id=eq\.main/);
    assert.equal(opts.headers.apikey, 'pub_key');
    return { ok: true, json: async () => [{ payload, updated_at: 'x' }] };
  };
  const live = makeLiveKnowledge({ url: 'https://abc.supabase.co', key: 'pub_key', staticMd: STATIC, ttlMs: 15000, fetchImpl, now: () => t0 });
  let kb = await live.getKnowledge();
  assert.ok(kb.includes('Сумка — 30 ₾') && kb.includes('Наличие: в наличии') && kb.includes('Доставка 7 ₾'));
  payload = { ...payload, products: [{ id: 1, price: 35, name: { ru: 'Сумка' }, inStock: false }], settings: { ...payload.settings, delPrice: { ru: 'Доставка 9 ₾' } } };
  await live.getKnowledge();
  assert.equal(calls, 1, 'в пределах ttl используется кэш');
  t0 += 16000;
  kb = await live.getKnowledge();
  assert.ok(kb.includes('Сумка — 35 ₾') && /Наличие: нет в наличии/.test(kb) && kb.includes('Доставка 9 ₾'));
  // облако упало — остаётся последний удачный снимок
  const broken = makeLiveKnowledge({ url: 'https://abc.supabase.co', key: 'k', fetchImpl: async () => { throw new Error('down'); } });
  assert.equal(await broken.getKnowledge(), null);
  assert.ok(broken.stats.lastError);
  assert.deepEqual(readSupabaseFromHtml("const SUPABASE_URL = 'https://x.supabase.co';\nconst SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_1';"), { url: 'https://x.supabase.co', key: 'sb_publishable_1' });
});

test('база знаний: наличие у каждого товара, секреты не попадают', () => {
  const md = buildKnowledge({ settings: { adminCard: 'GE29TB7000000012345678', tgToken: '1:SECRET' }, products: [{ id: 1, price: 5, name: { ru: 'Чай' }, inStock: false, desc: { ru: 'Зелёный' } }, { id: 2, price: 7, name: { ru: 'Кофе' } }] }, STATIC);
  assert.match(md, /### Чай — 5 ₾\nНазвание RU: Чай\nНаличие: нет в наличии/);
  assert.match(md, /### Кофе — 7 ₾\nНазвание RU: Кофе\nНаличие: в наличии/);
  assert.ok(!md.includes('GE29TB') && !md.includes('SECRET'));
  assert.ok(md.includes('Отмена заказа и возврат денег'));
});

// ---------- ИИ-помощник ----------
function fakeClient(answer = 'ok') {
  const calls = [];
  return { calls, messages: { create: async req => { calls.push(req); if (answer instanceof Error) throw answer; return { content: [{ type: 'text', text: typeof answer === 'function' ? answer(req) : answer }] }; } } };
}

test('ИИ-помощник берёт базу знаний при каждом вопросе; кэш сбрасывается при изменении данных', async () => {
  let liveKb = KB.replace('ტყავის ჩანთა — 89 ₾', 'ტყავის ჩანთა — 77 ₾');
  const c = fakeClient(req => (req.system[1].text.includes('— 77 ₾') ? 'цена 77' : 'цена 78'));
  const a = makeAssistant({ client: c, model: 'm', knowledge: KB, getKnowledge: async () => liveKb });
  assert.equal((await a.reply({ text: 'Сколько стоит сумка?' })).reply, 'цена 77');
  liveKb = KB.replace('ტყავის ჩანთა — 89 ₾', 'ტყავის ჩანთა — 78 ₾');
  assert.equal((await a.reply({ text: 'Сколько стоит сумка?' })).reply, 'цена 78', 'новая цена из админки сразу в ответе, старый кэш не используется');
  assert.equal(c.calls.length, 2);
  assert.equal(a.knowledgeInfo().source, 'live');
  // живые данные недоступны — статичная база
  const b = makeAssistant({ client: fakeClient('ok'), model: 'm', knowledge: KB, getKnowledge: async () => { throw new Error('x'); } });
  await b.reply({ text: 'привет' });
  assert.equal(b.knowledgeInfo().source, 'static');
});

test('правила помощника: универсальный магазин, наличие, возврат, строгая модерация', async () => {
  const c = fakeClient('ok');
  const a = makeAssistant({ client: c, model: 'm', knowledge: KB });
  await a.reply({ text: 'вопрос' });
  const rules = c.calls[0].system[0].text;
  assert.ok(!/натурального грузинского/.test(rules), 'не привязан к одной товарной нише');
  for (const part of ['нет в наличии', 'Отмена заказа и возврат денег', '«Поддержка»', 'МОДЕРАЦИЯ', 'мат, оскорбления', 'спам']) assert.ok(rules.includes(part), part);
});

test('вопрос о возврате: помощник отвечает и всегда предлагает оператора («Поддержка»)', async () => {
  const a = makeAssistant({ client: fakeClient('Отменить заказ можно в «Мои заказы».'), model: 'm', knowledge: KB });
  const r = await a.reply({ text: 'Как оформить возврат?', lang: 'ru' });
  assert.equal(r.handoff, true);
  // ИИ недоступен — ответ по справке тоже про возврат
  const off = makeAssistant({ client: fakeClient(Object.assign(new Error('busy'), { status: 429 })), model: 'm', knowledge: KB });
  const o = await off.reply({ text: 'Как оформить возврат?', lang: 'ru' });
  assert.ok(o.offline && /Мои заказы/.test(o.reply) && o.handoff === true);
  const en = await off.reply({ text: 'How do I get a refund?', lang: 'en' });
  assert.ok(/My Orders/.test(en.reply));
});

test('модерация: брань, спам и бессмыслица не уходят в модель; обычный вопрос с грубым словом — уходит', async () => {
  for (const bad of ['сука блять', 'fuck you idiot', 'ааааааааааааааа', 'купи http://a.ru и https://b.ru', '!!!???']) assert.ok(moderate(bad), bad);
  for (const ok of ['Сколько стоит доставка?', 'x', '1', 'рра', 'Какие товары у вас есть?', 'Отменная сумка!']) assert.ok(!moderate(ok), ok);
  const c = fakeClient('Доставка стоит 5 ₾.');
  const a = makeAssistant({ client: c, model: 'm', knowledge: KB });
  const m = await a.reply({ text: 'сука блять', lang: 'ru' });
  assert.ok(m.moderated && /вопросам магазина/.test(m.reply));
  assert.equal(c.calls.length, 0);
  await a.reply({ text: 'блин, сколько стоит эта чёртова доставка?' });
  assert.equal(c.calls.length, 1);
});
