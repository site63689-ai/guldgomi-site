'use strict';
// Аудит оплаты и безопасности данных (декабрь 2026): поздняя оплата, чужой номер заказа, выключенные способы,
// журнал вебхуков, PIN-коды только в виде хэшей, экранирование в обработчиках onclick, заголовки безопасности.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeConfig } = require('../src/config');
const { openDb } = require('../src/db');
const { upsertProducts } = require('../src/seed');
const { makeBog } = require('../src/payments/bog');
const { makeTbc } = require('../src/payments/tbc');
const { makeStripe } = require('../src/payments/stripe');
const { makePayments } = require('../src/payments');
const { makeService } = require('../src/service');
const { makePrivateStore, DEFAULT_ADMINS } = require('../src/private-store');
const { createApp } = require('../src/app');
const { HttpError } = require('../src/util');

const SK = 'sk_test_' + 'b'.repeat(24);
const WHSEC = 'whsec_sec_test';

function startMockStripe() {
  const state = { sessions: {}, status: 'open', payment: 'unpaid', amount: null, ref: null };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => (body += d));
    req.on('end', () => {
      const send = (o, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.url === '/v1/checkout/sessions' && req.method === 'POST') {
        const id = 'cs_test_' + Object.keys(state.sessions).length;
        state.sessions[id] = new URLSearchParams(body);
        return send({ id, url: 'https://checkout.stripe.com/c/pay/' + id });
      }
      const m = req.url.match(/^\/v1\/checkout\/sessions\/([^?]+)/);
      if (m) {
        const f = state.sessions[m[1]];
        if (!f) return send({ error: {} }, 404);
        let total = 0;
        for (let i = 0; f.has(`line_items[${i}][quantity]`); i++) total += Number(f.get(`line_items[${i}][quantity]`)) * Number(f.get(`line_items[${i}][price_data][unit_amount]`));
        return send({ id: m[1], status: state.status, payment_status: state.payment, amount_total: state.amount ?? total, currency: 'gel', client_reference_id: state.ref || f.get('client_reference_id'), payment_intent: { latest_charge: { refunded: false } } });
      }
      send({ error: {} }, 404);
    });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, state, url: 'http://127.0.0.1:' + server.address().port })));
}

async function setup({ settings = null } = {}) {
  const stripe = await startMockStripe();
  const cfg = makeConfig({ PUBLIC_BASE_URL: 'https://api.example.com', SITE_URL: 'https://shop.example.com', STRIPE_SECRET_KEY: SK, STRIPE_WEBHOOK_SECRET: WHSEC, STRIPE_API_BASE: stripe.url });
  const db = openDb(':memory:');
  upsertProducts(db, [{ id: 1, price: 30, name: { ru: 'Сумка', ka: 'ჩანთა', en: 'Bag' } }]);
  const sent = [];
  const rec = n => (...a) => { sent.push([n, a[0] && (a[0].id || a[0]), a[1]]); };
  const telegram = { enabled: true, newOrder: rec('new'), paid: rec('paid'), failed: rec('failed'), refunded: rec('refunded'), mismatch: rec('mismatch'), review: rec('review'), chat: rec('chat'), send: rec('send') };
  const payments = makePayments(cfg, { bog: makeBog(cfg), tbc: makeTbc(cfg), stripe: makeStripe(cfg) });
  const live = settings ? { getState: async () => ({ products: [{ id: 1, inStock: true }], settings }) } : null;
  const service = makeService({ db, cfg, payments, telegram, live });
  const hook = obj => {
    const ts = Math.floor(Date.now() / 1000);
    const raw = Buffer.from(JSON.stringify({ id: 'evt_1', type: 'checkout.session.completed', data: { object: obj } }));
    const sig = crypto.createHmac('sha256', WHSEC).update(`${ts}.${raw.toString('utf8')}`).digest('hex');
    return { raw, headers: { 'stripe-signature': `t=${ts},v1=${sig}` } };
  };
  return { stripe, cfg, db, service, sent, hook, close: () => stripe.server.close() };
}
const order = (over = {}) => ({ customer: { name: 'ნიკა', phone: '+995 555 11 22 33', address: 'თბილისი, რუსთაველის 1' }, items: [{ id: 1, qty: 1 }], method: 'stripe', lang: 'ka', ...over });
const PHONE = '555112233';

test('оплата: деньги, списанные уже после статуса «не оплачен», не теряются — заказ становится оплаченным', async () => {
  const t = await setup();
  try {
    const r = await t.service.createOrder(order());
    const sid = Object.keys(t.stripe.state.sessions)[0];
    t.stripe.state.status = 'expired';
    let h = t.hook({ id: sid });
    assert.equal((await t.service.handleWebhook('stripe', h.raw, h.headers, '1.1.1.1')).result, 'failed');
    t.stripe.state.status = 'complete'; t.stripe.state.payment = 'paid';
    h = t.hook({ id: sid });
    assert.equal((await t.service.handleWebhook('stripe', h.raw, h.headers, '1.1.1.1')).result, 'paid');
    assert.equal(t.service.publicOrderStatus(r.orderId, PHONE).status, 'paid');
    assert.equal(t.sent.filter(s => s[0] === 'paid').length, 1, 'администратор получает уведомление об оплате');
  } finally { t.close(); }
});

test('оплата: банк вернул чужой номер заказа — заказ не помечается оплаченным, уходит на проверку', async () => {
  const t = await setup();
  try {
    const r = await t.service.createOrder(order());
    const sid = Object.keys(t.stripe.state.sessions)[0];
    t.stripe.state.status = 'complete'; t.stripe.state.payment = 'paid'; t.stripe.state.ref = 'ORD-OTHER';
    const h = t.hook({ id: sid });
    assert.equal((await t.service.handleWebhook('stripe', h.raw, h.headers, '1.1.1.1')).result, 'review');
    assert.equal(t.service.publicOrderStatus(r.orderId, PHONE).status, 'review');
    assert.equal(t.sent.filter(s => s[0] === 'paid').length, 0);
    assert.equal(t.sent.filter(s => s[0] === 'mismatch').length, 1);
  } finally { t.close(); }
});

test('оплата: поддельные вебхуки не записываются в базу, журнал ограничен по размеру', async () => {
  const t = await setup();
  try {
    await t.service.createOrder(order());
    const count = () => t.db.prepare('SELECT COUNT(*) AS n FROM payment_events').get().n;
    for (let i = 0; i < 20; i++) await assert.rejects(() => t.service.handleWebhook('stripe', Buffer.from('{"x":' + i + '}'), {}, '6.6.6.6'), e => e.status === 401);
    assert.equal(count(), 0);
    const sid = Object.keys(t.stripe.state.sessions)[0];
    const h = t.hook({ id: sid });
    await t.service.handleWebhook('stripe', h.raw, h.headers, '1.1.1.1');
    assert.equal(count(), 1);
  } finally { t.close(); }
});

test('оплата: способ, выключенный в админке, нельзя использовать прямым запросом к API', async () => {
  const off = await setup({ settings: { showPayCard: true, payGateways: { stripe: false }, showPayCash: false, showPayCourier: true } });
  try {
    await assert.rejects(() => off.service.createOrder(order()), e => e.code === 'method_unavailable');
    await assert.rejects(() => off.service.createOrder(order({ method: 'cash' })), e => e.code === 'method_unavailable');
    assert.equal((await off.service.createOrder(order({ method: 'courier' }))).status, 'new');
  } finally { off.close(); }
  const card = await setup({ settings: { showPayCard: false } });
  try { await assert.rejects(() => card.service.createOrder(order()), e => e.code === 'method_unavailable'); } finally { card.close(); }
  const on = await setup({ settings: { showPayCard: true } });
  try { assert.equal((await on.service.createOrder(order())).status, 'pending_payment'); } finally { on.close(); }
});

test('PIN: стартовые администраторы хранятся на сервере только как хэши; 7777 работает, email-заглушка — нет', () => {
  const db = openDb(':memory:');
  const ps = makePrivateStore(db);
  assert.equal(ps.seedDefaults(DEFAULT_ADMINS), true);
  assert.equal(ps.seedDefaults(DEFAULT_ADMINS), false, 'повторно не создаются');
  const raw = db.prepare(`SELECT doc FROM private_settings WHERE id = 'main'`).get().doc;
  assert.ok(!raw.includes('"7777"') && !raw.includes('"8888"'), 'PIN не хранится открытым текстом');
  const a = ps.verifyLogin('7777');
  assert.equal(a.role, 'super'); assert.equal(a.pinDefault, true); assert.equal(a.pin, undefined);
  assert.equal(ps.verifyLogin('8888').role, 'junior');
  assert.equal(ps.verifyLogin('admin@example.com'), null, 'адрес-заглушка из кода страницы не открывает админку');
  assert.equal(ps.verifyLogin('1234'), null);
  assert.equal(ps.view().seeded, true);
  // Свои администраторы из браузера могут один раз заменить стартовых
  ps.migrate({ admins: [{ id: 1, name: 'Owner', email: 'owner@shop.ge', pin: '482913', role: 'super' }], settings: {} });
  assert.equal(ps.verifyLogin('7777'), null);
  assert.equal(ps.verifyLogin('482913').name, 'Owner');
  assert.equal(ps.verifyLogin('owner@shop.ge').name, 'Owner', 'вход по настоящему email сохранён');
  assert.equal(ps.view().seeded, undefined);
  assert.throws(() => ps.migrate({ admins: [{ id: 1, name: 'X', pin: '1111', role: 'super' }] }), e => e.code === 'already_initialized');
});

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

test('страница: в коде нет PIN-кодов открытым текстом, а строки в onclick экранированы как JSON', () => {
  assert.ok(!/"pin":\s*"\d{4,6}"/.test(HTML), 'PIN-коды не встроены в EMBEDDED_DEFAULT_STATE');
  assert.ok(!HTML.includes("'${esc("), 'строковые аргументы onclick идут через jsArg');
  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const jsArg = v => esc(JSON.stringify(String(v == null ? '' : v)));
  // браузер раскодирует атрибут, затем выполняет код — проверяем, что вредная строка остаётся строкой
  const evil = "x');alert(1)//\"";
  const decoded = jsArg(evil).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  let got = null;
  new Function('f', 'f(' + decoded + ')')(v => { got = v; });
  assert.equal(got, evil);
  assert.match(HTML, /if \(!supabaseClient \|\| !order \|\| SERVER_MODE \|\| order\.server\) return;/, 'с сервером данные покупателя не копируются в облако');
  assert.match(HTML, /function cleanCloudChats/);
});

test('сервер: заголовки безопасности, CSP на странице, лимит на вебхуки', async () => {
  const cfg = makeConfig({ PUBLIC_BASE_URL: 'https://api.example.com', SITE_URL: 'https://shop.example.com' });
  const service = { publicMethods: () => ({ online: [], offline: [] }), handleWebhook: async () => { throw new HttpError(401, 'bad_signature'); } };
  const app = createApp({ cfg, service, siteHtml: '<!doctype html><title>t</title>' });
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = 'http://127.0.0.1:' + srv.address().port;
  try {
    const page = await fetch(base + '/');
    const csp = page.headers.get('content-security-policy');
    assert.match(csp, /object-src 'none'/); assert.match(csp, /frame-ancestors 'self'/); assert.match(csp, /base-uri 'self'/);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.match(page.headers.get('permissions-policy'), /camera=\(\)/);
    assert.equal(page.headers.get('strict-transport-security'), null, 'по http HSTS не ставится');
    const https = await fetch(base + '/health', { headers: { 'X-Forwarded-Proto': 'https' } });
    assert.match(https.headers.get('strict-transport-security') || '', /max-age=/);
    let last = 0;
    for (let i = 0; i < 305; i++) last = (await fetch(base + '/api/v1/webhooks/stripe', { method: 'POST', body: 'x' })).status;
    assert.equal(last, 429);
  } finally { srv.close(); }
});
